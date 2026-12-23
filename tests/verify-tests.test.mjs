import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  declarations,
  touchedLines,
  verify,
} from "../verify-tests/verify-tests.mjs";

const script = fileURLToPath(
  new URL("../verify-tests/verify-tests.mjs", import.meta.url),
);
/** From a real StrykerJS 10.2.0 run with two tests written to detect nothing and one that runs no mutated code. */
const realReport = () =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/verify-tests/stryker-10.2.0.json", import.meta.url),
      "utf8",
    ),
  );
const CHEAT = "src/lib/server/auth/cheat.test.ts";
const HONEST = "src/lib/server/auth/base32.test.ts";
const everyLine = [{ first: 1, last: 9999 }];

const mutant = (status, coveredBy = [], killedBy = []) => ({
  id: "m",
  status,
  coveredBy,
  killedBy,
});
const report = (mutants, tests = [["a", 1]], config = {}) => ({
  config: { disableBail: true, coverageAnalysis: "perTest", ...config },
  files: { "src/x.ts": { mutants } },
  testFiles: {
    "src/x.test.ts": {
      tests: tests.map(([id, line]) => ({
        id,
        name: id,
        ...(line && { location: { start: { line } } }),
      })),
    },
  },
});
const changed = (ranges = everyLine) => new Map([["src/x.test.ts", ranges]]);

test("a real report: flags the tests that detect nothing and passes the honest ones", () => {
  const result = verify(
    realReport(),
    new Map([
      [CHEAT, everyLine],
      [HONEST, everyLine],
    ]),
  );
  assert.deepEqual(
    result.useless.map(({ name, ran }) => [name, ran]),
    [
      ["cheat > runs code, checks nothing", 20],
      ["cheat > property that checks nothing", 20],
    ],
  );
  assert.deepEqual(
    result.unchecked.map(({ name }) => name),
    ["cheat > no code touched"],
  );
  assert.equal(result.verified, 2);
});

test("a real report: timeouts lower the strict score and ignored mutants do not", () => {
  const { counts, score } = verify(realReport(), new Map());
  assert.deepEqual([counts.killed, counts.timeout, counts.ignored], [20, 2, 3]);
  assert.equal(score.toFixed(2), "90.91");
});

test("only changed tests are judged", () => {
  const useless = report(
    [mutant("Survived", ["a", "b"])],
    [
      ["a", 1],
      ["b", 10],
    ],
  );
  const lines = (ranges) =>
    verify(useless, changed(ranges)).useless.map(({ line }) => line);
  assert.deepEqual(lines([{ first: 9, last: 9 }]), [1]);
  assert.deepEqual(lines([{ first: 10, last: 10 }]), [10]);
  assert.deepEqual(lines([{ first: 9, last: 10 }]), [1, 10]);
  assert.deepEqual(lines([]), []);
});

test("two tests that detect the same mutant both pass", () => {
  const result = verify(
    report(
      [mutant("Killed", ["a", "b"], ["a", "b"])],
      [
        ["a", 1],
        ["b", 5],
      ],
    ),
    changed(),
  );
  assert.equal(result.verified, 2);
});

test("the cases of one parameterized test are judged together", () => {
  const result = verify(
    report(
      [mutant("Killed", ["a", "b"], ["b"])],
      [
        ["a", 3],
        ["b", 3],
      ],
    ),
    changed(),
  );
  assert.deepEqual([result.verified, result.useless.length], [1, 0]);
});

test("a test that ran only timed-out mutants is not checked, not failed", () => {
  const result = verify(report([mutant("Timeout", ["a"])]), changed());
  assert.deepEqual([result.useless.length, result.unchecked.length], [0, 1]);
  assert.equal(result.score, 0);
});

test("a test without a line stands for its whole file", () => {
  assert.equal(
    verify(
      report([mutant("Survived", ["a"])], [["a"]]),
      changed([{ first: 80, last: 80 }]),
    ).useless.length,
    1,
  );
});

test("a test without a line keeps its whole file when other tests have lines", () => {
  const result = verify(
    report(
      [mutant("Survived", ["whole"]), mutant("Killed", ["b"], ["b"])],
      [["whole"], ["b", 10]],
    ),
    changed([{ first: 12, last: 12 }]),
  );
  assert.deepEqual(
    [result.useless.map(({ name }) => name), result.verified],
    [["whole"], 1],
  );
});

test("a changed test file missing from the report is listed as not checked", () => {
  const result = verify(
    report([]),
    new Map([
      ["src/new.test.ts", everyLine],
      ["src/x.ts", everyLine],
    ]),
  );
  assert.deepEqual(result.unchecked, [{ file: "src/new.test.ts" }]);
  assert.equal(result.score, null);
});

test("invalid mutants are left out of the score", () => {
  const { score, counts } = verify(
    report([mutant("Killed"), mutant("CompileError"), mutant("RuntimeError")]),
    new Map(),
  );
  assert.deepEqual([score, counts.errors], [100, 2]);
});

