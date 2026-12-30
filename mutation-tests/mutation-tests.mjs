// Runs mutation tests on a random sample: of the lines a pull request changes, small enough for a few minutes, or of half
// of all the code. Setup and limits: docs/mutation-tests.md.
import { appendFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { millisecondsFrom } from "../shared/stryker.mjs";
import { code } from "./text.mjs";
import { withPitest } from "./with-pitest.mjs";
import { withStryker } from "./with-stryker.mjs";

const TOOLS = { stryker: withStryker, pitest: withPitest };
const NIGHTLY_SHARE = 0.5;
const LISTED = 50;
const DETECTED = new Set(["Killed", "Timeout"]);
const MISSED = new Set(["Survived", "NoCoverage"]);

/** The share of mutants that the tests detected, in percent, or undefined when none could be tested. */
export function score(results) {
  const count = (statuses) =>
    results.filter(({ status }) => statuses.has(status)).length;
  const detected = count(DETECTED);
  const valid = detected + count(MISSED);
  return valid === 0 ? undefined : (100 * detected) / valid;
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

/** The score, how much was tested and what was missed. */
function outcome({ results, chosen, total, files }, result, goal) {
  const missed = results.filter(({ status }) => MISSED.has(status));
  const part =
    files && files.tested < files.all
      ? ` in ${files.tested} of ${plural(files.all, "changed file")}`
      : "";
  return [
    `**Score: ${result === undefined ? "none" : percent(result)}**${goal === null ? "" : `, and the goal is ${goal}%`}`,
    "",
    chosen === total && !part
      ? `Tested all ${plural(total, "mutant")}.`
      : `Tested ${chosen} of ${plural(total, "mutant")}${part}, chosen at random.`,
    ...(missed.length > 0 ? ["", "Not detected:", "", ...list(missed)] : []),
  ];
}

/**
 * What the validator in verify/gate.py reads: every mutant tested, and how many there were to choose from. When changed
 * files were left out, that number is unknown, so it is null and the validator does not accept it.
 */
export function evidence({ results, chosen, total, files }) {
  return {
    total: files && files.tested < files.all ? null : total,
    chosen,
    results: results.map(({ status, file, line, change }, at) => ({
      id: `${at + 1} ${file}:${line} ${change}`,
      status,
    })),
  };
}

function record(tested, { EVIDENCE }) {
  if (EVIDENCE) writeFileSync(EVIDENCE, JSON.stringify(evidence(tested)));
}

function changed(tool, milliseconds, env) {
  const { goal } = tool;
  const heading = ["## Mutation tests on changed lines", ""];
  const tested = tool.changed(milliseconds);
  record(tested ?? { results: [], chosen: 0, total: 0 }, env);
  const { files } = tested ?? {};
  if (tested?.total === 0 && files?.tested < files?.all) {
    const reason = `The first ${files.tested} of ${files.all} changed files have nothing to mutate, and there was no time for the others.`;
    say([...heading, reason], env.GITHUB_STEP_SUMMARY);
    console.log(`::warning title=Mutation tests::${reason}`);
    return 0;
  }
  if (!tested || tested.total === 0) {
    say(
      [...heading, "The change has nothing to mutate."],
      env.GITHUB_STEP_SUMMARY,
    );
    return 0;
  }
  const result = score(tested.results);
  say([...heading, ...outcome(tested, result, goal)], env.GITHUB_STEP_SUMMARY);
  if (result === undefined)
    console.log(
      "::warning title=Mutation tests::None of the mutants in the changed lines could be tested.",
    );
  if (goal === null || result === undefined || result >= goal) return 0;
  console.log(
    `::error title=Mutation tests::The changed lines score ${percent(result)}, under the goal of ${goal}%.`,
  );
  return 1;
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

async function nightly(tool, env) {
  const { goal } = tool;
  const tested = tool.nightly(NIGHTLY_SHARE);
  record(tested, env);
  const result = score(tested.results);
  if (result === undefined)
    throw new Error("No mutant could be tested, so this night proves nothing.");
  const lines = outcome(tested, result, goal);
  say(["## Nightly mutation tests", "", ...lines], env.GITHUB_STEP_SUMMARY);
  if (goal !== null && result < goal) await report(env, lines.join("\n"));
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
  const milliseconds = millisecondsFrom(MINUTES);
  const tool = await TOOLS[TOOL](env);
  return MODE === "changed"
    ? changed(tool, milliseconds, env)
    : nightly(tool, env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.env);
