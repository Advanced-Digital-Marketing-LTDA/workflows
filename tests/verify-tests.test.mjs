import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { temporaryRepository } from "./repository.mjs";
import {
  declarations,
  listed,
  narrowed,
  onlyTests,
  sample,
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
const report = (mutants, tests = [["a", 1]]) => ({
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
    result.useless.map(({ names, ran }) => [names[0], ran]),
    [
      ["cheat > runs code, checks nothing", 20],
      ["cheat > property that checks nothing", 20],
    ],
  );
  assert.deepEqual(
    result.unchecked.map(({ names }) => names[0]),
    ["cheat > no code touched"],
  );
  assert.equal(result.verified, 2);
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
});

test("a test without a line keeps its whole file, also when other tests have lines", () => {
  const result = verify(
    report(
      [mutant("Survived", ["whole"]), mutant("Killed", ["b"], ["b"])],
      [["whole"], ["b", 10]],
    ),
    changed([{ first: 12, last: 12 }]),
  );
  assert.deepEqual(
    [result.useless.map(({ names }) => names[0]), result.verified],
    [["whole"], 1],
  );
});

test("a changed test file missing from the report is listed as not checked", () => {
  const result = verify(report([]), new Map([["src/new.test.ts", everyLine]]));
  assert.deepEqual(result.unchecked, [{ file: "src/new.test.ts" }]);
});

test("a report is refused when Stryker ran none of the tests that cover a mutant", () => {
  const silent = { ...mutant("Survived", ["a"]), testsCompleted: 0 };
  assert.throws(() => verify(report([silent]), changed()), /prove nothing/u);
  assert.equal(
    verify(report([{ ...silent, testsCompleted: 1 }]), changed()).useless
      .length,
    1,
  );
  assert.equal(
    verify(report([{ ...silent, status: "Ignored" }]), changed()).unchecked
      .length,
    1,
  );
});

test("an unknown mutant status is refused", () => {
  assert.throws(
    () => verify(report([mutant("Pending")]), new Map()),
    /Pending/u,
  );
});

