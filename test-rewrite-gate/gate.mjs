// Compares the tests before and after a change on the same faults: StrykerJS plants them in the code after the change,
// runs the old versions of the changed test files, then asks their new versions to detect everything the old ones did.
// Setup and limits: docs/test-rewrite-gate.md.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, matchesGlob, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { git, startOf } from "../shared/changes.mjs";
import { withFiles } from "../shared/files.mjs";
import { importedFiles } from "../shared/imports.mjs";
import { keyOf } from "../shared/sampler.mjs";
import { literal, readConfig, runStryker } from "../shared/stryker.mjs";
import {
  listed,
  narrowed,
  skipping,
  touchedLines,
  USES_VITEST,
} from "../verify-tests/verify-tests.mjs";

const VITEST = "node_modules/vitest/vitest.mjs";
const DETECTED = new Set(["Killed", "Timeout"]);

/**
 * The test files a change rewrote: `before` holds the old version of every test file it changed, moved or removed, and
 * `after` names every test file it changed, moved or added. Edits to comments, blank lines and imports alone rewrite nothing.
 */
export function rewritten(base, isTest) {
  const commit = startOf(base);
  const root = git("rev-parse", "--show-prefix").replace(/\n$/u, "");
  const options = ["--find-renames", "--relative", commit, "HEAD", "--"];
  const fields = git("diff", "--name-status", "-z", ...options, ".").split(
    "\0",
  );
  const before = new Map();
  const after = [];
  for (let at = 0; fields[at];) {
    const status = fields[at][0];
    const paths = fields.slice(at + 1, at + (status === "R" ? 3 : 2));
    at += 1 + paths.length;
    const [from, to = from] = paths;
    if (status === "A") {
      if (isTest(to)) after.push(to);
      continue;
    }
    if (!isTest(from)) continue;
    const moved = status === "R" && !isTest(to);
    const diff = git(
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--text",
      ...options,
      ...paths.map((path) => `:(top,literal)${root}${path}`),
    );
    if (status !== "D" && !moved && touchedLines(diff).length === 0) continue;
    before.set(from, git("show", `${commit}:${root}${from}`));
    if (status !== "D" && !moved) after.push(to);
  }
  return { before, after };
}

/**
 * The product files these test files reach: what they import, what that imports, and so on. A check often reaches the
 * code it guards through another file, which may be a helper that is not product code itself.
 */
export function reached(sources, isProduct) {
  const found = new Set();
  const queue = [...sources];
  for (let at = 0; at < queue.length; at += 1) {
    const [file, text] = queue[at];
    for (const path of importedFiles(file, text))
      if (!found.has(path)) {
        found.add(path);
        queue.push([path, readFileSync(path, "utf8")]);
      }
  }
  return [...found].filter((path) => isProduct(path));
}

/**
 * These test files with fast-check's seed set, so that their old and new versions draw the same inputs. Otherwise a fault
 * that a property catches on only some inputs can be listed as missed by chance. A file counts if it, or a file it
 * imports, uses fast-check. The seed is set before the file declares a test, and on its first line, so that no line moves.
 */
