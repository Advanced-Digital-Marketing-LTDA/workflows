// Finds what a pull request changed.
import { spawnSync } from "node:child_process";

const GIT = "/usr/bin/git";

export function git(...args) {
  const run = spawnSync(GIT, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  if (run.status !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${run.stderr.trim()}`);
  return run.stdout;
}

/**
 * The commit a change starts from. It seeds samples, so that running a job again or pushing another commit does not draw
 * new ones.
 */
export const startOf = (base) => git("merge-base", base, "HEAD").trim();

/** The lines a zero-context diff adds or changes. Lines that were only deleted leave no new code. */
export function changedLines(diff) {
  return [...diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gmu)]
    .map(([, start, count]) => ({
      first: Number(start),
      last: Number(start) + Number(count ?? 1) - 1,
    }))
    .filter(({ first, last }) => last >= first);
}

/**
 * Files added or changed since the base commit, relative to the current folder, with their changed line ranges.
 * @param isWanted whether to include a path
 * @param rangesOf the line ranges of a file's zero-context diff; a file with none is left out
 */
export function changesSince(base, isWanted, rangesOf) {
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
    if (!isWanted(paths.at(-1))) continue;
    const diff = git(
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--text",
      ...options,
      ...paths.map((path) => `:(top,literal)${root}${path}`),
    );
    const ranges = rangesOf(diff);
    if (ranges.length > 0) changes.set(paths.at(-1), ranges);
  }
  return changes;
}