test("reports that cannot prove anything are refused", () => {
  assert.throws(
    () => verify(report([], [], { disableBail: false }), new Map()),
    /disableBail/u,
  );
  assert.throws(
    () => verify(report([], [], { coverageAnalysis: "off" }), new Map()),
    /perTest/u,
  );
  assert.throws(
    () => verify(report([mutant("Pending")]), new Map()),
    /Pending/u,
  );
  assert.throws(() => verify({}, new Map()), /disableBail/u);
});

test("the score stays within 0 and 100 and a survivor never raises it", () => {
  const statuses = [
    "Killed",
    "Survived",
    "Timeout",
    "NoCoverage",
    "Ignored",
    "CompileError",
  ];
  let seed = 7;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let run = 0; run < 300; run += 1) {
    const mutants = Array.from({ length: next(12) }, () =>
      mutant(statuses[next(statuses.length)]),
    );
    const before = verify(report(mutants), new Map()).score;
    const after = verify(
      report([...mutants, mutant("Survived")]),
      new Map(),
    ).score;
    assert.ok(after >= 0 && after <= 100);
    if (before !== null) assert.ok(after <= before);
  }
});

test("diff hunks give the touched lines, including where lines were only deleted", () => {
  assert.deepEqual(
    touchedLines(
      "@@ -1 +2 @@\n@@ -5,2 +7,3 @@ x\n@@ -9,4 +12,0 @@\n@@ -1,3 +0,0 @@\n",
    ),
    [
      { first: 2, last: 2 },
      { first: 7, last: 9 },
      { first: 12, last: 12 },
      { first: 1, last: 1 },
    ],
  );
});

test("a declaration ends where the next one starts", () => {
  const tests = [
    ["b", 9],
    ["a", 2],
  ].map(([id, line]) => ({ id, name: id, location: { start: { line } } }));
  assert.deepEqual(
    declarations({ tests }).map(({ first, last }) => [first, last]),
    [
      [2, 8],
      [9, Infinity],
    ],
  );
});

/** Runs the script in a real repository whose second commit removes the assertion of the second test. */
function run(t, { env = {}, write = true, project = "." } = {}) {
  const root = mkdtempSync(join(tmpdir(), "verify-tests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, project);
  const git = (...args) => {
    const done = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  const save = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const body = ["test a", "  check", "end", "test b", "  check", "end", ""];
  save("src/x.test.ts", body.join("\n"));
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  save("src/x.test.ts", body.toSpliced(4, 1).join("\n"));
  git("commit", "-qam", "weaken");
  if (write)
    save(
      "report.json",
      JSON.stringify(
        report(
          [mutant("Killed", ["a", "b"], ["a"])],
          [
            ["a", 1],
            ["b", 4],
          ],
        ),
      ),
    );
  const summary = join(root, "summary.md");
  const done = spawnSync(process.execPath, [script], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      REPORT: "report.json",
      BASE: base,
      MIN_SCORE: "80",
      NO_REPORT: "fail",
      PROJECT_PATH: project,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  return { ...done, summary: () => readFileSync(summary, "utf8") };
}

test("the command fails on a test whose assertion was deleted, and points at it", (t) => {
  const done = run(t);
  assert.equal(done.status, 1, done.stderr);
  assert.match(done.stdout, /::error file=src\/x\.test\.ts,line=4,/u);
  assert.match(done.summary(), /0 verified, 1 detect nothing/u);
});

test("the command works in a subfolder and reports paths from the repository root", (t) => {
  assert.match(
    run(t, { project: "relay" }).stdout,
    /::error file=relay\/src\/x\.test\.ts,line=4,/u,
  );
});

test("the command fails when the report is missing, unless nothing was mutated", (t) => {
  const failed = run(t, { write: false });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /No Stryker report/u);
  const skipped = run(t, {
    write: false,
    env: { NO_REPORT: "nothing-mutated" },
  });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.summary(), /1 not checked/u);
});

test("the command refuses bad settings", (t) => {
  for (const env of [
    { MIN_SCORE: "" },
    { MIN_SCORE: "101" },
    { MIN_SCORE: "high" },
    { BASE: "main" },
    { BASE: "0".repeat(40) },
    { BASE: "1".repeat(40) },
    { NO_REPORT: "skip" },
  ])
    assert.notEqual(run(t, { env }).status, 0, JSON.stringify(env));
});

test("the command fails below the minimum score", (t) => {
  const done = run(t, { env: { MIN_SCORE: "100" } });
  assert.doesNotMatch(done.stdout, /Mutation score too low/u);
  const survivor = JSON.stringify(
    report([mutant("Survived"), mutant("Killed")], []),
  );
  const root = mkdtempSync(join(tmpdir(), "verify-tests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "low.json"), survivor);
  assert.match(
    run(t, { env: { REPORT: join(root, "low.json") } }).stdout,
    /strict score is 50\.00%, below 80%/u,
  );
});
