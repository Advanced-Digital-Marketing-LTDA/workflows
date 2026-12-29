// Runs the repository's own StrykerJS on a random sample of the mutants.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const STRYKER = "node_modules/@stryker-mutator/core/bin/stryker.js";
const SAMPLER = fileURLToPath(new URL("./sampler.mjs", import.meta.url));

/** Stryker reads file names as globs, so brackets, as in SvelteKit's [id] folders, are matched literally. */
export const literal = (path) => path.replace(/[[\]]/gu, "[$&]");

export async function readConfig(path) {
  const full = resolve(path);
  return full.endsWith(".json")
    ? JSON.parse(readFileSync(full, "utf8"))
    : (await import(pathToFileURL(full).href)).default;
}

/** The time a run should take, in milliseconds. */
export function millisecondsFrom(minutes) {
  if (!(Number(minutes) > 0))
    throw new Error(`minutes must be a number above 0, not "${minutes}".`);
  return Number(minutes) * 60_000;
}

/**
 * Runs Stryker to its end.
 * @param wish what shared/sampler.mjs keeps: mutants on these `lines`, and a `share` of them or as many as should be done
 * by the `deadline`, the same ones for the same `seed`
 * @returns Stryker's report, and how many mutants were `chosen` of the `total`
 */
export function runStryker(config, wish) {
  if (!existsSync(STRYKER))
    throw new Error(
      `${STRYKER} is missing. Install the project's packages before this step.`,
    );
  const folder = mkdtempSync(join(tmpdir(), "stryker-run-"));
  const file = (name) => join(folder, name);
  writeFileSync(
    file("stryker.config.json"),
    JSON.stringify({
      ...config,
      incremental: false,
      plugins: [...(config.plugins ?? ["@stryker-mutator/*"]), SAMPLER],
      reporters: ["clear-text", "json", "sampler"],
      clearTextReporter: { reportTests: false, reportMutants: false },
      jsonReporter: { fileName: file("report.json") },
      thresholds: { high: 100, low: 100, break: null },
    }),
  );
  writeFileSync(file("wish.json"), JSON.stringify(wish));
  const run = spawnSync(
    process.execPath,
    [STRYKER, "run", file("stryker.config.json")],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        SAMPLE_WISH: file("wish.json"),
        SAMPLE_RESULT: file("sample.json"),
      },
    },
  );
  if (run.error) throw run.error;
  if (run.status !== 0)
    throw new Error(
      `Stryker failed with ${run.signal ?? `status ${run.status}`}.`,
    );
  for (const name of ["report.json", "sample.json"])
    if (!existsSync(file(name))) throw new Error(`Stryker wrote no ${name}.`);
  const read = (name) => JSON.parse(readFileSync(file(name), "utf8"));
  const report = read("report.json");
  const sample = read("sample.json");
  const tested = Object.values(report.files)
    .flatMap(({ mutants }) => mutants)
    .filter(({ status }) => status !== "Ignored").length;
  if (tested > sample.chosen)
    throw new Error(
      `Stryker tested ${tested} mutants instead of the ${sample.chosen} chosen, so shared/sampler.mjs does not fit this version of Stryker.`,
    );
  return { report, ...sample };
}
