import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evidence, score } from "../mutation-tests/mutation-tests.mjs";
import { classesIn, mutantsIn } from "../mutation-tests/with-pitest.mjs";
import {
  fewFiles,
  isMutated,
  patternsFor,
} from "../mutation-tests/with-stryker.mjs";
import { changedLines } from "../shared/changes.mjs";
import {
  choose,
  fitting,
  onLines,
  seeded,
  shuffle,
  workers,
} from "../shared/sampler.mjs";

const script = fileURLToPath(
  new URL("../mutation-tests/mutation-tests.mjs", import.meta.url),
);

/** A repeatable stream of numbers from 0 up to 1. */
const numbers = () => seeded("7");

test("a seed gives the same numbers each time, spread evenly from 0 to 1", () => {
  const draw = (seed) => Array.from({ length: 4000 }, seeded(seed));
  const drawn = draw("ab12cd34ef");
  assert.deepEqual(draw("ab12cd34ef"), drawn);
  assert.notDeepEqual(draw("ab12cd35ef"), drawn);
  for (let tenth = 0; tenth < 10; tenth += 1) {
    const inside = drawn.filter((value) => Math.floor(value * 10) === tenth);
    assert.ok(inside.length > 300 && inside.length < 500);
  }
});

test("only added and changed lines count as new code", () => {
  const diff = [
    "@@ -1 +1 @@ function a()",
    "-old",
    "+new",
    "@@ -5,2 +5,0 @@",
    "@@ -9,0 +8,3 @@",
  ].join("\n");
  assert.deepEqual(changedLines(diff), [
    { first: 1, last: 1 },
    { first: 8, last: 10 },
  ]);
});

test("a later mutate pattern overrules an earlier one", () => {
  const patterns = ["src/**/*.ts", "!src/**/*.test.ts", "src/keep.test.ts"];
  const included = ["src/a.ts", "src/a.test.ts", "src/keep.test.ts", "x.ts"];
  assert.deepEqual(
    included.map((file) => isMutated(file, patterns)),
    [true, false, true, false],
  );
  const dotted = patterns.map((pattern) => pattern.replace("src", "./src"));
  assert.deepEqual(
    included.map((file) => isMutated(file, dotted)),
    [true, false, true, false],
  );
});

test("line ranges go to Stryker, and a bracketed file goes whole", () => {
  assert.deepEqual(
    patternsFor({
      "src/a.ts": [
        { first: 2, last: 2 },
        { first: 5, last: 9 },
      ],
      "src/[id]/b.ts": [{ first: 1, last: 1 }],
    }),
    ["src/a.ts:2-2", "src/a.ts:5-9", "src/[[]id[]]/b.ts"],
  );
});

test("a mutant counts only when all of it is on changed lines", () => {
  const at = (start, end) => ({ start: { line: start }, end: { line: end } });
  const ranges = [{ first: 3, last: 5 }];
  assert.deepEqual(
    [at(2, 4), at(1, 2), at(4, 5), at(5, 5)].map((place) =>
      onLines(place, ranges),
    ),
    [true, false, false, false],
  );
});

test("a shuffled list keeps every item", () => {
  const random = numbers();
  for (let size = 0; size < 60; size += 1) {
    const list = Array.from({ length: size }, (_, index) => index);
    const mixed = shuffle([...list], random);
    assert.deepEqual(
      mixed.sort((a, b) => a - b),
      list,
    );
  }
});

test("a sample fits the budget, and ends at the first item that does not", () => {
  const random = numbers();
  for (let run = 0; run < 300; run += 1) {
    const costs = Array.from({ length: 60 }, () => Math.ceil(random() * 50));
    const budget = Math.floor(random() * 2000);
    const chosen = fitting(costs, (cost) => cost, budget, random);
    const spent = chosen.reduce((sum, cost) => sum + cost, 0);
    assert.ok(spent <= budget || chosen.length === 10);
    // The one after it was at most 50, so the budget is nearly used up.
    assert.ok(chosen.length === 60 || spent + 50 > budget);
  }
});

