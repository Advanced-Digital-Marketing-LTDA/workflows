// Mutation tests of Rust with cargo-mutants, which the job must have installed.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../shared/changes.mjs";
import { TIMEOUT } from "../shared/stryker.mjs";

/** cargo-mutants adds a line to one of these files as each mutant ends. */
const FILES = {
  "caught.txt": "Killed",
  "timeout.txt": "Timeout",
  "missed.txt": "Survived",
  "unviable.txt": "CompileError",
};
/** 2 means that some mutants survived, and 3 that some ran out of time. The score judges both. */
const TESTED = new Set([0, 2, 3]);
/** 124 is a stop at the limit, and 137 one that needed force. */
const STOPPED = new Set([124, 137]);

function cargo(args, options) {
  const run = spawnSync("cargo", ["mutants", ...args], options);
  if (run.error) throw run.error;
  if (run.status !== 0)
    throw new Error(
      `cargo mutants ${args.join(" ")} failed with ${run.signal ?? `status ${run.status}`}.`,
    );
  return run.stdout;
}

/** The mutants cargo-mutants would test, by name. A key changes with the file, as places in it do. */
function listed(args) {
  const output = cargo([...args, "--list", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 256 * 1024 * 1024,
  });
  const hashes = new Map();
  const mutants = new Map();
  // Without a mutant to list, it prints nothing.
  for (const { name, file, span } of JSON.parse(output.trim() || "[]")) {
    if (!hashes.has(file))
      hashes.set(
        file,
        createHash("sha256").update(readFileSync(file)).digest("hex"),
      );
    mutants.set(name, {
      key: createHash("sha256")
        .update([name, hashes.get(file)].join("\0"))
        .digest("hex")
        .slice(0, 20),
      file,
      line: span.start.line,
      change: name.replace(/^.*?:\d+:\d+: /u, ""),
    });
  }
  return mutants;
}

function test(args, mutants, done, seconds) {
  const folder = mkdtempSync(join(tmpdir(), "cargo-mutants-"));
  const output = join(folder, "mutants.out");
  const names = [...mutants.keys()].filter((name) =>
    done.has(mutants.get(name).key),
  );
  // It takes these mutants for caught in an earlier run, and `--iterate` skips them.
  mkdirSync(output);
  writeFileSync(
    join(output, "caught.txt"),
    names.map((name) => `${name}\n`).join(""),
  );
  let status = 0;
  if (names.length < mutants.size) {
    const run = spawnSync(
      TIMEOUT,
      [
        "--signal=INT",
        "--kill-after=10",
        String(seconds),
        "cargo",
        "mutants",
        ...args,
        "--shuffle",
        "--iterate",
        "--output",
        folder,
      ],
      { stdio: "inherit" },
    );
    if (run.error) throw run.error;
    status = run.status;
    if (!TESTED.has(status) && !STOPPED.has(status))
      throw new Error(
        `cargo mutants failed with ${run.signal ?? `status ${status}`}.`,
      );
  }
  const results = Object.entries(FILES).flatMap(([name, outcome]) => {
    const path = join(output, name);
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .slice(0, -1)
      .map((mutant) => ({ ...mutants.get(mutant), status: outcome }))
      .filter(({ key }) => key && !done.has(key));
  });
  return {
    plan: {
      covered: mutants.size,
      uncovered: 0,
      keys: [...mutants.values()].map(({ key }) => key),
    },
    results,
    finished: !STOPPED.has(status),
  };
}

/** @returns the goal, and what runs the tests in each mode. */
export function withCargo({ BASE, PACKAGE, GOAL }) {
  if (!PACKAGE) throw new Error("package is empty; pass the package to test.");
  if (!(Number(GOAL) > 0 && Number(GOAL) <= 100))
    throw new Error(`goal must be a number up to 100, not "${GOAL}".`);
  const everything = ["--package", PACKAGE, "--jobs", "2"];
  return {
    goal: Number(GOAL),
    changed(seconds) {
      if (!BASE)
        throw new Error("base is empty; pass the commit to compare with.");
      const commit = git(
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${BASE}^{commit}`,
      ).trim();
      const diff = join(
        mkdtempSync(join(tmpdir(), "cargo-mutants-")),
        "changes.diff",
      );
      writeFileSync(
        diff,
        git("diff", "--no-color", "--no-ext-diff", `${commit}...HEAD`),
      );
      const args = [...everything, "--in-diff", diff];
      const mutants = listed(args);
      if (mutants.size === 0) return undefined;
      // The job runs after the tests have passed, so running them once more without a mutant would only take time. That run
      // also sets the time a mutant may take, so it needs a fixed one here.
      const direct = [...args, "--baseline", "skip", "--timeout", "1200"];
      return test(direct, mutants, new Set(), seconds);
    },
    nightly: (done, seconds) =>
      test(everything, listed(everything), new Set(done), seconds),
  };
}
