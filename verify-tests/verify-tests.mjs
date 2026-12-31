// Runs StrykerJS on the code that new and changed tests import, using only those tests, and fails when one of them runs
// mutated code but detects no mutant. Setup and limits: docs/verify-tests.md.
import { appendFileSync, readFileSync } from "node:fs";
import { matchesGlob, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { changesSince, startOf } from "../shared/changes.mjs";
import { withFiles } from "../shared/files.mjs";
import { importedFiles } from "../shared/imports.mjs";
import {
  literal,
  readConfig,
  runStryker,
  millisecondsFrom,
} from "../shared/stryker.mjs";

const STATUSES = new Set([
  "Killed",
  "Survived",
  "Timeout",
  "NoCoverage",
  "Ignored",
  "CompileError",
  "RuntimeError",
]);

/** A changed line that cannot change what a test checks: blank, a comment or an import. */
const QUIET = /^[+-]\s*(?:$|\/\/|\/?\*|import\b)/u;

/** The lines of the new version that a zero-context diff touched. A pure deletion touches the line it follows. */
export function touchedLines(diff) {
  return diff
    .split(/^(?=@@ )/mu)
    .filter((part) => part.startsWith("@@ "))
    .filter((hunk) =>
      hunk.split("\n").some((line) => /^[+-]/u.test(line) && !QUIET.test(line)),
    )
    .map((hunk) => {
      const [, start, count] = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/u.exec(hunk);
      const first = Math.max(1, Number(start));
      return { first, last: first + Math.max(1, Number(count ?? 1)) - 1 };
    });
}

/**
 * The report's tests, grouped by the line that declares them, because every case of a parameterized test shares one
 * line. A declaration ends where the next one starts, so an edit between two tests counts for the test above it.
 * A test without a line covers its whole file, and such tests that share a name are one declaration.
 */
export function declarations(testFile) {
  const byLine = new Map();
  const wholeFile = new Map();
  for (const { id, name: given, location } of testFile.tests) {
    // The TAP runner names a test by its path in Stryker's temporary folder, which differs in each run.
    const name = given.replace(/^.*\/sandbox-[^/]+\//u, "");
    if (!location) {
      const same = wholeFile.get(name);
      if (same) same.ids.push(id);
      else
        wholeFile.set(name, {
          first: 0,
          last: Infinity,
          ids: [id],
          names: [name],
        });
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
    ...wholeFile.values(),
    ...sorted.map((declaration, index) => ({
      ...declaration,
      last: (sorted[index + 1]?.first ?? Infinity) - 1,
    })),
  ];
}

const isEvidence = ({ status }) => status === "Killed" || status === "Survived";

/**
 * How many mutants each test ran and killed. The report does not say which test timed out, so a timeout is no evidence for
 * or against a test.
 */
function evidence(report) {
  const mutants = Object.values(report.files).flatMap((file) => file.mutants);
  for (const mutant of mutants) {
    const { id, status, coveredBy = [], testsCompleted } = mutant;
    if (!STATUSES.has(status))
      throw new Error(`Mutant ${id} has the unexpected status ${status}.`);
    if (isEvidence(mutant) && coveredBy.length > 0 && testsCompleted === 0)
      throw new Error(
        `Stryker ran none of the ${coveredBy.length} test(s) that cover mutant ${id}, so its results prove nothing. Its test runner plugin does not fit the installed test runner; update the plugin.`,
      );
  }
  const tally = (key) => {
    const counts = new Map();
    for (const id of mutants
      .filter(isEvidence)
      .flatMap((mutant) => mutant[key] ?? []))
      counts.set(id, (counts.get(id) ?? 0) + 1);
    return (ids) => ids.reduce((sum, id) => sum + (counts.get(id) ?? 0), 0);
  };
  return { ran: tally("coveredBy"), killed: tally("killedBy") };
}

/** The declarations a change touched. An edit above the first one, such as to a shared helper, touches them all. */
function touched(testFile, ranges) {
  const all = declarations(testFile);
  const top = Math.min(...all.map(({ first }) => first || Infinity));
  if (ranges.some((range) => range.first < top)) return all;
  return all.filter(({ first, last }) =>
    ranges.some((range) => range.first <= last && range.last >= first),
  );
}

/**
 * @param report a mutation-testing report as parsed JSON
 * @param changes Map of changed test file to its touched line ranges
 * @param open the names of the tests to judge, by file and first line; without it, all changed tests
 */
export function verify(report, changes, open) {
  const { ran, killed } = evidence(report);
  const useless = [];
  const unchecked = [];
  let verified = 0;
  for (const [file, ranges] of changes) {
    const testFile = report.testFiles?.[file];
    if (!testFile) {
      unchecked.push({ file });
      continue;
    }
    for (const { first, ids, names } of touched(testFile, ranges)) {
      if (open && !open.get(file).get(first)?.has(names[0])) continue;
      const entry = { file, first, line: first || 1, names, ran: ran(ids) };
      if (killed(ids) > 0) verified += 1;
      else if (entry.ran > 0) useless.push(entry);
      else unchecked.push(entry);
    }
  }
  return { useless, unchecked, verified };
}

/** The changed tests that import project code, each with the files it imports. */
export function plan(changes, tests) {
  const planned = new Map();
  for (const file of changes.keys()) {
    const imported = importedFiles(file, readFileSync(file, "utf8")).filter(
      (path) => !matchesGlob(path, tests),
    );
    if (imported.length > 0) planned.set(file, imported);
  }
  return planned;
}

const WINDOWS = 10;
const WINDOW_LINES = 3;

/**
 * Stryker patterns for a few evenly spread windows of a file. Stryker cannot combine a line range with a glob, so a file
 * whose name needs escaping is taken whole, as is a short file.
 */
export function sample(path, lineCount) {
  const step = Math.floor(lineCount / WINDOWS);
  if (step <= WINDOW_LINES || literal(path) !== path) return [literal(path)];
  return Array.from({ length: WINDOWS }, (_, index) => {
    const first = index * step + 1;
    return `${path}:${first}-${first + WINDOW_LINES - 1}`;
  });
}

/** The repository's own Stryker config, narrowed to these tests and patterns. Files it excludes from mutation stay excluded. */
export function narrowed(config, testFiles, patterns) {
  return {
    ...config,
    testFiles: testFiles.map(literal),
    mutate: [
      ...patterns,
      ...(config.mutate ?? []).filter((pattern) => pattern.startsWith("!")),
    ],
    coverageAnalysis: "perTest",
    disableBail: true,
  };
}

/**
 * Code to append to a Vitest test file that skips tests by name: all but the named ones, or only them. At the end of the
 * file it moves no line, and skipping in a hook, unlike a name filter, also works in Stryker's initial run.
 */
export const skipping = (names, { keep }) => `
import { beforeEach as verifyTestsHook } from "vitest";
verifyTestsHook((context) => {
  const path = [];
  for (let task = context.task; task?.name && task !== task.file; task = task.suite) path.unshift(task.name);
  if (${keep ? "!" : ""}${JSON.stringify(names)}.some((name) => name === path.join(" > ") || name === path.join(" "))) context.skip();
});
`;

export const onlyTests = (names) => skipping(names, { keep: true });

export const USES_VITEST = /\bfrom\s*["']vitest["']/u;

/** Runs `action` while the open Vitest files hold only their open tests. */
function withOnly(open, action) {
  const contents = new Map();
  for (const [file, tests] of open) {
    const content = readFileSync(file, "utf8");
    if (USES_VITEST.test(content))
      contents.set(
        file,
        content + onlyTests([...tests.values()].flatMap((names) => [...names])),
      );
  }
  return withFiles(contents, action);
}

/**
 * Whether a path is in a list of globs, one per line. A line that starts with `!` takes paths out again.
 */
export function listed(globs) {
  const lines = String(globs ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const out = lines.filter((line) => line.startsWith("!"));
  const within = lines.filter((line) => !line.startsWith("!"));
  return (path) =>
    within.some((glob) => matchesGlob(path, glob)) &&
    !out.some((glob) => matchesGlob(path, glob.slice(1)));
}

/** A test that detects one in 16 of its mutants misses this many in a row less than once in 20 times. */
const ENOUGH = 50;

/**
 * Judges the changed tests in two rounds. One detected mutant proves a test, so the first round mutates only a sample of
 * each imported file. The second mutates everything the unproven tests' files import and, with Vitest, runs only those
 * tests. Each round runs a random sample that should fit in its half of the time. When the second is only a part, a test
 * that ran few mutants and detected none is `open`: neither proven nor condemned.
 */
function judge(changes, planned, config, { milliseconds, seed, critical }) {
  if (planned.size === 0)
    return { ...verify({ files: {}, testFiles: {} }, changes), open: [] };
  const deadline = Date.now() + milliseconds;
  const importedBy = (files) => [
    ...new Set(files.flatMap((file) => planned.get(file))),
  ];
  const lines = (path) => readFileSync(path, "utf8").split("\n").length;
  const all = [...planned.keys()];
  const patterns = importedBy(all).flatMap((path) => sample(path, lines(path)));
  const first = verify(
    runStryker(narrowed(config, all, patterns), {
      deadline: deadline - milliseconds / 2,
      seed,
    }).report,
    changes,
  );
  // Without names, Stryker ran no test in the file, so there is none to run again.
  const again = [...first.useless, ...first.unchecked].filter(
    ({ names }) => names,
  );
  if (again.length === 0) return { ...first, open: [] };
  const unproven = new Map();
  for (const { file, first: start, names } of again) {
    const byLine = unproven.get(file) ?? new Map();
    byLine.set(start, new Set([...(byLine.get(start) ?? []), ...names]));
    unproven.set(file, byLine);
  }
  const files = [...unproven.keys()];
  // A sample can leave a test unproven. Where proof is required, run every mutant instead.
  const size = files.some(critical) ? { share: 1 } : { deadline };
  const { report, chosen, total } = withOnly(unproven, () =>
    runStryker(narrowed(config, files, importedBy(files).map(literal)), {
      ...size,
      seed,
    }),
  );
  const second = verify(
    report,
    new Map(files.map((file) => [file, changes.get(file)])),
    unproven,
  );
  const judged =
    second.verified + second.useless.length + second.unchecked.length;
  if (judged !== again.length)
    throw new Error(
      `The second round judged ${judged} test(s) instead of ${again.length}.`,
    );
  const unnamed = first.unchecked.filter(({ names }) => !names);
  const verified = first.verified + second.verified;
  if (chosen < total)
    return {
      useless: second.useless.filter(({ ran }) => ran >= ENOUGH),
      unchecked: unnamed,
      verified,
      open: [
        ...second.useless.filter(({ ran }) => ran < ENOUGH),
        ...second.unchecked,
      ],
    };
  return {
    useless: second.useless,
    unchecked: [...unnamed, ...second.unchecked],
    verified,
    open: [],
  };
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
const where = ({ file, line, names }) =>
  line ? `${code(file + ":" + line)} ${code(names[0])}` : code(file);

function render({ useless, unchecked, verified, open }) {
  const lines = [
    "## Test verification",
    "",
    `New or changed tests: ${verified} verified, ${useless.length} detect nothing, ${unchecked.length} not checked${open.length > 0 ? `, ${open.length} unproven` : ""}`,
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
  if (open.length > 0)
    lines.push(
      "",
      "### Unproven: these detected nothing in a sample of the mutants",
      "",
      ...open.map((test) => `- ${where(test)}`),
    );
  return `${lines.join("\n")}\n`;
}

export async function main(env) {
  const {
    BASE,
    TESTS,
    CONFIG,
    MINUTES,
    REQUIRE_PROOF,
    PROJECT_PATH,
    GITHUB_STEP_SUMMARY,
  } = env;
  if (!TESTS)
    throw new Error("tests is empty; pass the glob of the unit test files.");
  const milliseconds = millisecondsFrom(MINUTES);
  const changes = changesSince(
    BASE,
    (path) => matchesGlob(path, TESTS),
    touchedLines,
  );
  const config = await readConfig(CONFIG);
  const critical = listed(REQUIRE_PROOF);
  const result = judge(changes, plan(changes, TESTS), config, {
    milliseconds,
    seed: startOf(BASE),
    critical,
  });
  const summary = render(result);
  console.log(summary);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, summary);
  if (result.open.length > 0)
    console.log(
      `::warning title=Verify tests::${result.open.length} new or changed test(s) detected nothing in a random sample of the mutants, so they are not verified.`,
    );
  for (const { file, line, names, ran } of result.useless) {
    const message = escapeData(
      `"${names[0]}" runs ${ran} mutant(s) and detects none. Make it fail when the code it covers is wrong.`,
    );
    console.log(
      `::error file=${escapeProperty(posix.join(PROJECT_PATH, file))},line=${line},title=Test detects nothing::${message}`,
    );
  }
  const unproven = [...result.unchecked, ...result.open].filter(({ file }) =>
    critical(file),
  );
  for (const { file, line = 1, names } of unproven) {
    const message = escapeData(
      `${names ? `"${names[0]}"` : file} is not proven: it detected no planted fault. Proof is required for this file.`,
    );
    console.log(
      `::error file=${escapeProperty(posix.join(PROJECT_PATH, file))},line=${line},title=Test is not proven::${message}`,
    );
  }
  return result.useless.length + unproven.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.env);
