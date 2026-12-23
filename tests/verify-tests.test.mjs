import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
  const diff = [
    "--- a/x",
    "+++ b/x",
    "@@ -1 +2 @@",
    "-old()",
    "+new()",
    "@@ -5,2 +7,3 @@ x",
    "-a()",
    "-b()",
    "+c()",
    "+d()",
    "+e()",
    "@@ -9,4 +12,0 @@",
    "-expect(1)",
    "@@ -1,3 +0,0 @@",
    "-y()",
    "",
  ].join("\n");
  assert.deepEqual(touchedLines(diff), [
    { first: 2, last: 2 },
    { first: 7, last: 9 },
    { first: 12, last: 12 },
    { first: 1, last: 1 },
  ]);
});

test("hunks that change only imports, comments or blank lines touch nothing", () => {
  const quiet = [
    "@@ -1 +1,4 @@",
    '-import { a } from "./a.js";',
    '+import { b } from "./b.js";',
    "+",
    "+// why",
    "+ * more",
    "",
  ];
  assert.deepEqual(touchedLines(quiet.join("\n")), []);
  assert.equal(
    touchedLines(
      [...quiet.slice(0, 5), "+const check = () => {};", ""].join("\n"),
    ).length,
    1,
  );
});

test("an edit above the first test, such as to a shared helper, is a change to every test in the file", () => {
  const result = verify(
    report(
      [mutant("Survived", ["a", "b"])],
      [
        ["a", 5],
        ["b", 10],
      ],
    ),
    changed([{ first: 2, last: 2 }]),
  );
  assert.deepEqual(
    result.useless.map(({ line }) => line),
    [5, 10],
  );
});

test("mutants that no test covers count against the score", () => {
  assert.equal(
    verify(report([mutant("Killed"), mutant("NoCoverage")]), new Map()).score,
    50,
  );
});

test("test files are recognised by name or folder", () => {
  const files = [
    "a/x.spec.tsx",
    "a/__tests__/x.js",
    "r/[id]/x.test.ts",
    "x.test.mjs",
    "a/contest.ts",
    "x.test.ts.snap",
  ];
  const { unchecked } = verify(
    report([], []),
    new Map(files.map((file) => [file, everyLine])),
  );
  assert.deepEqual(
    unchecked.map(({ file }) => file),
    files.slice(0, 4),
  );
});

