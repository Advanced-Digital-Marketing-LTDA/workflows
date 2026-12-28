// A StrykerJS reporter that picks which mutants run, in random order, and writes each result to a file as it arrives.
// Stryker writes its own report only at the end, so without this a run stopped at a time limit would leave nothing.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { relative } from "node:path";

/** Whether a mutant sits on the wanted lines. Stryker counts lines from 0 here, and git from 1. */
export const onLines = ({ start, end }, ranges) =>
  ranges.some(
    ({ first, last }) => start.line + 1 >= first && end.line + 1 <= last,
  );

/** Puts a list in random order, in place. */
export function shuffle(list, random = Math.random) {
  for (let at = list.length - 1; at > 0; at -= 1) {
    const other = Math.floor(random() * (at + 1));
    [list[at], list[other]] = [list[other], list[at]];
  }
  return list;
}

/** Names a mutant by the content of its file and its place in it, so it is a new one once the file changes. */
export function keyOf(
  { fileName, location, mutatorName, replacement },
  hashOf,
) {
  const { start, end } = location;
  const place = [start.line, start.column, end.line, end.column].join(":");
  return createHash("sha256")
    .update(
      [fileName, hashOf(fileName), place, mutatorName, replacement].join("\0"),
    )
    .digest("hex")
    .slice(0, 20);
}

/**
 * Narrows Stryker's plan, in place, to the wanted mutants that are still to be tested.
 * @returns the wanted mutants: how many tests cover, how many none covers, and the keys of all
 */
export function choose(plans, { lines, done }, key, random) {
  const wanted = plans.filter(
    ({ plan, mutant }) =>
      plan === "Run" &&
      (!lines || onLines(mutant.location, lines[mutant.fileName] ?? [])),
  );
  const uncovered = ({ runOptions }) => runOptions.testFilter?.length === 0;
  const keys = wanted.map(({ mutant }) => key(mutant));
  const left = wanted.filter((_, index) => !done.has(keys[index]));
  plans.splice(0, plans.length, ...shuffle(left, random));
  const none = wanted.filter(uncovered).length;
  return { covered: wanted.length - none, uncovered: none, keys };
}

function create() {
  const { LIVE_EVENTS, LIVE_OPTIONS } = process.env;
  const write = (event) =>
    appendFileSync(LIVE_EVENTS, `${JSON.stringify(event)}\n`);
  const { lines, done = [] } = JSON.parse(readFileSync(LIVE_OPTIONS, "utf8"));
  const hashes = new Map();
  const hashOf = (file) => {
    if (!hashes.has(file))
      hashes.set(
        file,
        createHash("sha256").update(readFileSync(file)).digest("hex"),
      );
    return hashes.get(file);
  };
  const local = (path) => relative(process.cwd(), path).replaceAll("\\", "/");
  // Results count lines from 1 and plans from 0, so a result takes the key its mutant had in the plan.
  const keys = new Map();
  const key = (mutant) => {
    const name = keyOf(mutant, hashOf);
    keys.set(mutant.id, name);
    return name;
  };
  return {
    onDryRunCompleted({ result }) {
      write({ type: "tests", tests: result.tests });
    },
    onMutationTestingPlanReady({ mutantPlans }) {
      const byPath = (mutant) => ({
        ...mutant,
        fileName: local(mutant.fileName),
      });
      const plans = mutantPlans.map((plan) => ({
        ...plan,
        mutant: byPath(plan.mutant),
        original: plan,
      }));
      const chosen = choose(plans, { lines, done: new Set(done) }, key);
      // Stryker runs this same list after the event, so changing it in place changes the run.
      mutantPlans.splice(
        0,
        mutantPlans.length,
        ...plans.map(({ original }) => original),
      );
      write({ type: "plan", ...chosen });
    },
    onMutantTested({
      id,
      status,
      fileName,
      location,
      mutatorName,
      replacement,
      coveredBy,
      killedBy,
      testsCompleted,
    }) {
      // Mutants outside the plan, such as ones a comment switches off, are reported too.
      if (!keys.has(id)) return;
      write({
        type: "result",
        id,
        key: keys.get(id),
        status,
        file: local(fileName),
        line: location.start.line,
        mutatorName,
        replacement,
        coveredBy,
        killedBy,
        testsCompleted,
      });
    },
  };
}

create.inject = [];
export const strykerPlugins = [
  { kind: "Reporter", name: "live-results", factory: create },
];

/** The events a run wrote. A run that was stopped can leave half a line at the end. */
export function readEvents(text) {
  return text
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line));
}