test("a test is never both verified and useless, and a kill always verifies it", () => {
  let seed = 7;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const statuses = [
    "Killed",
    "Survived",
    "Timeout",
    "NoCoverage",
    "Ignored",
    "CompileError",
  ];
  for (let run = 0; run < 300; run += 1) {
    const mutants = Array.from({ length: next(8) }, () => {
      const status = statuses[next(statuses.length)];
      return mutant(status, ["a"], status === "Killed" && next(2) ? ["a"] : []);
    });
    const { verified, useless, unchecked } = verify(report(mutants), changed());
    assert.equal(verified + useless.length + unchecked.length, 1);
    assert.equal(
      verified === 1,
      mutants.some(({ killedBy }) => killedBy.length > 0),
    );
    const with1 = verify(
      report([...mutants, mutant("Killed", ["a"], ["a"])]),
      changed(),
    );
    assert.equal(with1.verified, 1);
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

test("the repository's config keeps its settings and exclusions, and loses what would hide a useless test", () => {
  const own = {
    testRunner: "vitest",
    ignoreStatic: true,
    concurrency: 1,
    coverageAnalysis: "off",
    mutate: ["src/**/*.ts", "!src/gen/**"],
  };
  const {
    testRunner,
    ignoreStatic,
    concurrency,
    coverageAnalysis,
    disableBail,
    mutate,
    testFiles,
  } = narrowed(own, ["src/[id]/a.test.ts"], ["src/a.ts:1-3"]);
  assert.deepEqual(
    {
      testRunner,
      ignoreStatic,
      concurrency,
      coverageAnalysis,
      disableBail,
      mutate,
      testFiles,
    },
    {
      testRunner: "vitest",
      ignoreStatic: true,
      concurrency: 1,
      coverageAnalysis: "perTest",
      disableBail: true,
      mutate: ["src/a.ts:1-3", "!src/gen/**"],
      testFiles: ["src/[[]id[]]/a.test.ts"],
    },
  );
  assert.deepEqual(narrowed({}, [], ["a.ts"]).mutate, ["a.ts"]);
});

test("a sample stays inside the file, spreads over it and takes short or bracketed files whole", () => {
  for (const lines of [40, 41, 99, 1000]) {
    const windows = sample("a.ts", lines).map((pattern) =>
      pattern
        .match(/^a\.ts:(\d+)-(\d+)$/u)
        .slice(1)
        .map(Number),
    );
    assert.equal(windows.length, 10);
    assert.ok(
      windows.every(
        ([first, last], index) =>
          first <= last &&
          last <= lines &&
          first > (windows[index - 1]?.[1] ?? 0),
      ),
    );
    assert.ok(windows.at(-1)[1] > lines * 0.8);
  }
  assert.deepEqual(sample("a.ts", 39), ["a.ts"]);
  assert.deepEqual(sample("[id]/a.ts", 900), ["[[]id[]]/a.ts"]);
});

test("the hook for the second round skips every test but the named ones", () => {
  const source = onlyTests(['a > says "hi" ${1}', "top"]).replace(
    /^import .*$/mu,
    "",
  );
  let hook;
  new Function("verifyTestsHook", source)((given) => (hook = given));
  const skipped = (...names) => {
    const file = { name: "x.test.ts" };
    file.file = file;
    let task = file;
    for (const name of names) task = { name, suite: task, file };
    let done = false;
    hook({ task, skip: () => (done = true) });
    return done;
  };
  assert.deepEqual(
    [
      skipped("a", 'says "hi" ${1}'),
      skipped("top"),
      skipped("a", "top"),
      skipped("a", "other"),
    ],
    [false, false, true, true],
  );
});

const NAMES = ["a", "b"];
const file = (...bodies) =>
  [
    'import { x } from "./x.js";',
    ...bodies.flatMap((body, index) => [
      `test ${NAMES[index]}`,
      ...body,
      "end",
    ]),
  ].join("\n") + "\n";
const CHECKED = ["  run()", "  expect()"];
const WEAK = ["  run()"];

/** Stands in for Stryker: records the config it was given and writes the report the test prepared. */
const STRYKER = `
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const [, , command, path] = process.argv;
if (command !== "run") process.exit(9);
const rounds = existsSync("given.json") ? JSON.parse(readFileSync("given.json", "utf8")) : [];
const config = JSON.parse(readFileSync(path, "utf8"));
const wish = JSON.parse(readFileSync(process.env.SAMPLE_WISH, "utf8"));
writeFileSync("given.json", JSON.stringify([...rounds, { ...config, wish, texts: config.testFiles.map((name) => readFileSync(name.replace(/\\[(.)\\]/g, "$1"), "utf8")) }]));
if (existsSync("fail")) process.exit(1);
const report = ["prepared-" + (rounds.length + 1) + ".json", "prepared.json"].find((name) => existsSync(name));
if (report) copyFileSync(report, config.jsonReporter.fileName);
const sample = "sample-" + (rounds.length + 1) + ".json";
if (existsSync(sample)) copyFileSync(sample, process.env.SAMPLE_RESULT);
else writeFileSync(process.env.SAMPLE_RESULT, '{"chosen":999,"total":999}');
`;

const repository = (t, changes) =>
  temporaryRepository(t, changes, {
    "node_modules/@stryker-mutator/core/package.json": '{"type":"module"}',
    "node_modules/@stryker-mutator/core/bin/stryker.js": STRYKER,
  });

function run({ root, cwd, project, base, save }, prepared, env = {}) {
  if (prepared) save({ "prepared.json": JSON.stringify(prepared) });
  const summary = join(root, "summary.md");
  rmSync(summary, { force: true });
  rmSync(join(cwd, "given.json"), { force: true });
  const done = spawnSync(process.execPath, [script], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      BASE: base,
      TESTS: "src/**/*.test.ts",
      CONFIG: "stryker.config.mjs",
      MINUTES: "5",
      PROJECT_PATH: project,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  return {
    ...done,
    summary: read(summary),
    given: JSON.parse(read(join(cwd, "given.json")) || "[]"),
  };
}

const weakened = {
  before: { "src/x.test.ts": file(CHECKED, CHECKED) },
  after: { "src/x.test.ts": file(CHECKED, WEAK) },
};
const weakenedBoth = {
  before: { "src/x.test.ts": file(CHECKED, CHECKED) },
  after: { "src/x.test.ts": file(WEAK, WEAK) },
};
/** Test a, on line 2, kills the mutant; test b, on line 6, only runs it. */
const onlyFirstKills = (name = "b") => {
  const made = report(
    [mutant("Killed", ["a", "b"], ["a"])],
    [
      ["a", 2],
      ["b", 6],
    ],
  );
  made.testFiles["src/x.test.ts"].tests[1].name = name;
  return made;
};

test("the command fails on a test whose assertion was deleted, and points at it", (t) => {
  const done = run(repository(t, weakened), onlyFirstKills());
  assert.equal(done.status, 1, done.stderr);
  assert.match(done.stdout, /::error file=src\/x\.test\.ts,line=6,/u);
  assert.match(done.summary, /0 verified, 1 detect nothing/u);
  assert.deepEqual(
    [done.given[0].testFiles, done.given[0].mutate, done.given[0].testRunner],
    [["src/x.test.ts"], ["src/x.ts"], "vitest"],
  );
});

test("the command passes when the changed tests detect mutants", (t) => {
  const done = run(
    repository(t, weakened),
    report(
      [mutant("Killed", ["a", "b"], ["b"])],
      [
        ["a", 2],
        ["b", 6],
      ],
    ),
  );
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.summary, /1 verified, 0 detect nothing/u);
});

test("the command judges a newly added test file, also when it looks binary to git", (t) => {
  for (const text of [file(CHECKED, WEAK), `${file(CHECKED, WEAK)}\0`]) {
    const done = run(
      repository(t, {
        before: { "a.txt": "a" },
        after: { "src/x.test.ts": text },
      }),
      onlyFirstKills(),
    );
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
  const done = run(repo, onlyFirstKills());
  assert.deepEqual([done.status, done.given], [0, []]);
});

test("only the code that changed tests import is mutated, with other tests left out", (t) => {
  const imports = [
    'import "../b";',
    'import { c } from "$lib/c.js";',
    "import {\n  d\n} from '#lib/d.js';",
    'await import("./[id]/+server.js");',
    'await import ("../late.js");',
    'import e from "./e/index.js";',
    'import "./x.test.ts";',
    'import data from "./data.json";',
    'import "./missing.js";',
    'import v from "vitest";',
    "change()",
  ];
  const repo = repository(t, {
    before: { "a.txt": "a" },
    after: {
      "src/r/y.test.ts": imports.join("\n"),
      "src/b.ts": "",
      "src/late.js": "",
      "src/lib/c.js": "",
      "src/lib/d.ts": "",
      "src/r/[id]/+server.ts": "",
      "src/r/e/index.ts": "",
      "src/r/x.test.ts": "x()",
      "src/r/data.json": "{}",
      "e2e/z.spec.ts": 'import "../src/x.js"; z()',
    },
  });
  const done = run(repo, report([]));
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(done.given[0].testFiles, ["src/r/y.test.ts"]);
  assert.equal(done.given[0].incremental, false);
  assert.equal(done.given[0].thresholds.break, null);
  assert.deepEqual(done.given[0].mutate, [
    "src/b.ts",
    "src/lib/c.js",
    "src/lib/d.ts",
    "src/r/[[]id[]]/+server.ts",
    "src/late.js",
    "src/r/e/index.ts",
  ]);
  assert.match(done.summary, /`src\/r\/x\.test\.ts`/u);
});

test("a JSON Stryker config and a base branch name work", (t) => {
  const repo = repository(t, {
    ...weakened,
    before: {
      ...weakened.before,
      "stryker.config.json": '{"testRunner":"jest"}',
    },
  });
  const done = run(repo, onlyFirstKills(), {
    BASE: "main",
    CONFIG: "stryker.config.json",
  });
  assert.deepEqual([done.status, done.given[0].testRunner], [1, "jest"]);
});

test("the command works in a subfolder and reports paths from the repository root", (t) => {
  const done = run(
    repository(t, { ...weakened, project: "relay" }),
    onlyFirstKills(),
  );
  assert.match(done.stdout, /::error file=relay\/src\/x\.test\.ts,line=6,/u);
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

test("the command fails when Stryker is missing, fails or writes no report", (t) => {
  const repo = repository(t, weakened);
  assert.match(run(repo).stderr, /wrote no report/u);
  repo.save({ fail: "" });
  assert.match(
    run(repo, onlyFirstKills()).stderr,
    /Stryker failed with status 1/u,
  );
  rmSync(join(repo.cwd, "node_modules"), { recursive: true });
  const missing = run(repo, onlyFirstKills());
  assert.match(missing.stderr, /is missing/u);
  assert.notEqual(missing.status, 0);
});

test("the command refuses bad settings", (t) => {
  const repo = repository(t, weakened);
  for (const env of [
    { TESTS: "" },
    { CONFIG: "missing.mjs" },
    { MINUTES: "0" },
    { MINUTES: "soon" },
    { BASE: "" },
    { BASE: "missing" },
    { BASE: "--help" },
    { BASE: "0".repeat(40) },
  ])
    assert.notEqual(
      run(
        repo,
        report(
          [mutant("Killed", ["a", "b"], ["a", "b"])],
          [
            ["a", 2],
            ["b", 6],
          ],
        ),
        env,
      ).status,
      0,
      JSON.stringify(env),
    );
});

test("a test the sample does not prove gets a second round on whole files, whose verdict counts", (t) => {
  const repo = repository(t, {
    before: { "a.txt": "a" },
    after: {
      "src/x.ts": "x\n".repeat(100),
      "src/y.ts": "y",
      "src/x.test.ts": `import { test } from "vitest";\nimport "./y.js";\n${file(CHECKED, CHECKED)}`,
    },
  });
  const late = onlyFirstKills();
  late.files["src/x.ts"].mutants.push(mutant("Killed", ["b"], ["b"]));
  repo.save({
    "prepared-1.json": JSON.stringify(onlyFirstKills()),
    "prepared-2.json": JSON.stringify(late),
  });
  const done = run(repo);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.summary, /2 verified, 0 detect nothing, 0 not checked/u);
  assert.equal(done.given[0].mutate.length, 11);
  assert.deepEqual(done.given[1].mutate, ["src/y.ts", "src/x.ts"]);
  const own = readFileSync(join(repo.cwd, "src/x.test.ts"), "utf8");
  assert.equal(done.given[0].texts[0], own);
  assert.equal(done.given[1].texts[0], own + onlyTests(["b"]));
});

test("there is no second round when the sample proves every test", (t) => {
  const done = run(
    repository(t, weakened),
    report(
      [mutant("Killed", ["a", "b"], ["a", "b"])],
      [
        ["a", 2],
        ["b", 6],
      ],
    ),
  );
  assert.equal(done.given.length, 1);
});

test("a test file that does not use Vitest is left as it is in the second round", (t) => {
  const repo = repository(t, weakened);
  const done = run(repo, onlyFirstKills());
  assert.equal(done.given.length, 2);
  assert.equal(
    done.given[1].texts[0],
    readFileSync(join(repo.cwd, "src/x.test.ts"), "utf8"),
  );
});

test("a test named by its path in Stryker's temporary folder is followed into the second round", (t) => {
  const repo = repository(t, weakened);
  const named = (folder) => {
    const made = report([mutant("Survived", ["a"])], [["a"]]);
    made.testFiles["src/x.test.ts"].tests[0].name =
      `/w/.stryker-tmp/sandbox-${folder}/src/x.test.ts`;
    return JSON.stringify(made);
  };
  repo.save({ "prepared-1.json": named("aa"), "prepared-2.json": named("bb") });
  const done = run(repo);
  assert.equal(done.status, 1, done.stderr);
  assert.match(done.stdout, /::"src\/x\.test\.ts" runs 1 mutant/u);
});

test("a verified test that shares its name with an unproven one is not judged again", (t) => {
  const done = run(repository(t, weakenedBoth), onlyFirstKills("a"));
  assert.equal(done.status, 1, done.stderr);
  assert.match(done.summary, /1 verified, 1 detect nothing, 0 not checked/u);
  assert.match(done.stdout, /line=6,title=Test detects nothing::"a" runs 1/u);
});

test("tests without a line that share a name are judged together", (t) => {
  const made = onlyFirstKills("a");
  made.files["src/x.ts"].mutants.push(mutant("Survived", ["b", "c"]));
  made.testFiles["src/x.test.ts"].tests = ["a", "b", "c"].map((id) => ({
    id,
    name: id === "c" ? "other" : "same",
  }));
  const done = run(repository(t, weakenedBoth), made);
  assert.equal(done.status, 1, done.stderr);
  assert.match(done.summary, /1 verified, 1 detect nothing, 0 not checked/u);
  assert.match(done.stdout, /::"other" runs 1/u);
});

test("a verified test on line 1 is not judged again for a namesake without a line", (t) => {
  const made = onlyFirstKills("a");
  const [first, second] = made.testFiles["src/x.test.ts"].tests;
  first.location.start.line = 1;
  delete second.location;
  const done = run(repository(t, weakenedBoth), made);
  assert.equal(done.status, 1, done.stderr);
  assert.match(done.summary, /1 verified, 1 detect nothing, 0 not checked/u);
});

test("the command fails when a test goes missing in the second round", (t) => {
  const repo = repository(t, weakened);
  repo.save({
    "prepared-1.json": JSON.stringify(onlyFirstKills()),
    "prepared-2.json": JSON.stringify(onlyFirstKills("renamed")),
  });
  assert.match(run(repo).stderr, /judged 0 test\(s\) instead of 1/u);
});

test("a test that detects nothing in only a sample of the mutants is unproven, with a warning", (t) => {
  const repo = repository(t, weakened);
  repo.save({ "sample-2.json": '{"chosen":20,"total":90}' });
  const result = run(repo, onlyFirstKills());
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.summary, /0 detect nothing, .* 1 unproven/u);
  assert.match(result.stdout, /^::warning title=Verify tests::/mu);
});

test("a test that runs fifty mutants of a sample and detects none fails", (t) => {
  const verdict = (count) => {
    const repo = repository(t, weakened);
    const many = onlyFirstKills();
    many.files["src/x.ts"].mutants.push(
      ...Array.from({ length: count - 1 }, () => mutant("Survived", ["b"])),
    );
    repo.save({ "sample-2.json": '{"chosen":60,"total":90}' });
    return run(repo, many).status;
  };
  assert.deepEqual([verdict(49), verdict(50)], [0, 1]);
});

test("a run that tested more mutants than were chosen is refused", (t) => {
  const repo = repository(t, weakened);
  repo.save({ "sample-1.json": '{"chosen":0,"total":90}' });
  const result = run(repo, onlyFirstKills());
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not fit this version of Stryker/u);
});

test("a sample in the first round alone leaves the verdict to the second", (t) => {
  const repo = repository(t, weakened);
  repo.save({ "sample-1.json": '{"chosen":20,"total":90}' });
  assert.equal(run(repo, onlyFirstKills()).status, 1);
});

test("a glob list takes a path when some line matches it and no ! line does", () => {
  // What each glob means, stated without a glob matcher.
  const globs = {
    "src/**": (parts) => parts.length > 1 && parts[0] === "src",
    "**/db/*": (parts) => parts.at(-2) === "db",
    "**/*.test.ts": (parts) => parts.at(-1).endsWith(".test.ts"),
    "src/lib/*": (parts) =>
      parts.length === 3 && parts[0] === "src" && parts[1] === "lib",
    "nothing/**": () => false,
  };
  let seed = 11;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = (list) => list[next(list.length)];
  for (let run = 0; run < 500; run += 1) {
    const parts = [
      ...Array.from({ length: next(4) }, () => pick(["src", "lib", "db"])),
      pick(["a.test.ts", "b.ts", "c.js"]),
    ];
    const some = () => Object.keys(globs).filter(() => next(3) === 0);
    const [within, out] = [some(), some()];
    const lines = [...within, ...out.map((glob) => `!${glob}`)];
    const any = (list) => list.some((glob) => globs[glob](parts));
    assert.equal(
      listed(lines.join("\n  "))(parts.join("/")),
      any(within) && !any(out),
      `${lines} on ${parts.join("/")}`,
    );
  }
});

test("where proof is required, an unproven test fails and is run against every mutant", (t) => {
  const timedOut = report(
    [mutant("Timeout", ["a", "b"])],
    [
      ["a", 2],
      ["b", 6],
    ],
  );
  const repo = repository(t, weakened);
  // Whether each glob takes src/x.test.ts, stated without a glob matcher.
  const takes = {
    "src/**": true,
    "**/*.test.ts": true,
    "other/**": false,
    "**/y.test.ts": false,
  };
  let seed = 3;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 10; round += 1) {
    const some = () => Object.keys(takes).filter(() => next(3) === 0);
    const [within, out] = [some(), some()];
    const globs = [...within, ...out.map((glob) => `!${glob}`)].join("\n");
    const critical =
      within.some((glob) => takes[glob]) && !out.some((glob) => takes[glob]);
    const done = run(repo, timedOut, { REQUIRE_PROOF: globs });
    assert.equal(done.status, critical ? 1 : 0, globs + done.stderr);
    assert.equal(done.given[1].wish.share === 1, critical, globs);
    assert.equal(
      /title=Test is not proven/u.test(done.stdout),
      critical,
      globs,
    );
    const proven = run(
      repo,
      report(
        [mutant("Killed", ["a", "b"], ["a", "b"])],
        [
          ["a", 2],
          ["b", 6],
        ],
      ),
      { REQUIRE_PROOF: globs },
    );
    assert.equal(proven.status, 0, globs + proven.stderr);
  }
});