test("at least ten items run when there is no time left, or all when there are fewer", () => {
  const sizes = [3, 10, 40].map(
    (length) =>
      fitting(Array.from({ length }), () => 5, -100, numbers()).length,
  );
  assert.deepEqual(sizes, [3, 10, 10]);
});

const plans = (count) =>
  Array.from({ length: count }, (_, id) => ({
    plan: id % 5 === 4 ? "EarlyResult" : "Run",
    netTime: 1000,
    mutant: {
      id,
      fileName: "a.ts",
      location: { start: { line: id }, end: { line: id } },
    },
    runOptions: { testFilter: id % 2 === 0 ? [] : ["t"] },
  }));
const ids = ({ chosen }) =>
  chosen.map(({ mutant }) => mutant.id).sort((a, b) => a - b);

test("a budget pays for covered mutants, and those that no test covers are free", () => {
  const { chosen, total } = choose(plans(100), { budget: 40_000 }, numbers());
  const covered = chosen.filter(({ mutant }) => mutant.id % 2 === 1).length;
  assert.equal(total, 80);
  assert.equal(covered, 20);
  assert.ok(chosen.length > covered && chosen.length < total);
});

test("a share is a random part of all, different each time", () => {
  const random = numbers();
  const nights = Array.from({ length: 20 }, () =>
    ids(choose(plans(100), { share: 0.5 }, random)),
  );
  for (const night of nights) assert.equal(new Set(night).size, 40);
  assert.notDeepEqual(nights[0], nights[1]);
  assert.equal(new Set(nights.flat()).size, 80);
});

test("with changed lines, only the mutants on them run", () => {
  const lines = { "a.ts": [{ first: 1, last: 4 }] };
  const chosen = choose(plans(20), { lines, budget: 1e9 }, numbers());
  assert.deepEqual([ids(chosen), chosen.total], [[0, 1, 2, 3], 4]);
});

test("the number of mutants tested at once is Stryker's", () => {
  assert.deepEqual(
    [
      workers(3, 8),
      workers("50%", 4),
      workers(undefined, 4),
      workers(undefined, 8),
    ],
    [3, 2, 4, 7],
  );
});

const results = (counts) =>
  Object.entries(counts).flatMap(([status, count]) =>
    Array.from({ length: count }, () => ({ status })),
  );

test("random files are added until their tests would be more than ten", () => {
  const random = numbers();
  for (let run = 0; run < 200; run += 1) {
    const testsOf = new Map(
      Array.from({ length: 30 }, (_, id) => [
        `f${id}`,
        Array.from(
          { length: Math.floor(random() * 5) },
          () => `t${Math.floor(random() * 40)}`,
        ),
      ]),
    );
    const { files, tests } = fewFiles(testsOf, random);
    assert.ok(tests.length > 0 && tests.length <= 10);
    assert.deepEqual(
      tests,
      [...new Set(files.flatMap((file) => testsOf.get(file)))].sort(
        (one, other) => one.localeCompare(other),
      ),
    );
  }
  const many = Array.from({ length: 12 }, (_, id) => `t${id}`);
  assert.equal(fewFiles(new Map([["a", many]])).tests.length, 12);
  assert.deepEqual(fewFiles(new Map([["a", []]])).tests, []);
});

test("the score counts timeouts as detected, and leaves out what could not run", () => {
  const all = {
    Killed: 6,
    Timeout: 1,
    Survived: 1,
    NoCoverage: 2,
    RuntimeError: 2,
    Ignored: 5,
  };
  assert.equal(score(results(all)), 70);
  assert.equal(score(results({ NoCoverage: 3 })), 0);
  assert.equal(score(results({ RuntimeError: 3 })), undefined);
});

const STATUSES = [
  "Killed",
  "Timeout",
  "Survived",
  "NoCoverage",
  "RuntimeError",
  "CompileError",
];
const randomCounts = (random) =>
  Object.fromEntries(
    STATUSES.map((status) => [status, Math.floor(random() * 4)]),
  );

