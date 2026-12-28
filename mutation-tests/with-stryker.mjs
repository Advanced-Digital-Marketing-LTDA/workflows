// Mutation tests of TypeScript and JavaScript with the repository's own StrykerJS.
import { matchesGlob } from "node:path";
import { changesSince } from "../shared/changes.mjs";
import { closestTests } from "../shared/imports.mjs";
import { literal, readConfig, runStryker } from "../shared/stryker.mjs";
import { code } from "./text.mjs";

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
    results: events
      .filter(({ type }) => type === "result")
      .map(({ key, status, file, line, mutatorName, replacement }) => ({
        key,
        status,
        file,
        line,
        change: `${mutatorName}, replaced with ${code(replacement)}`,
      })),
    finished,
  };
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
  return {
    goal: config.thresholds?.break ?? null,
    changed(seconds) {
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
          ...limited(config, patternsFor(lines)),
          ...(env.TESTS && { testFiles: testsFor(lines, env) }),
        },
        { lines },
        seconds,
      );
    },
    nightly: (done, seconds) => test(limited(config), { done }, seconds),
  };
}
