// Mutation tests of TypeScript and JavaScript with the repository's own StrykerJS.
import { matchesGlob } from "node:path";
import { changedLines, changesSince } from "../shared/changes.mjs";
import { closestTests } from "../shared/imports.mjs";
import { literal, readConfig, runStryker } from "../shared/stryker.mjs";
import { code } from "./text.mjs";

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
      return test(
        {
          ...config,
          mutate: patternsFor(lines),
          ...(env.TESTS && { testFiles: testsFor(lines, env) }),
        },
        { lines, deadline },
      );
    },
    nightly: (share) => test(config, { share }),
  };
}
