// A StrykerJS plugin that keeps a random sample of the planned mutants: ones that together fit in the time left, or a
// share of all. The sample is chosen before the first mutant runs, so the run always finishes.
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { relative } from "node:path";

/** What Stryker needs for a mutant besides the tests' own time, in milliseconds. */
const OVERHEAD = 1000;
/** Fewer mutants than this say little, so they run even when the initial test run left no time. */
const FEWEST = 10;

/** Whether a mutant sits on the wanted lines. Stryker counts lines from 0 here, and git from 1. */
export const onLines = ({ start, end }, ranges) =>
  ranges.some(
    ({ first, last }) => start.line + 1 >= first && end.line + 1 <= last,
  );

/** Names a mutant the same way in two runs on the same code. Lines and columns count from 1, as in Stryker's report. */
export const keyOf = (
  file,
  { location: { start, end }, mutatorName, replacement },
) =>
  `${file}:${start.line}:${start.column}-${end.line}:${end.column} ${mutatorName} ${replacement}`;

const fromOne = ({ line, column }) => ({ line: line + 1, column: column + 1 });

/** Random numbers from 0 to 1 that are the same for the same seed, a hexadecimal text such as a commit SHA. */
export function seeded(seed) {
  let state = Number.parseInt(seed.slice(0, 8), 16);
  return () => {
    // The mulberry32 generator.
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** Puts a list in random order, in place. */
export function shuffle(list, random = Math.random) {
  for (let at = list.length - 1; at > 0; at -= 1) {
    const other = Math.floor(random() * (at + 1));
    [list[at], list[other]] = [list[other], list[at]];
  }
  return list;
}

/**
 * The part of a list, in random order, whose costs add up to at most the budget. It ends at the first item that does not
 * fit, because passing over costly items would leave a sample of only the cheap ones.
 */
export function fitting(list, costOf, budget, random) {
  let left = budget;
  const items = shuffle([...list], random);
  const end = items.findIndex((item) => (left -= costOf(item)) < 0);
  return items.slice(0, end === -1 ? items.length : Math.max(end, FEWEST));
}

/** As in Stryker, which leaves a core free only when there are more than four. */
export function workers(concurrency, cores) {
  if (typeof concurrency === "number") return concurrency;
  if (concurrency)
    return Math.max(
      1,
      Math.round((cores * Number.parseFloat(concurrency)) / 100),
    );
  return cores > 4 ? cores - 1 : cores;
}

/**
 * Chooses from Stryker's plan.
 * @param wish `lines` by file, `only` these mutants by key, and either `share`, from 0 to 1, or `budget` in milliseconds of test time
 * @returns the mutants to run, and how many there were to choose from
 */
export function choose(plans, { lines, only, share, budget }, random) {
  const named = only && new Set(only);
  const wanted = plans.filter(
    ({ plan, mutant }) =>
      plan === "Run" &&
      (!lines || onLines(mutant.location, lines[mutant.fileName] ?? [])) &&
      (!named ||
        named.has(
          keyOf(mutant.fileName, {
            ...mutant,
            location: {
              start: fromOne(mutant.location.start),
              end: fromOne(mutant.location.end),
            },
          }),
        )),
  );
  // Stryker does not run a mutant that no test covers.
  const cost = ({ netTime, runOptions }) =>
    runOptions.testFilter?.length === 0 ? 0 : netTime + OVERHEAD;
  const chosen =
    share === undefined
      ? fitting(wanted, cost, budget, random)
      : shuffle([...wanted], random).slice(0, Math.ceil(wanted.length * share));
  return { chosen, total: wanted.length };
}

function create({ concurrency }) {
  const { SAMPLE_WISH, SAMPLE_RESULT } = process.env;
  const { lines, only, share, deadline, seed } = JSON.parse(
    readFileSync(SAMPLE_WISH, "utf8"),
  );
  return {
    onMutationTestingPlanReady({ mutantPlans }) {
      const local = mutantPlans.map((original) => ({
        ...original,
        original,
        mutant: {
          ...original.mutant,
          fileName: relative(process.cwd(), original.mutant.fileName),
        },
      }));
      const budget =
        (deadline - Date.now()) * workers(concurrency, availableParallelism());
      const { chosen, total } = choose(
        local,
        { lines, only, share, budget },
        seed && seeded(seed),
      );
      // Stryker runs this same list after the event, so changing it in place changes the run.
      mutantPlans.splice(
        0,
        mutantPlans.length,
        ...chosen.map(({ original }) => original),
      );
      writeFileSync(
        SAMPLE_RESULT,
        JSON.stringify({ chosen: chosen.length, total }),
      );
    },
  };
}
create.inject = ["options"];

export const strykerPlugins = [
  { kind: "Reporter", name: "sampler", factory: create },
];
