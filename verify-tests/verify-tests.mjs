// Reads a StrykerJS report and fails when a test added or changed since the base commit runs mutated code but
// detects no mutant, or when the strict mutation score is below the minimum. Setup and limits: docs/verify-tests.md.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";

const SCORED = new Set(["Killed", "Survived", "Timeout", "NoCoverage"]);
const UNSCORED = new Set(["Ignored", "CompileError", "RuntimeError"]);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const isTestFile = (file) =>
  file.split("/").includes("__tests__") || TEST_FILE.test(file);
const GIT = "/usr/bin/git";

/** The lines of the new version that a zero-context diff touched. A pure deletion touches the line it follows. */
export function touchedLines(diff) {
  return [...diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gmu)].map(
    ([, start, count]) => {
      const first = Math.max(1, Number(start));
      return { first, last: first + Math.max(1, Number(count ?? 1)) - 1 };
    },
  );
}

/**
 * The report's tests, grouped by the line that declares them, because every case of a parameterized test shares one
 * line. A declaration ends where the next one starts, so an edit between two tests counts for the test above it.
 * A test without a line covers its whole file.
 */
export function declarations(testFile) {
  const byLine = new Map();
  const wholeFile = [];
  for (const { id, name, location } of testFile.tests) {
    if (!location) {
      wholeFile.push({ first: 1, last: Infinity, ids: [id], names: [name] });
      continue;
    }
    const first = location.start.line;
    const found = byLine.get(first) ?? { first, ids: [], names: [] };
    found.ids.push(id);
    found.names.push(name);
    byLine.set(first, found);
  }
  const sorted = [...byLine.values()].sort((a, b) => a.first - b.first);
  return [
    ...wholeFile,
    ...sorted.map((declaration, index) => ({
      ...declaration,
      last: (sorted[index + 1]?.first ?? Infinity) - 1,
    })),
  ];
}

function checkedMutants(report) {
  if (report?.config?.disableBail !== true)
    throw new Error(
      "The report must come from a run with disableBail: true; otherwise it names only the first test that kills each mutant.",
    );
  if (report.config.coverageAnalysis !== "perTest")
    throw new Error(
      'The report must come from a run with coverageAnalysis: "perTest"; otherwise it does not say which tests run each mutant.',
    );
  const mutants = Object.values(report.files ?? {}).flatMap(
    (file) => file.mutants,
  );
  for (const { id, status } of mutants)
    if (!SCORED.has(status) && !UNSCORED.has(status))
      throw new Error(`Mutant ${id} has the unexpected status ${status}.`);
  return mutants;
}

/**
 * How many mutants each test ran and killed. The report does not say which test timed out, so a timeout is no evidence
 * for or against a test.
 */