test("the evidence names every tested mutant once, with its own status, and never hides untested files", () => {
  const random = numbers();
  for (let run = 0; run < 200; run += 1) {
    const mutants = shuffle(results(randomCounts(random)), random).map(
      ({ status }) => ({ status, file: "a.ts", line: 1, change: "same" }),
    );
    const chosen = mutants.length;
    const total = chosen + Math.floor(random() * 5);
    const all = 1 + Math.floor(random() * 5);
    const tested = Math.ceil(random() * all);
    const written = evidence({
      results: mutants,
      chosen,
      total,
      files: { tested, all },
    });
    assert.equal(new Set(written.results.map(({ id }) => id)).size, chosen);
    assert.deepEqual(
      written.results.map(({ status }) => status),
      mutants.map(({ status }) => status),
    );
    assert.equal(written.chosen, chosen);
    assert.equal(written.total, tested < all ? null : total);
  }
});

/** Stands in for Stryker: records its config and options, and reports the events the test prepared. */
const STRYKER = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const config = JSON.parse(readFileSync(process.argv[3], "utf8"));
const wish = JSON.parse(readFileSync(process.env.SAMPLE_WISH, "utf8"));
writeFileSync("given.json", JSON.stringify({ config, wish }));
if (existsSync("fail")) throw new Error("Stryker fails");
if (existsSync("run.json")) {
  const { sample, report } = JSON.parse(readFileSync("run.json", "utf8"));
  writeFileSync(process.env.SAMPLE_RESULT, JSON.stringify(sample));
  writeFileSync(config.jsonReporter.fileName, JSON.stringify(report));
}
`;
const CONFIG =
  'export default { mutate: ["src/**/*.ts"], incremental: true, thresholds: { break: 80 } };';

function repository(t, after = { "src/x.ts": "one\nTWO\nthree\n" }) {
  const cwd = mkdtempSync(join(tmpdir(), "mutation-tests-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => {
    const done = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd, encoding: "utf8" },
    );
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  const save = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
  };
  const commit = (files) => {
    save(files);
    git("add", "src", "core", "stryker.config.mjs");
    git("commit", "-qm", "x");
  };
  git("init", "-q", "-b", "main");
  save({ "core/keep": "" });
  commit({ "src/x.ts": "one\ntwo\nthree\n", "stryker.config.mjs": CONFIG });
  git("checkout", "-qb", "change");
  commit(after);
  save({
    "node_modules/@stryker-mutator/core/package.json": '{"type":"module"}',
    "node_modules/@stryker-mutator/core/bin/stryker.js": STRYKER,
  });
  return { cwd, save, commit };
}

/** A run with these results, of a sample from `total` mutants. */
function saw(counts, total) {
  const mutants = results(counts).map(({ status }) => ({
    status,
    location: { start: { line: 2 } },
    mutatorName: "StringLiteral",
    replacement: '""',
  }));
  const chosen = mutants.length;
  return JSON.stringify({
    sample: { chosen, total: total ?? chosen },
    report: { files: { "src/x.ts": { mutants } } },
  });
}

async function run({ cwd }, env = {}) {
  const summary = join(cwd, "summary.md");
  rmSync(summary, { force: true });
  rmSync(join(cwd, "given.json"), { force: true });
  const child = spawn(process.execPath, [script], {
    cwd,
    env: {
      PATH: process.env.PATH,
      MODE: "changed",
      TOOL: "stryker",
      BASE: "main",
      CONFIG: "stryker.config.mjs",
      MINUTES: "5",
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const status = await new Promise((resolve) => child.on("close", resolve));
  const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  return {
    status,
    output,
    summary: read(summary),
    given: JSON.parse(read(join(cwd, "given.json")) || "null"),
  };
}

test("a pull request below the goal fails and lists what was missed", async (t) => {
  const repo = repository(t);
  repo.save({ "run.json": saw({ Killed: 3, Survived: 1 }) });
  const result = await run(repo);
  assert.equal(result.status, 1, result.output);
  assert.match(result.summary, /Score: 75%\*\*, and the goal is 80%/u);
  assert.match(result.summary, /`src\/x\.ts:2` StringLiteral/u);
  assert.deepEqual(result.given.config.mutate, ["src/x.ts:2-2"]);
  assert.equal(result.given.config.incremental, false);
  const { lines, deadline, seed } = result.given.wish;
  assert.match(seed, /^[0-9a-f]{40}$/u);
  assert.deepEqual(lines, { "src/x.ts": [{ first: 2, last: 2 }] });
  assert.ok(Math.abs(deadline - Date.now() - 300_000) < 10_000);
});

test("a pull request at the goal passes", async (t) => {
  const repo = repository(t);
  repo.save({ "run.json": saw({ Killed: 4, Survived: 1 }) });
  assert.equal((await run(repo)).status, 0);
});

test("without a goal, the score is only reported", async (t) => {
  const repo = repository(t);
  repo.save({
    "run.json": saw({ Survived: 1 }),
    "stryker.config.mjs": 'export default { mutate: ["src/**/*.ts"] };',
  });
  const result = await run(repo);
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /Score: 0%/u);
});

test("a sample is scored on its own, and the summary says how large it was", async (t) => {
  const repo = repository(t);
  repo.save({ "run.json": saw({ Killed: 9, Survived: 1 }, 50) });
  const result = await run(repo);
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /Score: 90%/u);
  assert.match(result.summary, /Tested 10 of 50 mutants, chosen at random/u);
});

test("when no mutant could be tested, a warning says so", async (t) => {
  const repo = repository(t);
  repo.save({ "run.json": saw({ RuntimeError: 2 }) });
  const result = await run(repo);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /^::warning title=Mutation tests::/mu);
});

test("Stryker does not start when no mutated file changed", async (t) => {
  const repo = repository(t, { "src/notes.md": "new" });
  const result = await run(repo);
  assert.equal(result.status, 0, result.output);
  assert.equal(result.given, null);
});

test("with a test glob, only the closest tests and the changed ones run", async (t) => {
  const from = (path) => `import { x } from "${path}";\n`;
  const repo = repository(t);
  repo.commit({
    "src/[id]/route.ts": from("../x.js"),
    "src/far.ts": from("$lib/unrelated"),
    "src/x.test.ts": from("./x"),
    "src/[id]/route.test.ts": from("./route"),
    "src/other.test.ts": from("./far"),
  });
  repo.save({ "run.json": saw({ Killed: 1 }) });
  const files = async (base) => {
    const env = { TESTS: "src/**/*.test.ts", BASE: base };
    const { status, output, given } = await run(repo, env);
    assert.equal(status, 0, output);
    return given.config.testFiles;
  };
  repo.commit({ "src/x.ts": "one\nTHREE\n" });
  assert.deepEqual(await files("HEAD~1"), ["src/x.test.ts"]);
  // A distant test runs once it changes itself.
  const changed = `${from("./route")}new\n`;
  repo.commit({ "src/x.ts": "five\n", "src/[id]/route.test.ts": changed });
  assert.deepEqual(await files("HEAD~1"), [
    "src/[[]id[]]/route.test.ts",
    "src/x.test.ts",
  ]);
  repo.commit({ "src/x.test.ts": "", "src/x.ts": "one\nFOUR\n" });
  assert.deepEqual(await files("HEAD~1"), ["src/[[]id[]]/route.test.ts"]);
});

test("with a test glob, changed code that no test reaches fails", async (t) => {
  const result = await run(repository(t), { TESTS: "src/**/*.test.ts" });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /No test matching .* reaches src\/x\.ts/u);
  assert.equal(result.given, null);
});

test("of many tests that import a file, ten run: changed ones, its own and those nearby", async (t) => {
  const repo = repository(t);
  const from = (path) => `import "${path}";\n`;
  const near = Array.from({ length: 6 }, (_, id) => `src/a/n${id}.test.ts`);
  const far = Array.from({ length: 9 }, (_, id) => `src/b/f${id}.test.ts`);
  repo.commit({
    "src/a/y.ts": "one\n",
    "src/a/y.test.ts": from("./y"),
    ...Object.fromEntries(near.map((path) => [path, from("./y")])),
    ...Object.fromEntries(far.map((path) => [path, from("../a/y")])),
  });
  repo.commit({
    "src/a/y.ts": "two\n",
    "src/b/f8.test.ts": `${from("../a/y")}new\n`,
  });
  repo.save({
    "run.json": saw({ Killed: 1 }),
    "stryker.config.mjs": CONFIG.replace("]", ', "!src/**/*.test.ts"]'),
  });
  const { given } = await run(repo, {
    TESTS: "src/**/*.test.ts",
    BASE: "HEAD~1",
  });
  assert.deepEqual(given.config.testFiles, [
    ...near,
    "src/a/y.test.ts",
    "src/b/f0.test.ts",
    "src/b/f1.test.ts",
    "src/b/f8.test.ts",
  ]);
});

test("with a test glob, more files follow until something is mutated or half the time is used", async (t) => {
  const repo = repository(t);
  const names = Array.from({ length: 24 }, (_, id) => `src/f${id}`);
  repo.commit(
    Object.fromEntries(
      names.flatMap((name) => [
        [`${name}.ts`, "x\n"],
        [`${name}.test.ts`, `import "./${name.slice(4)}";\n`],
      ]),
    ),
  );
  const env = { TESTS: "src/**/*.test.ts", BASE: "HEAD~1" };
  repo.save({
    "run.json": saw({}),
    "stryker.config.mjs": CONFIG.replace("]", ', "!src/**/*.test.ts"]'),
  });
  const none = await run(repo, env);
  assert.equal(none.status, 0, none.output);
  assert.match(none.summary, /nothing to mutate/u);
  assert.equal(none.output.match(/^Running:$/gmu).length, 3);

  const late = await run(repo, { ...env, MINUTES: "0.0001" });
  assert.equal(late.status, 0, late.output);
  assert.match(late.output, /^::warning title=Mutation tests::The first/mu);

  repo.save({ "run.json": saw({ Killed: 4 }, 9) });
  const all = await run(repo, env);
  assert.match(all.summary, /Tested 12 of 27 mutants, chosen at random/u);
  const short = await run(repo, { ...env, MINUTES: "0.0001" });
  assert.match(
    short.summary,
    /Tested 4 of 9 mutants in 10 of 24 changed files, chosen at random/u,
  );
});

test("asking for evidence changes no outcome, and a run that fails leaves none", async (t) => {
  const random = numbers();
  const repo = repository(t);
  const file = join(repo.cwd, "evidence.json");
  for (let round = 0; round < 6; round += 1) {
    const counts = randomCounts(random);
    const size = results(counts).length;
    const total = size + Math.floor(random() * 5);
    repo.save({ "run.json": saw(counts, total) });
    rmSync(file, { force: true });
    const without = await run(repo);
    assert.equal(existsSync(file), false);
    const asked = await run(repo, { EVIDENCE: file });
    assert.deepEqual(
      [asked.status, asked.summary],
      [without.status, without.summary],
    );
    const written = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual([written.chosen, written.total], [size, total]);
    assert.equal(score(written.results), score(results(counts)));
  }
  rmSync(file);
  repo.save({ fail: "" });
  assert.notEqual((await run(repo, { EVIDENCE: file })).status, 0);
  assert.equal(existsSync(file), false);
});

test("the command fails when Stryker fails or writes no report", async (t) => {
  const repo = repository(t);
  assert.match((await run(repo)).output, /Stryker wrote no/u);
  repo.save({ fail: "" });
  const failed = await run(repo);
  assert.notEqual(failed.status, 0);
  assert.match(failed.output, /Stryker failed with status 1/u);
});

test("the command refuses bad settings", async (t) => {
  const repo = repository(t);
  repo.save({
    "empty.mjs": "export default {};",
    "ranges.mjs": 'export default { mutate: ["src/x.ts:1-9"] };',
  });
  for (const env of [
    { MODE: "all" },
    { TOOL: "other" },
    { TOOL: "toString" },
    { TOOL: "pitest" },
    { TOOL: "pitest", PACKAGE: ":core", GOAL: "0" },
    { MINUTES: "0" },
    { MINUTES: "" },
    { BASE: "" },
    { BASE: "missing" },
    { CONFIG: "empty.mjs" },
    { CONFIG: "ranges.mjs" },
  ]) {
    const result = await run(repo, env);
    assert.notEqual(result.status, 0, JSON.stringify(env));
    assert.equal(result.given, null);
  }
});

/** Stands in for GitHub's issues, and records what it was sent. */
async function issues(t, open, working = () => true) {
  const sent = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const { method, url } = request;
    if (!working()) response.statusCode = 503;
    if (method !== "GET") sent.push({ method, url, ...JSON.parse(body) });
    response.end(JSON.stringify(method === "GET" ? open : { html_url: "x" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    sent,
    env: {
      MODE: "nightly",
      GITHUB_API_URL: url,
      GITHUB_REPOSITORY: "o/r",
      SCOPE: "server/a.mjs",
      TOKEN: "t",
    },
  };
}

test("a night tests half of all the code, and reports nothing at the goal", async (t) => {
  const repo = repository(t);
  const { env, sent } = await issues(t, []);
  repo.save({ "run.json": saw({ Killed: 4, Survived: 1 }, 10) });
  const result = await run(repo, env);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.given.wish, { share: 0.5 });
  assert.deepEqual(result.given.config.mutate, ["src/**/*.ts"]);
  assert.match(result.summary, /Tested 5 of 10 mutants/u);
  assert.deepEqual(sent, []);
});

test("a night fails when nothing could be tested or the issue cannot be written", async (t) => {
  const repo = repository(t);
  const { env } = await issues(t, [], () => false);
  repo.save({ "run.json": saw({ RuntimeError: 1 }) });
  assert.match((await run(repo, env)).output, /this night proves nothing/u);
  repo.save({ "run.json": saw({ Survived: 1 }) });
  const failed = await run(repo, env);
  assert.notEqual(failed.status, 0);
  assert.match(failed.output, /GitHub answered 503/u);
});

test("below the goal, a night opens one issue and later updates it", async (t) => {
  const weak = saw({ Killed: 1, Survived: 1 });
  const title = "Mutation tests: weak spots (server/a.mjs)";
  const none = await issues(t, [{ number: 3, title, pull_request: {} }]);
  const repo = repository(t);
  repo.save({ "run.json": weak });
  const opened = await run(repo, none.env);
  assert.equal(opened.status, 0, opened.output);
  assert.equal(none.sent.length, 1);
  assert.deepEqual([none.sent[0].method, none.sent[0].title], ["POST", title]);
  assert.match(none.sent[0].body, /`src\/x\.ts:2`/u);

  const one = await issues(t, [{ number: 4, title }]);
  const again = repository(t);
  again.save({ "run.json": weak });
  await run(again, one.env);
  assert.deepEqual(
    one.sent.map(({ method, url }) => [method, url]),
    [["PATCH", "/repos/o/r/issues/4"]],
  );
});

test("Kotlin: a file's classes are found, with its package and the class of its functions", () => {
  const source =
    "package a.b\n\n@JvmInline value class One(val x: Int)\ninternal data class Two(\nobject Three {\n  class Nested\nfun interface Four\n// class Not\n";
  assert.deepEqual(
    classesIn("core/File.kt", source).filter((name) => !name.endsWith("$*")),
    ["a.b.FileKt", "a.b.One", "a.b.Two", "a.b.Three", "a.b.Four"],
  );
});

test("Kotlin: the class of a file's functions follows Kotlin's naming", () => {
  const names = (file, source) => classesIn(file, source)[0];
  assert.equal(names("core/app.kt", ""), "AppKt");
  assert.equal(names("core/my-app.kt", "package a\n"), "a.My_appKt");
  assert.equal(
    names("core/app.kt", '@file:JvmName("Demo")\n\npackage a\n'),
    "a.Demo",
  );
});

const mutation = (status, line) =>
  `<mutation detected='false' status='${status}' numberOfTestsRun='1'><sourceFile>File.kt</sourceFile><mutatedClass>a.b.One$Nested</mutatedClass><mutatedMethod>&lt;init&gt;</mutatedMethod><methodDescription>()V</methodDescription><lineNumber>${line}</lineNumber><mutator>M</mutator><indexes><index>4</index></indexes><blocks><block>0</block></blocks><killingTest/><description>removed call to &#39;a&#39;</description></mutation>\n`;
