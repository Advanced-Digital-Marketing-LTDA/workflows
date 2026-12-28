// Runs mutation tests for a limited time, on the lines a pull request changes or on the next part of all the code, and scores
// what it got through. Setup and limits: docs/mutation-tests.md.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { git } from "../shared/changes.mjs";
import { secondsFrom } from "../shared/stryker.mjs";
import { code } from "./text.mjs";
import { withCargo } from "./with-cargo.mjs";
import { withPitest } from "./with-pitest.mjs";
import { withStryker } from "./with-stryker.mjs";

const TOOLS = {
  stryker: withStryker,
  "cargo-mutants": withCargo,
  pitest: withPitest,
};
const LISTED = 50;
const DETECTED = new Set(["Killed", "Timeout"]);
const MISSED = new Set(["Survived", "NoCoverage"]);

/**
 * The score of a run, which may have been stopped early. Stryker reports code that no test covers at once and the rest
 * one by one, so for a stopped run the share detected so far stands for all covered mutants.
 * @returns undefined when nothing was tested
 */
export function score({ covered, uncovered }, results, finished) {
  const count = (statuses) =>
    results.filter(({ status }) => statuses.has(status)).length;
  const detected = count(DETECTED);
  const survived = count(new Set(["Survived"]));
  const tested = detected + survived;
  if (tested === 0 && (covered > 0 || uncovered === 0)) return undefined;
  const share = tested === 0 ? 0 : detected / tested;
  const weight = finished ? tested : covered;
  return (100 * share * weight) / (weight + uncovered);
}

const describe = ({ file, line, change, status }) =>
  `- ${code(`${file}:${line}`)} ${change}${status === "NoCoverage" ? " (no test runs this code)" : ""}`;

function list(missed) {
  const sorted = [...missed].sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line,
  );
  return [
    ...sorted.slice(0, LISTED).map(describe),
    ...(sorted.length > LISTED ? [`- and ${sorted.length - LISTED} more`] : []),
  ];
}

/** One digit, rounded down, so that a score under the goal never reads as the goal. */
const percent = (value) => `${Math.floor(value * 10) / 10}%`;

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function say(lines, summaryFile) {
  const text = `${lines.join("\n")}\n`;
  console.log(text);
  if (summaryFile) appendFileSync(summaryFile, text);
}

function changed(tool, seconds, env) {
  const { goal } = tool;
  const tested = tool.changed(seconds);
  if (!tested) {
    say(
      ["## Mutation tests", "", "No changed code to test."],
      env.GITHUB_STEP_SUMMARY,
    );
    return 0;
  }
  const { plan, results, finished } = tested;
  const total = plan && plan.covered + plan.uncovered;
  const heading = ["## Mutation tests on changed lines", ""];
  if (total === 0) {
    say(
      [...heading, "The changed lines have nothing to mutate."],
      env.GITHUB_STEP_SUMMARY,
    );
    return 0;
  }
  const result = plan && score(plan, results, finished);
  if (result === undefined) {
    const reason = finished
      ? "None of the mutants in the changed lines could be tested."
      : `The ${env.MINUTES}-minute limit ran out before any mutant was tested, so the changed lines are not mutation tested.`;
    say([...heading, reason], env.GITHUB_STEP_SUMMARY);
    console.log(`::warning title=Mutation tests::${reason}`);
    return 0;
  }
  const missed = results.filter(({ status }) => MISSED.has(status));
  say(
    [
      ...heading,
      `**Score: ${percent(result)}**${goal === null ? "" : `, and the goal is ${goal}%`}`,
      "",
      finished
        ? `Tested all ${plural(total, "mutant")}.`
        : `Tested ${results.length} of ${plural(total, "mutant")}, chosen at random, before the ${env.MINUTES}-minute limit.`,
      ...(missed.length > 0 ? ["", "Not detected:", "", ...list(missed)] : []),
    ],
    env.GITHUB_STEP_SUMMARY,
  );
  if (goal === null || result >= goal) return 0;
  console.log(
    `::error title=Mutation tests::The changed lines score ${percent(result)}, under the goal of ${goal}%.`,
  );
  return 1;
}

