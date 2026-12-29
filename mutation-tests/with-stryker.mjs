// Mutation tests of TypeScript and JavaScript with the repository's own StrykerJS.
import { matchesGlob } from "node:path";
import { changedLines, changesSince, startOf } from "../shared/changes.mjs";
import { closestTests } from "../shared/imports.mjs";
import { seeded, shuffle } from "../shared/sampler.mjs";
import { literal, readConfig, runStryker } from "../shared/stryker.mjs";
import { code } from "./text.mjs";

/** Whether the repository's own `mutate` list includes a file. As in Stryker, a later pattern overrules an earlier one. */
export function isMutated(file, patterns) {
  return patterns.reduce((included, given) => {
    const pattern = given.replace(/^(!?)\.\//u, "$1");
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

/** Tests a sample of the mutants. */
function test(config, wish) {
  const { report, chosen, total } = runStryker(config, wish);
  const results = Object.entries(report.files).flatMap(([file, { mutants }]) =>
    mutants.map(({ status, location, mutatorName, replacement }) => ({
      status,
      file,
      line: location.start.line,
      change: `${mutatorName}, replaced with ${code(replacement)}`,
    })),
  );
  return { results, chosen, total };
}

/** More test files than this take too long before the first mutant. */
const MOST_TESTS = 10;

/**
 * Random files whose tests together are few enough to run first without a mutant.
 * @param testsOf the tests to run for each file
 */
export function fewFiles(testsOf, random) {
  const files = [];
  let tests = new Set();
  for (const [file, own] of shuffle([...testsOf], random)) {
    const all = new Set([...tests, ...own]);
    if (tests.size > 0 && all.size > MOST_TESTS) break;
    files.push(file);
    tests = all;
  }
  return {
    files,
    tests: [...tests].sort((one, other) => one.localeCompare(other)),
  };
}

/**
 * Tests the changed lines when the whole suite takes too long: random files with only the tests closest to them, and then
 * more files while less than half of the time is used, or all of it while nothing was found to mutate.
 */
function testClosest(config, lines, milliseconds, { BASE, TESTS }) {
  const start = Date.now();
  const seed = startOf(BASE);
  const random = seeded(seed);
  const changedTests = changesSince(
    BASE,
    (path) => matchesGlob(path, TESTS),
    changedLines,
  );
  const all = Object.keys(lines);
  const left = closestTests(all, TESTS, changedTests, MOST_TESTS);
  const tested = { results: [], chosen: 0, total: 0 };
  let testFiles = [];
  do {
    const { files, tests } = fewFiles(left, random);
    // What no test reaches comes last. Any test shows Stryker that nothing covers it.
    if (tests.length > 0) testFiles = tests;
    if (testFiles.length === 0)
      throw new Error(`No test matching ${TESTS} reaches ${files.join(", ")}.`);
    for (const file of files) left.delete(file);
    console.log(
      `Mutating, chosen at random:\n${files.join("\n")}\n\nRunning:\n${testFiles.join("\n")}`,
    );
    const some = Object.fromEntries(files.map((file) => [file, lines[file]]));
    const { results, chosen, total } = test(
      {
        ...config,
        mutate: patternsFor(some),
        testFiles: testFiles.map(literal),
      },
      { lines: some, deadline: start + milliseconds, seed },
    );
    tested.results.push(...results);
    tested.chosen += chosen;
    tested.total += total;
  } while (
    left.size > 0 &&
    Date.now() - start < (tested.total === 0 ? milliseconds : milliseconds / 2)
  );
  const files = { tested: all.length - left.size, all: all.length };
  return { ...tested, files };
}

/** @returns the goal, and what runs the tests in each mode. */
export async function withStryker(env) {
  const config = await readConfig(env.CONFIG);
  if (!config.mutate?.length)
    throw new Error(
      `${env.CONFIG} has no "mutate" list, so there is nothing to choose from.`,
    );
  const ranged = config.mutate.find((pattern) => /:\d/u.test(pattern));
  if (ranged)
    throw new Error(
      `"mutate" in ${env.CONFIG} has the line range ${ranged}; name whole files.`,
    );
  return {
    goal: config.thresholds?.break ?? null,
    changed(milliseconds) {
      const deadline = Date.now() + milliseconds;
      const lines = Object.fromEntries(
        changesSince(
          env.BASE,
          (path) => isMutated(path, config.mutate),
          changedLines,
        ),
      );
      if (Object.keys(lines).length === 0) return undefined;
      if (env.TESTS) return testClosest(config, lines, milliseconds, env);
      return test(
        { ...config, mutate: patternsFor(lines) },
        { lines, deadline, seed: startOf(env.BASE) },
      );
    },
    nightly: (share) => test(config, { share }),
  };
}