function evidence(mutants) {
  const tally = (key) => {
    const counts = new Map();
    for (const mutant of mutants) {
      if (mutant.status !== "Killed" && mutant.status !== "Survived") continue;
      for (const id of mutant[key] ?? [])
        counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return (ids) => ids.reduce((sum, id) => sum + (counts.get(id) ?? 0), 0);
  };
  return { ran: tally("coveredBy"), killed: tally("killedBy") };
}

/** The declarations in a test file that a change touched. */
const touched = (testFile, ranges) =>
  declarations(testFile).filter(({ first, last }) =>
    ranges.some((range) => range.first <= last && range.last >= first),
  );

/**
 * @param report a mutation-testing report as parsed JSON
 * @param changes Map of changed file path to its touched line ranges
 */
export function verify(report, changes) {
  const mutants = checkedMutants(report);
  const { ran, killed } = evidence(mutants);
  const useless = [];
  const unchecked = [];
  let verified = 0;
  for (const [file, ranges] of changes) {
    const testFile = report.testFiles?.[file];
    if (!testFile) {
      if (isTestFile(file)) unchecked.push({ file });
      continue;
    }
    for (const { first, ids, names } of touched(testFile, ranges)) {
      const entry = { file, line: first, name: names[0], ran: ran(ids) };
      if (entry.ran === 0) unchecked.push(entry);
      else if (killed(ids) === 0) useless.push(entry);
      else verified += 1;
    }
  }
  const count = (status) =>
    mutants.filter((mutant) => mutant.status === status).length;
  const counts = {
    killed: count("Killed"),
    survived: count("Survived"),
    timeout: count("Timeout"),
    noCoverage: count("NoCoverage"),
    ignored: count("Ignored"),
    errors: count("CompileError") + count("RuntimeError"),
  };
  const scored =
    counts.killed + counts.survived + counts.timeout + counts.noCoverage;
  const score = scored === 0 ? null : (100 * counts.killed) / scored;
  return { counts, score, useless, unchecked, verified };
}

function git(...args) {
  const run = spawnSync(GIT, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  if (run.status !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${run.stderr.trim()}`);
  return run.stdout;
}

/** Files added or changed since the base commit, relative to the current folder, with their touched lines. */
export function changesSince(base) {
  if (!/^[0-9a-f]{40}$/u.test(base) || /^0+$/u.test(base))
    throw new Error(`base must be a full commit SHA, not "${base}".`);
  const range = `${base}...HEAD`;
  const files = git(
    "diff",
    "--name-only",
    "-z",
    "--relative",
    "--diff-filter=AMR",
    range,
    "--",
    ".",
  )
    .split("\0")
    .filter(Boolean);
  return new Map(
    files.map((file) => [
      file,
      touchedLines(
        git(
          "diff",
          "--unified=0",
          "--no-color",
          "--no-ext-diff",
          "--relative",
          range,
          "--",
          `:(literal)${file}`,
        ),
      ),
    ]),
  );
}

const oneLine = (text) => String(text).replace(/[\r\n`]+/gu, " ");
const escapeData = (text) =>
  String(text)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
const escapeProperty = (text) =>
  escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
const code = (text) => "`" + oneLine(text) + "`";
const where = ({ file, line, name }) =>
  line ? `${code(file + ":" + line)} ${code(name)}` : code(file);

function render({ counts, score, useless, unchecked, verified }, minScore) {
  const strict =
    score === null
      ? "not evaluated, because no mutant could be scored"
      : `${score.toFixed(2)}% (minimum ${minScore}%)`;
  const lines = [
    "## Test verification",
    "",
    `- Strict mutation score: ${strict}`,
    `- Mutants: ${counts.killed} killed, ${counts.survived} survived, ${counts.timeout} timed out, ${counts.noCoverage} not covered, ${counts.ignored} ignored, ${counts.errors} invalid`,
    `- New or changed tests: ${verified} verified, ${useless.length} detect nothing, ${unchecked.length} not checked`,
  ];
  if (useless.length > 0)
    lines.push(
      "",
      "### Tests that detect nothing",
      "",
      ...useless.map(
        (test) =>
          `- ${where(test)} runs ${test.ran} mutant(s) and detects none`,
      ),
    );
  if (unchecked.length > 0)
    lines.push(
      "",
      "### Not checked: these ran no mutated code",
      "",
      ...unchecked.map((test) => `- ${where(test)}`),
    );
  return `${lines.join("\n")}\n`;
}

export function main(env) {
  const {
    REPORT,
    BASE,
    MIN_SCORE,
    NO_REPORT,
    PROJECT_PATH,
    GITHUB_STEP_SUMMARY,
  } = env;
  const minScore = Number(MIN_SCORE);
  if (!MIN_SCORE?.trim() || !(minScore >= 0 && minScore <= 100))
    throw new Error(
      `min-score must be a number from 0 to 100, not "${MIN_SCORE}".`,
    );
  if (NO_REPORT !== "fail" && NO_REPORT !== "nothing-mutated")
    throw new Error(
      `if-no-report must be fail or nothing-mutated, not "${NO_REPORT}".`,
    );
  const changes = changesSince(BASE);
  const missing = !existsSync(REPORT);
  if (missing && NO_REPORT === "fail")
    throw new Error(
      `No Stryker report at ${REPORT}. Add the json reporter to the Stryker config.`,
    );
  const report = missing
    ? {
        config: { disableBail: true, coverageAnalysis: "perTest" },
        files: {},
        testFiles: {},
      }
    : JSON.parse(readFileSync(REPORT, "utf8"));
  const result = verify(report, changes);
  const summary = render(result, minScore);
  console.log(summary);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, summary);
  for (const { file, line, name, ran } of result.useless) {
    const message = escapeData(
      `"${name}" runs ${ran} mutant(s) and detects none. Make it fail when the code it covers is wrong.`,
    );
    console.log(
      `::error file=${escapeProperty(posix.join(PROJECT_PATH, file))},line=${line},title=Test detects nothing::${message}`,
    );
  }
  const low = result.score !== null && result.score < minScore;
  if (low)
    console.log(
      `::error title=Mutation score too low::The strict score is ${result.score.toFixed(2)}%, below ${minScore}%. Timeouts do not count as killed.`,
    );
  return low || result.useless.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.env);