test("the score can be limited to the files that changed", () => {
  const both = report([mutant("Survived")], []);
  both.files["src/y.ts"] = { mutants: [mutant("Killed")] };
  const changes = new Map([["src/y.ts", everyLine]]);
  assert.equal(verify(both, changes).score, 50);
  assert.equal(verify(both, changes, { changedOnly: true }).score, 100);
  assert.equal(verify(both, new Map(), { changedOnly: true }).score, null);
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

const NAMES = ["a", "b"];
const file = (...bodies) =>
  bodies
    .flatMap((body, index) => [`test ${NAMES[index]}`, ...body, "end"])
    .join("\n") + "\n";
const CHECKED = ["  run()", "  expect()"];
const WEAK = ["  run()"];

/** A real repository: `before` is the base commit, `after` the change, and `later` is committed on the base branch afterwards. */
function repository(t, { before, after, later, rename, project = "." }) {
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
  const commit = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    git("add", ".");
    git("commit", "-qm", "x");
  };
  git("init", "-q", "-b", "main");
  commit(before);
  git("checkout", "-qb", "change");
  if (rename) git("mv", ...rename);
  commit(after);
  if (later) {
    git("checkout", "-q", "main");
    commit(later);
    git("checkout", "-q", "change");
  }
  return { root, cwd, project, base: git("rev-parse", "main") };
}

function run({ root, cwd, project, base }, written, env = {}) {
  if (written) writeFileSync(join(cwd, "report.json"), JSON.stringify(written));
  const summary = join(root, "summary.md");
  rmSync(summary, { force: true });
  const done = spawnSync(process.execPath, [script], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      REPORT: "report.json",
      BASE: base,
      MIN_SCORE: "80",
      SCORE: "all",
      NO_REPORT: "fail",
      PROJECT_PATH: project,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  return {
    ...done,
    summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
  };
}

const weakened = {
  before: { "src/x.test.ts": file(CHECKED, CHECKED) },
  after: { "src/x.test.ts": file(CHECKED, WEAK) },
};
/** Test a, on line 1, kills the mutant; test b, on line 5, only runs it. */
const onlyFirstKills = (name = "b") => {
  const made = report(
    [mutant("Killed", ["a", "b"], ["a"])],
    [
      ["a", 1],
      ["b", 5],
    ],
  );
  made.testFiles["src/x.test.ts"].tests[1].name = name;
  return made;
};

test("the command fails on a test whose assertion was deleted, and points at it", (t) => {
  const done = run(repository(t, weakened), onlyFirstKills());
  assert.equal(done.status, 1, done.stderr);
  assert.match(done.stdout, /::error file=src\/x\.test\.ts,line=5,/u);
  assert.match(done.summary, /0 verified, 1 detect nothing/u);
});

test("the command passes when the changed tests detect mutants", (t) => {
  const done = run(
    repository(t, weakened),
    report(
      [mutant("Killed", ["a", "b"], ["b"])],
      [
        ["a", 1],
        ["b", 5],
      ],
    ),
  );
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.summary, /1 verified, 0 detect nothing/u);
});

test("the command judges a newly added test file, also when it looks binary to git", (t) => {
  for (const text of [file(CHECKED, WEAK), `\0${file(CHECKED, WEAK)}`]) {
    const repo = repository(t, {
      before: { "a.txt": "a" },
      after: { "src/x.test.ts": text },
    });
    const done = run(repo, onlyFirstKills());
    assert.equal(done.status, 1, done.stderr);
    assert.match(done.summary, /1 verified, 1 detect nothing/u);
  }
});

test("the command judges a renamed test file only where it changed", (t) => {
  const long = file([...CHECKED, ...Array(20).fill("  same()")], CHECKED);
  const repo = repository(t, {
    before: { "src/old.test.ts": long },
    rename: ["src/old.test.ts", "src/x.test.ts"],
    after: { "a.txt": "a" },
  });
  assert.equal(run(repo, onlyFirstKills()).status, 0);
});

test("tests that changed only on the base branch are not judged", (t) => {
  const repo = repository(t, {
    before: weakened.before,
    after: { "a.txt": "a" },
    later: weakened.after,
  });
  assert.equal(run(repo, onlyFirstKills()).status, 0);
});

test("the base can be a branch name", (t) => {
  assert.equal(
    run(repository(t, weakened), onlyFirstKills(), { BASE: "main" }).status,
    1,
  );
});

test("the command works in a subfolder and reports paths from the repository root", (t) => {
  const done = run(
    repository(t, { ...weakened, project: "relay" }),
    onlyFirstKills(),
  );
  assert.match(done.stdout, /::error file=relay\/src\/x\.test\.ts,line=5,/u);
});

test("a test name cannot add its own workflow commands", (t) => {
  const { stdout } = run(
    repository(t, weakened),
    onlyFirstKills("b\n::error::forged\r::notice::forged"),
  );
  assert.equal(
    stdout.split(/[\r\n]+/u).filter((line) => line.startsWith("::")).length,
    1,
  );
});

test("the command fails when the report is missing, unless nothing was mutated", (t) => {
  const repo = repository(t, weakened);
  const failed = run(repo);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /No Stryker report/u);
  const skipped = run(repo, undefined, { NO_REPORT: "nothing-mutated" });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.summary, /1 not checked/u);
});

test("the command refuses bad settings", (t) => {
  const repo = repository(t, weakened);
  const bad = [
    { MIN_SCORE: "" },
    { MIN_SCORE: "101" },
    { MIN_SCORE: "high" },
    { SCORE: "some" },
    { NO_REPORT: "skip" },
    { BASE: "" },
    { BASE: "missing" },
    { BASE: "--help" },
    { BASE: "0".repeat(40) },
  ];
  for (const env of bad)
    assert.notEqual(run(repo, report([]), env).status, 0, JSON.stringify(env));
});

test("the command fails below the minimum score and accepts the limits 0 and 100", (t) => {
  const repo = repository(t, {
    before: { "a.txt": "a" },
    after: { "a.txt": "b" },
  });
  const half = report([mutant("Survived"), mutant("Killed")], []);
  const low = run(repo, half);
  assert.equal(low.status, 1);
  assert.match(low.stdout, /strict score is 50\.00%, below 80%/u);
  assert.equal(run(repo, half, { MIN_SCORE: "50" }).status, 0);
  assert.equal(run(repo, half, { MIN_SCORE: "0" }).status, 0);
  assert.equal(run(repo, half, { MIN_SCORE: "100" }).status, 1);
  assert.equal(run(repo, half, { SCORE: "changed" }).status, 0);
});
