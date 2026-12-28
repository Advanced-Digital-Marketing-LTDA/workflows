// Mutation tests of Kotlin with the Pitest plugin of the repository's own Gradle build.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { changedLines, changesSince, git } from "../shared/changes.mjs";
import { TIMEOUT, wasStopped } from "../shared/limit.mjs";

const SETTINGS = fileURLToPath(
  new URL("./pitest.init.gradle", import.meta.url),
);
const STATUSES = {
  KILLED: "Killed",
  TIMED_OUT: "Timeout",
  MEMORY_ERROR: "Timeout",
  SURVIVED: "Survived",
  NO_COVERAGE: "NoCoverage",
  NON_VIABLE: "CompileError",
  RUN_ERROR: "RuntimeError",
};

const packageOf = (source) => /^package\s+([\w.]+)/mu.exec(source)?.[1] ?? "";

/** Patterns for the classes that a Kotlin file compiles to, with the ones nested in them. */
export function classesIn(file, source) {
  const start = packageOf(source) ? `${packageOf(source)}.` : "";
  const declared = source.matchAll(
    /^(?:[\w@][\w@()"., ]* )?(?:class|interface|object)\s+(\w+)/gmu,
  );
  // Functions outside a class go to one named after the file.
  const names = [
    `${basename(file, ".kt")}Kt`,
    ...[...declared].map(([, name]) => name),
  ];
  return names.flatMap((name) => [`${start}${name}`, `${start}${name}$*`]);
}

const ENTITIES = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
const plain = (text) =>
  text.replace(/&(?:#(\d+)|(\w+));/gu, (_, number, name) =>
    number ? String.fromCodePoint(Number(number)) : ENTITIES[name],
  );

/** The mutants in a Pitest report. */
export function mutantsIn(xml) {
  return [
    ...xml.matchAll(/<mutation [^>]*status='(\w+)'[^>]*>(.*?)<\/mutation>/gsu),
  ].map(([, status, body]) => {
    if (!Object.hasOwn(STATUSES, status))
      throw new Error(`Pitest reported the unexpected status ${status}.`);
    const field = (name) =>
      plain(new RegExp(`<${name}>(.*?)</${name}>`, "su").exec(body)?.[1] ?? "");
    const owner = field("mutatedClass");
    return {
      status: STATUSES[status],
      source: `${owner.slice(0, owner.lastIndexOf(".") + 1)}${field("sourceFile")}`,
      line: Number(field("lineNumber")),
      change: `${field("description")} in ${field("mutatedMethod")}`,
      key: createHash("sha256").update(body).digest("hex").slice(0, 20),
    };
  });
}

/** Runs Pitest on these classes, or on all that the build names. It writes its report at the end. */
function test(module, classes, seconds) {
  const report = mkdtempSync(join(tmpdir(), "pitest-"));
  const run = spawnSync(
    TIMEOUT,
    [
      "--kill-after=10",
      String(seconds),
      "./gradlew",
      "--no-daemon",
      "--init-script",
      SETTINGS,
      `${module}:pitest`,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        PITEST_CLASSES: classes.join(","),
        PITEST_REPORT: report,
      },
    },
  );
  if (run.error) throw run.error;
  if (wasStopped(run)) return undefined;
  if (run.status !== 0)
    throw new Error(
      `Pitest failed with ${run.signal ?? `status ${run.status}`}.`,
    );
  const file = join(report, "mutations.xml");
  // Without a mutant, Pitest writes no report.
  return existsSync(file) ? mutantsIn(readFileSync(file, "utf8")) : [];
}

/** @returns the goal, and what runs the tests in each mode. */
export function withPitest({ BASE, PACKAGE, GOAL }) {
  const sources = `${PACKAGE.replaceAll(":", "/").replace(/^\//u, "")}/src/main/`;
  const pathOf = new Map(
    git("ls-files", "-z", "--", sources)
      .split("\0")
      .filter((path) => path.endsWith(".kt"))
      .map((path) => {
        const name = packageOf(readFileSync(path, "utf8"));
        return [`${name ? `${name}.` : ""}${basename(path)}`, path];
      }),
  );
  const outcome = (mutants) => {
    if (!mutants) return { finished: false, results: [] };
    const results = mutants.map((mutant) => ({
      ...mutant,
      file: pathOf.get(mutant.source) ?? mutant.source,
    }));
    const uncovered = results.filter(
      ({ status }) => status === "NoCoverage",
    ).length;
    return {
      plan: {
        covered: results.length - uncovered,
        uncovered,
        keys: results.map(({ key }) => key),
      },
      results,
      finished: true,
    };
  };
  return {
    goal: Number(GOAL),
    changed(seconds) {
      const lines = changesSince(
        BASE,
        (path) => path.startsWith(sources) && path.endsWith(".kt"),
        changedLines,
      );
      if (lines.size === 0) return undefined;
      const classes = [...lines.keys()].flatMap((path) =>
        classesIn(path, readFileSync(path, "utf8")),
      );
      return outcome(
        test(PACKAGE, classes, seconds)?.filter(({ source, line }) =>
          lines
            .get(pathOf.get(source))
            ?.some(({ first, last }) => line >= first && line <= last),
        ),
      );
    },
    nightly: (_, seconds) => outcome(test(PACKAGE, [], seconds)),
  };
}