/** Keeps what is known of the mutants still in the code, and adds the new results. */
function advance(state, plan, results) {
  const known = { ...state.results };
  for (const { key, status, file, line, change } of results)
    known[key] = MISSED.has(status)
      ? { status, file, line, change }
      : { status };
  const current = new Set(plan.keys);
  return {
    tree: null,
    results: Object.fromEntries(
      Object.entries(known).filter(([key]) => current.has(key)),
    ),
  };
}

const readState = (file) =>
  existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { tree: null, results: {} };

function save(state, env) {
  mkdirSync(dirname(env.STATE), { recursive: true });
  writeFileSync(env.STATE, JSON.stringify(state));
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, "saved=true\n");
}

async function github(env, method, path, body) {
  const response = await fetch(
    `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/${path}`,
    {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${env.TOKEN}`,
      },
      ...(body && { body: JSON.stringify(body) }),
    },
  );
  if (!response.ok)
    throw new Error(
      `GitHub answered ${response.status} to ${method} ${path}: ${await response.text()}`,
    );
  return response.json();
}

/** Opens the one issue that lists the weak spots, or brings it up to date. */
export async function report(env, body) {
  const wanted = `Mutation tests: weak spots (${env.SCOPE})`;
  const open = await github(
    env,
    "GET",
    "issues?state=open&creator=github-actions%5Bbot%5D&per_page=100",
  );
  const found = open.find(
    ({ title, pull_request }) => title === wanted && !pull_request,
  );
  const issue = found
    ? await github(env, "PATCH", `issues/${found.number}`, { body })
    : await github(env, "POST", "issues", { title: wanted, body });
  console.log(`Weak spots are listed in ${issue.html_url}`);
}

async function nightly(tool, seconds, env) {
  const { goal } = tool;
  const heading = ["## Nightly mutation tests", ""];
  const tree = git(
    "rev-parse",
    `HEAD:${git("rev-parse", "--show-prefix").trim()}`,
  ).trim();
  let state = readState(env.STATE);
  if (state.tree === tree) {
    say(
      [
        ...heading,
        "The code has not changed since every mutant was last tested.",
      ],
      env.GITHUB_STEP_SUMMARY,
    );
    return 0;
  }
  // A finished round starts over once the code changes, because changed tests can weaken unchanged code.
  if (state.tree) state = { tree: null, results: {} };
  const { plan, results, finished } = tool.nightly(
    Object.keys(state.results),
    seconds,
  );
  if (!plan)
    throw new Error(
      `The tests did not get ready within ${env.MINUTES} minutes, so nothing was tested.`,
    );
  state = advance(state, plan, results);
  save(state, env);
  const known = Object.values(state.results);
  const total = plan.covered + plan.uncovered;
  const result = score(plan, known, finished);
  const missed = known.filter(({ status }) => MISSED.has(status));
  const lines = [
    `Tested ${plural(results.length, "mutant")} tonight, and ${known.length} of ${total} in this round.`,
    "",
    `**Score so far: ${result === undefined ? "none yet" : percent(result)}**${goal === null ? "" : `, and the goal is ${goal}%`}`,
    ...(missed.length > 0 ? ["", "Not detected:", "", ...list(missed)] : []),
  ];
  say([...heading, ...lines], env.GITHUB_STEP_SUMMARY);
  if (goal !== null && result !== undefined && result < goal)
    await report(env, lines.join("\n"));
  // Only now, so that a night whose report failed is followed by one that reports again.
  if (finished) save({ ...state, tree }, env);
  return 0;
}

export async function main(env) {
  const { MODE, TOOL, PACKAGE, GOAL, MINUTES } = env;
  if (MODE !== "changed" && MODE !== "nightly")
    throw new Error(`mode must be changed or nightly, not "${MODE}".`);
  if (!Object.hasOwn(TOOLS, TOOL))
    throw new Error(
      `tool must be one of ${Object.keys(TOOLS).join(", ")}, not "${TOOL}".`,
    );
  if (TOOL !== "stryker") {
    if (!PACKAGE) throw new Error("package is empty; pass what to test.");
    if (!(Number(GOAL) > 0 && Number(GOAL) <= 100))
      throw new Error(`goal must be a number up to 100, not "${GOAL}".`);
  }
  const seconds = secondsFrom(MINUTES);
  const tool = await TOOLS[TOOL](env);
  return MODE === "changed"
    ? changed(tool, seconds, env)
    : nightly(tool, seconds, env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.env);
