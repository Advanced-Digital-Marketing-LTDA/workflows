// Runs StrykerJS for a limited time, on the lines a pull request changes or on the next part of all the code, and scores
// what it got through. Setup and limits: docs/mutation-tests.md.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, matchesGlob } from "node:path";
import { pathToFileURL } from "node:url";
import { changesSince, git } from "../shared/changes.mjs";
import { closestTests } from "../shared/imports.mjs";
import {
  literal,
  readConfig,
  runStryker,
  secondsFrom,
} from "../shared/stryker.mjs";

const TITLE = "Mutation tests: weak spots in existing code";
const LISTED = 50;
const DETECTED = new Set(["Killed", "Timeout"]);
const MISSED = new Set(["Survived", "NoCoverage"]);

/** The lines a zero-context diff adds or changes. Lines that were only deleted leave no new code. */
export function changedLines(diff) {
  return [...diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gmu)]
    .map(([, start, count]) => ({
      first: Number(start),
      last: Number(start) + Number(count ?? 1) - 1,
    }))
    .filter(({ first, last }) => last >= first);
}

/** Whether the repository's own `mutate` list includes a file. As in Stryker, a later pattern overrules an earlier one. */
export function isMutated(file, patterns) {
  return patterns.reduce((included, pattern) => {
    const negated = pattern.startsWith("!");
    return matchesGlob(file, negated ? pattern.slice(1) : pattern)
      ? !negated
      : included;
  }, false);
}

/** The Stryker patterns for the changed lines. Stryker cannot join a line range to a glob, so a bracketed file goes whole. */
export function patternsFor(lines) {
  return Object.entries(lines).flatMap(([file, ranges]) =>
    literal(file) === file
      ? ranges.map(({ first, last }) => `${file}:${first}-${last}`)
      : [literal(file)],
  );
}

/** The repository's own Stryker config, narrowed to these patterns. */
export function limited(config, patterns) {
  return {
    ...config,
    mutate: patterns ?? config.mutate,
    incremental: false,
    reporters: [],
    thresholds: { high: 100, low: 0, break: null },
  };
}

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

/** Tests mutants until all are done or the time is up. */
function test(config, options, seconds) {
  const { events, finished } = runStryker(config, seconds, options);
  const plan = events.find(({ type }) => type === "plan");
  if (!plan && finished)
    throw new Error(
      "Stryker ended without a plan, so its results prove nothing.",
    );
  return {
    plan,
    results: events.filter(({ type }) => type === "result"),
    finished,
  };
}

const code = (text) => {
  const line = String(text).replace(/[\r\n`]+/gu, " ");
  return "`" + (line.length > 120 ? `${line.slice(0, 117)}...` : line) + "`";
};
const describe = ({ file, line, mutatorName, replacement, status }) =>
  `- ${code(`${file}:${line}`)} ${mutatorName}, replaced with ${code(replacement)}${status === "NoCoverage" ? " (no test runs this code)" : ""}`;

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

/** The tests to run when the whole suite takes too long. */
function testsFor(lines, { BASE, TESTS }) {
  const changedTests = changesSince(
    BASE,
    (path) => matchesGlob(path, TESTS),
    changedLines,
  );
  const files = Object.keys(lines);
  const tests = closestTests(files, TESTS, changedTests);
  if (tests.length === 0)
    throw new Error(`No test matching ${TESTS} reaches ${files.join(", ")}.`);
  console.log(`Running ${tests.length} test file(s):\n${tests.join("\n")}`);
  return tests.map(literal);
}

function changed(config, goal, seconds, env) {
  const lines = Object.fromEntries(
    changesSince(
      env.BASE,
      (path) => isMutated(path, config.mutate),
      changedLines,
    ),
  );
  if (Object.keys(lines).length === 0) {
    say(
      ["## Mutation tests", "", "No changed code to test."],
      env.GITHUB_STEP_SUMMARY,
    );
    return 0;
  }
  const { plan, results, finished } = test(
    {
      ...limited(config, patternsFor(lines)),
      ...(env.TESTS && { testFiles: testsFor(lines, env) }),
    },
    { lines },
    seconds,
  );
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
export function advance(state, plan, results, finished, tree) {
  const known = { ...state.results };
  for (const { key, status, file, line, mutatorName, replacement } of results)
    known[key] = MISSED.has(status)
      ? { status, file, line, mutatorName, replacement }
      : { status };
  const current = new Set(plan.keys);
  return {
    tree: finished ? tree : null,
    results: Object.fromEntries(
      Object.entries(known).filter(([key]) => current.has(key)),
    ),
  };
}

const readState = (file) =>
  existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { tree: null, results: {} };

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
  const open = await github(
    env,
    "GET",
    "issues?state=open&creator=github-actions%5Bbot%5D&per_page=100",
  );
  const found = open.find(
    ({ title, pull_request }) => title === TITLE && !pull_request,
  );
  const issue = found
    ? await github(env, "PATCH", `issues/${found.number}`, { body })
    : await github(env, "POST", "issues", { title: TITLE, body });
  console.log(`Weak spots are listed in ${issue.html_url}`);
}

async function nightly(config, goal, seconds, env) {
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
  const { plan, results, finished } = test(
    limited(config),
    { done: Object.keys(state.results) },
    seconds,
  );
  if (!plan)
    throw new Error(
      `Stryker did not get ready within ${env.MINUTES} minutes, so nothing was tested.`,
    );
  state = advance(state, plan, results, finished, tree);
  mkdirSync(dirname(env.STATE), { recursive: true });
  writeFileSync(env.STATE, JSON.stringify(state));
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, "saved=true\n");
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
  return 0;
}

export async function main(env) {
  const { MODE, CONFIG, MINUTES } = env;
  const seconds = secondsFrom(MINUTES);
  const config = await readConfig(CONFIG);
  if (!config.mutate?.length)
    throw new Error(
      `${CONFIG} has no "mutate" list, so there is nothing to choose from.`,
    );
  const goal = config.thresholds?.break ?? null;
  if (MODE === "changed") return changed(config, goal, seconds, env);
  if (MODE === "nightly") return nightly(config, goal, seconds, env);
  throw new Error(`mode must be changed or nightly, not "${MODE}".`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.env);