const pitestReport = (...mutations) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<mutations partial="true">\n${mutations.join("")}</mutations>\n`;

test("Kotlin: a Pitest report gives each mutant's place, change and status", () => {
  const [found] = mutantsIn(pitestReport(mutation("NO_COVERAGE", 7)));
  assert.deepEqual(found, {
    status: "NoCoverage",
    source: "a.b.File.kt",
    line: 7,
    change: "removed call to 'a' in <init>",
  });
  assert.throws(() => mutantsIn(pitestReport(mutation("NEW", 7))), /NEW/u);
});

const GRADLE = `#!/bin/sh
echo "$PITEST_CLASSES" > classes
[ -f report.xml ] && cp report.xml "$PITEST_REPORT/mutations.xml"
exit 0
`;
function kotlin(t, ...mutations) {
  const repo = repository(t);
  const path = "core/src/main/kotlin/a/b/File.kt";
  repo.commit({ [path]: "package a.b\nclass One\nval x = 1\n" });
  repo.commit({ [path]: "package a.b\nclass One\nval x = 2\n" });
  repo.save({ gradlew: GRADLE });
  chmodSync(join(repo.cwd, "gradlew"), 0o755);
  if (mutations.length > 0)
    repo.save({ "report.xml": pitestReport(...mutations) });
  const env = { TOOL: "pitest", PACKAGE: ":core", GOAL: "100", BASE: "HEAD~1" };
  return { repo, env };
}

test("Kotlin: only mutants on changed lines count for a pull request", async (t) => {
  const old = mutation("SURVIVED", 2);
  const good = kotlin(t, old, mutation("KILLED", 3));
  const passed = await run(good.repo, good.env);
  assert.equal(passed.status, 0, passed.output);
  assert.match(passed.summary, /Score: 100%/u);
  assert.match(
    readFileSync(join(good.repo.cwd, "classes"), "utf8"),
    /a\.b\.One,a\.b\.One\$\*/u,
  );
  const bad = kotlin(t, old, mutation("SURVIVED", 3));
  const failed = await run(bad.repo, bad.env);
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.summary, /`core\/src\/main\/kotlin\/a\/b\/File\.kt:3`/u);
});

test("Kotlin: the root project of a build works too", async (t) => {
  const { repo, env } = kotlin(t, mutation("KILLED", 3));
  const path = "src/main/kotlin/a/b/File.kt";
  repo.commit({ [path]: "package a.b\nclass One\nval x = 1\n" });
  const result = await run(repo, { ...env, PACKAGE: ":" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /Score: 100%/u);
});

test("Kotlin: a change without a mutant passes", async (t) => {
  const { repo, env } = kotlin(t);
  const result = await run(repo, env);
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /nothing to mutate/u);
});

test("Kotlin: a night tests the classes in half of the files", async (t) => {
  const { env: nightly, sent } = await issues(t, []);
  const { repo, env } = kotlin(
    t,
    mutation("SURVIVED", 2),
    mutation("KILLED", 3),
  );
  repo.commit({ "core/src/main/kotlin/a/b/Other.kt": "package a.b\n" });
  const result = await run(repo, { ...env, ...nightly });
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /Score: 50%/u);
  const classes = readFileSync(join(repo.cwd, "classes"), "utf8");
  assert.notEqual(classes.includes("FileKt"), classes.includes("OtherKt"));
  assert.equal(sent.length, 1);
});
