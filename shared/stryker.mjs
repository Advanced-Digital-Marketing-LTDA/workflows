// Runs the repository's own StrykerJS for a limited time.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readEvents } from "./live-results.mjs";

const STRYKER = "node_modules/@stryker-mutator/core/bin/stryker.js";
export const TIMEOUT = "/usr/bin/timeout";
const REPORTER = fileURLToPath(new URL("./live-results.mjs", import.meta.url));

/** Stryker reads file names as globs, so brackets, as in SvelteKit's [id] folders, are matched literally. */
export const literal = (path) => path.replace(/[[\]]/gu, "[$&]");

export async function readConfig(path) {
  const full = resolve(path);
  return full.endsWith(".json")
    ? JSON.parse(readFileSync(full, "utf8"))
    : (await import(pathToFileURL(full).href)).default;
}

/** The time limit an action was given, in seconds. */
export function secondsFrom(minutes) {
  if (!(Number(minutes) > 0))
    throw new Error(`minutes must be a number above 0, not "${minutes}".`);
  return Number(minutes) * 60;
}

/**
 * Runs Stryker until it ends or the time is up.
 * @param options what shared/live-results.mjs runs: only mutants on these `lines`, and none already `done`
 * @returns the events of shared/live-results.mjs, and whether Stryker finished in time
 */
export function runStryker(config, seconds, options = {}) {
  if (!existsSync(STRYKER))
    throw new Error(
      `${STRYKER} is missing. Install the project's packages before this step.`,
    );
  const folder = mkdtempSync(join(tmpdir(), "stryker-run-"));
  const configFile = join(folder, "stryker.config.json");
  const optionsFile = join(folder, "options.json");
  const eventsFile = join(folder, "events.jsonl");
  writeFileSync(
    configFile,
    JSON.stringify({
      ...config,
      plugins: [...(config.plugins ?? ["@stryker-mutator/*"]), REPORTER],
      reporters: [...config.reporters, "live-results"],
    }),
  );
  writeFileSync(optionsFile, JSON.stringify(options));
  writeFileSync(eventsFile, "");
  // `timeout` puts Stryker and its test runners in a process group of their own and ends them together.
  const run = spawnSync(
    TIMEOUT,
    [
      "--kill-after=10",
      String(seconds),
      process.execPath,
      STRYKER,
      "run",
      configFile,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        LIVE_EVENTS: eventsFile,
        LIVE_OPTIONS: optionsFile,
      },
    },
  );
  if (run.error) throw run.error;
  // 124 is a stop at the limit, and 137 one that needed force.
  const finished = run.status !== 124 && run.status !== 137;
  if (finished && run.status !== 0)
    throw new Error(
      `Stryker failed with ${run.signal ?? `status ${run.status}`}.`,
    );
  return { events: readEvents(readFileSync(eventsFile, "utf8")), finished };
}