function seeded(files, seed) {
  const uses = (text) =>
    /["'](?:@fast-check\/vitest|fast-check)["']/u.test(text);
  const set = `import { configureGlobal as gateConfigure, readConfigureGlobal as gateGlobal } from "fast-check"; gateConfigure({ ...gateGlobal(), seed: ${seed} }); `;
  return new Map(
    [...files].map(([file, text]) => [
      file,
      uses(text) ||
      reached([[file, text]], () => true).some((path) =>
        uses(readFileSync(path, "utf8")),
      )
        ? set + text
        : text,
    ]),
  );
}

/**
 * The old tests that fail on the code after the change. The gate fails on them: their behaviour changed, and someone has
 * to approve that. The other old tests still set the baseline.
 */
function failing(files) {
  if (!files.length) return new Map();
  const report = join(
    mkdtempSync(join(tmpdir(), "gate-vitest-")),
    "vitest.json",
  );
  const run = spawnSync(
    process.execPath,
    [VITEST, "run", "--reporter=json", `--outputFile=${report}`, ...files],
    { stdio: "inherit" },
  );
  if (run.error) throw run.error;
  const { testResults } = JSON.parse(readFileSync(report, "utf8"));
  const failed = new Map();
  for (const { name, status, assertionResults, message } of testResults) {
    const file = files.find((path) => resolve(path) === resolve(name));
    const names = assertionResults
      .filter((test) => test.status === "failed")
      .map((test) => [...test.ancestorTitles, test.title].join(" > "));
    if (status === "failed" && names.length === 0)
      throw new Error(
        `The old version of ${file ?? name} cannot run on the new code, so there is nothing to compare with. ${message}`,
      );
    if (names.length > 0) failed.set(file, names);
  }
  return failed;
}

/** Runs the tests against these mutants and returns each tested mutant's key and whether a test detected it. */
function detections(config, testFiles, mutate, only) {
  const { report } = runStryker(
    { ...narrowed(config, testFiles, mutate), disableBail: false },
    { share: 1, only },
  );
  return new Map(
    Object.entries(report.files).flatMap(([file, { mutants }]) =>
      mutants.map((mutant) => [
        keyOf(file, mutant),
        DETECTED.has(mutant.status),
      ]),
    ),
  );
}

/** The Stryker config as the base commit has it, so that a change cannot narrow what its own gate plants. */
async function configAt(commit, path) {
  const copy = join(dirname(path), `.base-${basename(path)}`);
  writeFileSync(copy, git("show", `${commit}:./${path}`));
  try {
    return await readConfig(copy);
  } finally {
    rmSync(copy);
  }
}

/**
 * @returns how many faults the old tests detected, those the rewritten tests miss, and the old tests left out
 */
export function compare(
  { before, after },
  { config, isTest, isExcluded, seed },
) {
  const oldFiles = [...before.keys()];
  const { detected, mutate, left } = withFiles(before, () => {
    const old = seeded(before, seed);
    return withFiles(old, () => {
      const left = failing(oldFiles);
      const product = reached(
        before,
        (path) => !isTest(path) && !isExcluded(path),
      );
      if (product.length === 0) return { detected: [], mutate: [], left };
      const skipped = new Map(
        [...left].map(([file, names]) => {
          const text = old.get(file);
          if (!USES_VITEST.test(text))
            throw new Error(
              `${file} has failing old tests and does not import vitest.`,
            );
          return [file, text + skipping(names, { keep: false })];
        }),
      );
      const mutate = product.map(literal);
      const detected = withFiles(skipped, () =>
        [...detections(config, oldFiles, mutate)]
          .filter(([, found]) => found)
          .map(([key]) => key),
      );
      return { detected, mutate, left };
    });
  });
  if (!detected.length || !after.length)
    return { detected: detected.length, lost: detected, left };
  const rewrites = new Map(
    after.map((file) => [file, readFileSync(file, "utf8")]),
  );
  const found = withFiles(seeded(rewrites, seed), () =>
    detections(config, after, mutate, detected),
  );
  const lost = detected.filter((key) => !found.get(key));
  return { detected: detected.length, lost, left };
}

/** Code in Markdown, also when the text holds backticks, as an emptied template literal does. */
const code = (text) => {
  const line = String(text).replace(/[\r\n]+/gu, " ");
  const fence = "`".repeat(
    1 + Math.max(0, ...(line.match(/`+/gu) ?? []).map((run) => run.length)),
  );
  return fence.length === 1 ? `\`${line}\`` : `${fence} ${line} ${fence}`;
};

function render({ detected, lost, left }) {
  const lines = [
    "## Test rewrite gate",
    "",
    `The old tests detected ${detected} planted fault(s). The rewritten tests miss ${lost.length} of them.`,
  ];
  if (lost.length)
    lines.push(
      "",
      "### Faults the rewritten tests no longer detect",
      "",
      ...lost.map((key) => `- ${code(key)}`),
    );
  if (left.size)
    lines.push(
      "",
      "### Old tests that fail on the new code: approve the change in behaviour",
      "",
      ...[...left].flatMap(([file, names]) =>
        names.map((name) => `- ${code(file)} ${code(name)}`),
      ),
    );
  return `${lines.join("\n")}\n`;
}

export async function main(env) {
  const { BASE, TESTS, CONFIG, EXCLUDE, GITHUB_STEP_SUMMARY } = env;
  if (!TESTS)
    throw new Error("tests is empty; pass the glob of the unit test files.");
  if (!BASE) throw new Error("base is empty; pass the commit to compare with.");
  const isTest = (path) => matchesGlob(path, TESTS);
  const changes = rewritten(BASE, isTest);
  if (changes.before.size === 0) {
    console.log("No existing test was changed or removed.");
    return 0;
  }
  const commit = startOf(BASE);
  const config = await configAt(commit, CONFIG);
  const result = compare(changes, {
    // Drawn from the base commit, so that no one seed is relied on and a new run of the same change repeats.
    seed: Number.parseInt(commit.slice(0, 7), 16),
    config,
    isTest,
    isExcluded: listed(EXCLUDE),
  });
  const summary = render(result);
  console.log(summary);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, summary);
  if (result.lost.length)
    console.log(
      `::error title=Test rewrite gate::The rewritten tests miss ${result.lost.length} planted fault(s) that the old tests detected.`,
    );
  if (result.left.size)
    console.log(
      `::error title=Test rewrite gate::Old tests fail on the new code in ${result.left.size} file(s). The summary names them; approve the change in behaviour to merge.`,
    );
  return result.lost.length || result.left.size ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.env);
