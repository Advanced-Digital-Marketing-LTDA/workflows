// Runs StrykerJS on the code that new and changed tests import, using only those tests, and fails when one of them runs
// mutated code but detects no mutant. Setup and limits: docs/verify-tests.md.
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob, posix, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { changesSince } from "../shared/changes.mjs";
import {
  literal,
  readConfig,
  runStryker,
  secondsFrom,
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

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"];
const isFile = (path) => existsSync(path) && statSync(path).isFile();

/**
 * The project files a test imports by a relative path, or through SvelteKit's $lib or #lib. A .js import also finds the
 * .ts file it stands for.
 */
export function importedFiles(test, source) {
  const found = new Set();
  for (const [, name] of source.matchAll(
    /(?:\bfrom|\bimport|\bimport\s*\()\s*["']((?:\.{1,2}|[$#]lib)\/[^"'?]+)["']/gu,
  )) {
    const path = name.startsWith(".")
      ? posix.join(posix.dirname(test), name)
      : posix.join("src", name.slice(1));
    const stem = path.replace(/\.[cm]?jsx?$/u, "");
    const file = [
      path,
      ...EXTENSIONS.map((extension) => stem + extension),
      ...EXTENSIONS.map((extension) => `${path}/index${extension}`),
    ].find(isFile);
    if (file && /\.[cm]?[jt]sx?$/u.test(file) && !file.startsWith("../"))
      found.add(file);
  }
  return [...found];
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
export function narrowed(config, testFiles, patterns, reportFile) {
  return {
    ...config,
    testFiles: testFiles.map(literal),
    mutate: [
      ...patterns,
      ...(config.mutate ?? []).filter((pattern) => pattern.startsWith("!")),
    ],
    coverageAnalysis: "perTest",
    disableBail: true,
    incremental: false,
    reporters: ["clear-text", "json"],
    jsonReporter: { fileName: reportFile },
    thresholds: { high: 100, low: 100, break: null },
  };
}

/** The report of a run that was stopped, from the results that had arrived. Stryker counts these lines from 0. */
export function partialReport(events) {
  const start = events.find(({ type }) => type === "tests");
  if (!start) return undefined;
  const testFiles = {};
  for (const { id, name, fileName, startPosition } of start.tests) {
    if (!fileName) continue;
    const file = relative(process.cwd(), resolve(fileName));
    testFiles[file] ??= { tests: [] };
    testFiles[file].tests.push({
      id,
      name,
      ...(startPosition && {
        location: { start: { line: startPosition.line + 1 } },
      }),
    });
  }
  const mutants = events.filter(({ type }) => type === "result");
  return { files: { all: { mutants } }, testFiles };
}

/** Runs Stryker on these tests. The report is undefined when the time was up before Stryker knew the tests. */
function mutate(config, testFiles, patterns, seconds) {
  const folder = mkdtempSync(join(tmpdir(), "verify-tests-"));
  const reportFile = join(folder, "report.json");
  const { events, finished } = runStryker(
    narrowed(config, testFiles, patterns, reportFile),
    seconds,
  );
  if (!finished) return { report: partialReport(events), finished };
  if (!existsSync(reportFile)) throw new Error("Stryker wrote no report.");
  return { report: JSON.parse(readFileSync(reportFile, "utf8")), finished };
}

/**
 * Code to append to a Vitest test file so that only the named tests run. At the end of the file it moves no line, and
 * skipping in a hook, unlike a name filter, also works in Stryker's initial run.
 */
export const onlyTests = (names) => `
import { beforeEach as verifyTestsHook } from "vitest";
verifyTestsHook((context) => {
  const path = [];
  for (let task = context.task; task?.name && task !== task.file; task = task.suite) path.unshift(task.name);
  if (!${JSON.stringify(names)}.some((name) => name === path.join(" > ") || name === path.join(" "))) context.skip();
});
`;

const USES_VITEST = /\bfrom\s*["']vitest["']/u;

/** Runs `action` while the open Vitest files hold only their open tests, then puts the files back. */
function withOnly(open, action) {
  const originals = [...open.keys()]
    .map((file) => [file, readFileSync(file)])
    .filter(([, content]) => USES_VITEST.test(content));
  try {
    for (const [file] of originals)
      appendFileSync(
        file,
        onlyTests([...open.get(file).values()].flatMap((names) => [...names])),
      );
    return action();
  } finally {
    for (const [file, content] of originals) writeFileSync(file, content);
  }
}

/**
 * Judges the changed tests in two rounds. One detected mutant proves a test, so the first round mutates only a sample of
 * each imported file. The second mutates everything the unproven tests' files import and, with Vitest, runs only those
 * tests. The first round takes at most half the time. A stopped round still proves tests, but condemns none.
 */
function judge(changes, planned, config, seconds) {
  if (planned.size === 0)
    return { ...verify({ files: {}, testFiles: {} }, changes), late: [] };
  const deadline = Date.now() + seconds * 1000;
  const importedBy = (files) => [
    ...new Set(files.flatMap((file) => planned.get(file))),
  ];
  const lines = (path) => readFileSync(path, "utf8").split("\n").length;
  const all = [...planned.keys()];
  const sampled = mutate(
    config,
    all,
    importedBy(all).flatMap((path) => sample(path, lines(path))),
    seconds / 2,
  );
  if (!sampled.report) {
    const rest = new Map([...changes].filter(([file]) => !planned.has(file)));
    return {
      ...verify({ files: {}, testFiles: {} }, rest),
      late: all.map((file) => ({ file })),
    };
  }
  const first = verify(sampled.report, changes);
  const unproven = [...first.useless, ...first.unchecked];
  // Without names, Stryker ran no test in the file, so there is none to run again.
  const again = unproven.filter(({ names }) => names);
  if (again.length === 0) return { ...first, late: [] };
  const open = new Map();
  for (const { file, first: start, names } of again) {
    const byLine = open.get(file) ?? new Map();
    byLine.set(start, new Set([...(byLine.get(start) ?? []), ...names]));
    open.set(file, byLine);
  }
  const files = [...open.keys()];
  const { report, finished } = withOnly(open, () =>
    mutate(
      config,
      files,
      importedBy(files).map(literal),
      Math.max(1, (deadline - Date.now()) / 1000),
    ),
  );
  const unnamed = first.unchecked.filter(({ names }) => !names);
  if (!report)
    return {
      useless: [],
      unchecked: unnamed,
      verified: first.verified,
      late: again,
    };
  const second = verify(
    report,
    new Map(files.map((file) => [file, changes.get(file)])),
    open,
  );
  const judged =
    second.verified + second.useless.length + second.unchecked.length;
  if (judged !== again.length)
    throw new Error(
      `The second round judged ${judged} test(s) instead of ${again.length}.`,
    );
  const verified = first.verified + second.verified;
  return finished
    ? {
        useless: second.useless,
        unchecked: [...unnamed, ...second.unchecked],
        verified,
        late: [],
      }
    : {
        useless: [],
        unchecked: unnamed,
        verified,
        late: [...second.useless, ...second.unchecked],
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

function render({ useless, unchecked, verified, late }) {
  const lines = [
    "## Test verification",
    "",
    `New or changed tests: ${verified} verified, ${useless.length} detect nothing, ${unchecked.length} not checked${late.length > 0 ? `, ${late.length} out of time` : ""}`,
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
  if (late.length > 0)
    lines.push(
      "",
      "### Out of time: these detected nothing before the limit",
      "",
      ...late.map((test) => `- ${where(test)}`),
    );
  return `${lines.join("\n")}\n`;
}

export async function main(env) {
  const { BASE, TESTS, CONFIG, MINUTES, PROJECT_PATH, GITHUB_STEP_SUMMARY } =
    env;
  if (!TESTS)
    throw new Error("tests is empty; pass the glob of the unit test files.");
  const seconds = secondsFrom(MINUTES);
  const changes = changesSince(
    BASE,
    (path) => matchesGlob(path, TESTS),
    touchedLines,
  );
  const config = await readConfig(CONFIG);
  const result = judge(changes, plan(changes, TESTS), config, seconds);
  const summary = render(result);
  console.log(summary);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, summary);
  if (result.late.length > 0)
    console.log(
      `::warning title=Verify tests::The ${MINUTES}-minute limit ran out before ${result.late.length} new or changed test(s) or file(s) detected a fault, so they are not verified.`,
    );
  for (const { file, line, names, ran } of result.useless) {
    const message = escapeData(
      `"${names[0]}" runs ${ran} mutant(s) and detects none. Make it fail when the code it covers is wrong.`,
    );
    console.log(
      `::error file=${escapeProperty(posix.join(PROJECT_PATH, file))},line=${line},title=Test detects nothing::${message}`,
    );
  }
  return result.useless.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.env);
