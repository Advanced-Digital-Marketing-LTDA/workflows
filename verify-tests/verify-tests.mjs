// Runs StrykerJS on the code that new and changed tests import, using only those tests, and fails when one of them runs
// mutated code but detects no mutant. Setup and limits: docs/verify-tests.md.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const STATUSES = new Set([
  "Killed",
  "Survived",
  "Timeout",
  "NoCoverage",
  "Ignored",
  "CompileError",
  "RuntimeError",
]);
const GIT = "/usr/bin/git";
const STRYKER = "node_modules/@stryker-mutator/core/bin/stryker.js";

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

/** Stryker reads file names as globs, so brackets, as in SvelteKit's [id] folders, are matched literally. */
export const literal = (path) => path.replace(/[[\]]/gu, "[$&]");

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

async function readConfig(path) {
  const full = resolve(path);
  return full.endsWith(".json")
    ? JSON.parse(readFileSync(full, "utf8"))
    : (await import(pathToFileURL(full).href)).default;
}

function runStryker(config, testFiles, patterns) {
  if (!existsSync(STRYKER))
    throw new Error(
      `${STRYKER} is missing. Install the project's packages before this step.`,
    );
  const folder = mkdtempSync(join(tmpdir(), "verify-tests-"));
  const reportFile = join(folder, "report.json");
  const configFile = join(folder, "stryker.config.json");
  writeFileSync(
    configFile,
    JSON.stringify(narrowed(config, testFiles, patterns, reportFile)),
  );
  const run = spawnSync(process.execPath, [STRYKER, "run", configFile], {
    stdio: "inherit",
  });
  if (run.error) throw run.error;
  if (run.status !== 0)
    throw new Error(
      `Stryker failed with ${run.signal ?? `status ${run.status}`}.`,
    );
  if (!existsSync(reportFile)) throw new Error("Stryker wrote no report.");
  return JSON.parse(readFileSync(reportFile, "utf8"));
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
 * tests.
 */
function judge(changes, planned, config) {
  if (planned.size === 0) return verify({ files: {}, testFiles: {} }, changes);
  const importedBy = (files) => [
    ...new Set(files.flatMap((file) => planned.get(file))),
  ];
  const lines = (path) => readFileSync(path, "utf8").split("\n").length;
  const all = [...planned.keys()];
  const first = verify(
    runStryker(
      config,
      all,
      importedBy(all).flatMap((path) => sample(path, lines(path))),
    ),
    changes,
  );
  const open = new Map();
  for (const { file, first: start, names } of [
    ...first.useless,
    ...first.unchecked,
  ]) {
    // Without names, Stryker ran no test in the file, so there is none to run again.
    if (!names) continue;
    const byLine = open.get(file) ?? new Map();
    byLine.set(start, new Set([...(byLine.get(start) ?? []), ...names]));
    open.set(file, byLine);
  }
  if (open.size === 0) return first;
  const files = [...open.keys()];
  const rerun = () => runStryker(config, files, importedBy(files).map(literal));
  const report = withOnly(open, rerun);
  const second = verify(
    report,
    new Map(files.map((file) => [file, changes.get(file)])),
    open,
  );
  const judged =
    second.verified + second.useless.length + second.unchecked.length;
  const expected =
    first.useless.length + first.unchecked.filter(({ names }) => names).length;
  if (judged !== expected)
    throw new Error(
      `The second round judged ${judged} test(s) instead of ${expected}.`,
    );
  return {
    useless: second.useless,
    unchecked: [
      ...first.unchecked.filter(({ names }) => !names),
      ...second.unchecked,
    ],
    verified: first.verified + second.verified,
  };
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

/** Test files added or changed since the base commit, relative to the current folder, with their touched lines. */
export function changesSince(base, tests) {
  if (!base) throw new Error("base is empty; pass the commit to compare with.");
  const commit = git(
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${base}^{commit}`,
  ).trim();
  const range = `${commit}...HEAD`;
  const root = git("rev-parse", "--show-prefix").replace(/\n$/u, "");
  const options = ["--find-renames", "--relative", range, "--"];
  const fields = git(
    "diff",
    "--name-status",
    "-z",
    "--diff-filter=AMR",
    ...options,
    ".",
  ).split("\0");
  const changes = new Map();
  for (let at = 0; fields[at];) {
    // A rename lists the old path first; git needs both to compare the file with its earlier version.
    const paths = fields.slice(
      at + 1,
      at + (fields[at].startsWith("R") ? 3 : 2),
    );
    at += 1 + paths.length;
    if (!matchesGlob(paths.at(-1), tests)) continue;
    const diff = git(
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--text",
      ...options,
      ...paths.map((path) => `:(top,literal)${root}${path}`),
    );
    const ranges = touchedLines(diff);
    if (ranges.length > 0) changes.set(paths.at(-1), ranges);
  }
  return changes;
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

function render({ useless, unchecked, verified }) {
  const lines = [
    "## Test verification",
    "",
    `New or changed tests: ${verified} verified, ${useless.length} detect nothing, ${unchecked.length} not checked`,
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

export async function main(env) {
  const { BASE, TESTS, CONFIG, PROJECT_PATH, GITHUB_STEP_SUMMARY } = env;
  if (!TESTS)
    throw new Error("tests is empty; pass the glob of the unit test files.");
  const changes = changesSince(BASE, TESTS);
  const config = await readConfig(CONFIG);
  const result = judge(changes, plan(changes, TESTS), config);
  const summary = render(result);
  console.log(summary);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, summary);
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
