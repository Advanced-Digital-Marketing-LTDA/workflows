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
import { score } from "../mutation-tests/mutation-tests.mjs";
import { classesIn, mutantsIn } from "../mutation-tests/with-pitest.mjs";
import { isMutated, patternsFor } from "../mutation-tests/with-stryker.mjs";
import { changedLines } from "../shared/changes.mjs";
import {
  choose,
  onLines,
  readEvents,
  shuffle,
} from "../shared/live-results.mjs";

const script = fileURLToPath(
  new URL("../mutation-tests/mutation-tests.mjs", import.meta.url),
);

/** A repeatable stream of numbers from 0 up to 1. */
function numbers(seed = 7) {
  let state = seed;
  return () => (state = (state * 48271) % 2147483647) / 2147483647;
}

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

const plans = (count) =>
  Array.from({ length: count }, (_, id) => ({
    plan: id % 5 === 4 ? "EarlyResult" : "Run",
    mutant: {
      id,
      fileName: "a.ts",
      location: { start: { line: id }, end: { line: id } },
    },
    runOptions: { testFilter: id % 3 === 0 ? [] : ["t"] },
  }));
const byId = ({ id }) => `k${id}`;

test("night after night, every mutant is tested once and none twice", () => {
  const random = numbers();
  const done = new Set();
  const all = plans(100).filter(({ plan }) => plan === "Run").length;
  for (let night = 0; done.size < all; night += 1) {
    const left = plans(100);
    const { covered, uncovered, keys } = choose(left, { done }, byId, random);
    assert.equal(covered + uncovered, all);
    assert.equal(keys.length, all);
    assert.equal(left.length, all - done.size);
    for (const { mutant } of left.slice(0, 1 + Math.floor(random() * 30))) {
      assert.ok(!done.has(byId(mutant)));
      done.add(byId(mutant));
    }
    assert.ok(night < all);
  }
});

test("with changed lines, only the mutants on them run", () => {
  const list = plans(20);
  const lines = { "a.ts": [{ first: 1, last: 4 }] };
  const chosen = choose(list, { lines, done: new Set() }, byId);
  assert.deepEqual(list.map(({ mutant }) => mutant.id).sort(), [0, 1, 2, 3]);
  assert.deepEqual([chosen.covered, chosen.uncovered], [2, 2]);
});

const results = (counts) =>
  Object.entries(counts).flatMap(([status, count]) =>
    Array.from({ length: count }, () => ({ status })),
  );

test("a finished run scores as Stryker does", () => {
  const plan = { covered: 10, uncovered: 2 };
  const all = {
    Killed: 6,
    Timeout: 1,
    Survived: 1,
    RuntimeError: 2,
    NoCoverage: 2,
  };
  assert.equal(score(plan, results(all), true), 70);
  assert.equal(
    score({ covered: 0, uncovered: 3 }, results({ NoCoverage: 3 }), true),
    0,
  );
});

test("a stopped run weighs untested code against the covered mutants, not against the few tested", () => {
  const plan = { covered: 90, uncovered: 10 };
  const some = results({ Killed: 5, NoCoverage: 10 });
  assert.equal(score(plan, some, false), 90);
  assert.equal(score(plan, results({ NoCoverage: 10 }), false), undefined);
  assert.equal(score({ covered: 0, uncovered: 0 }, [], true), undefined);
});

test("a score stays between 0 and 100", () => {
  const random = numbers();
  const some = () => Math.floor(random() * 9);
  for (let run = 0; run < 500; run += 1) {
    const tested = { Killed: some(), Timeout: some(), Survived: some() };
    const covered = tested.Killed + tested.Timeout + tested.Survived + some();
    const result = score(
      { covered, uncovered: some() },
      results(tested),
      run % 2 === 0,
    );
    assert.ok(result === undefined || (result >= 0 && result <= 100));
  }
});

test("half a line left by a stopped run is ignored", () => {
  assert.deepEqual(readEvents('{"type":"plan"}\n{"typ'), [{ type: "plan" }]);
  assert.deepEqual(readEvents(""), []);
});

/** Stands in for Stryker: records its config and options, and reports the events the test prepared. */
const STRYKER = `
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const config = JSON.parse(readFileSync(process.argv[3], "utf8"));
const options = JSON.parse(readFileSync(process.env.LIVE_OPTIONS, "utf8"));
writeFileSync("given.json", JSON.stringify({ config, options }));
if (existsSync("fail")) process.exit(1);
if (existsSync("events.jsonl")) copyFileSync("events.jsonl", process.env.LIVE_EVENTS);
if (existsSync("hang")) setTimeout(() => {}, 60_000);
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

/** The events of a run with these results. */
function saw(counts, plan) {
  const list = results(counts).map(({ status }, index) => ({
    type: "result",
    key: `k${index}`,
    status,
    file: "src/x.ts",
    line: 2,
    mutatorName: "StringLiteral",
    replacement: '""',
  }));
  const keys = list.map(({ key }) => key);
  const uncovered = counts.NoCoverage ?? 0;
  const start = {
    type: "plan",
    covered: list.length - uncovered,
    uncovered,
    keys,
    ...plan,
  };
  return [start, ...list].map((event) => `${JSON.stringify(event)}\n`).join("");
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
      STATE: join(cwd, "state/state.json"),
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_OUTPUT: join(cwd, "output"),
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
  repo.save({ "events.jsonl": saw({ Killed: 3, Survived: 1 }) });
  const result = await run(repo);
  assert.equal(result.status, 1, result.output);
  assert.match(result.summary, /Score: 75%\*\*, and the goal is 80%/u);
  assert.match(result.summary, /`src\/x\.ts:2` StringLiteral/u);
  assert.deepEqual(result.given.config.mutate, ["src/x.ts:2-2"]);
  assert.equal(result.given.config.incremental, false);
  assert.deepEqual(result.given.options.lines, {
    "src/x.ts": [{ first: 2, last: 2 }],
  });
});

test("a pull request at the goal passes", async (t) => {
  const repo = repository(t);
  repo.save({ "events.jsonl": saw({ Killed: 4, Survived: 1 }) });
  assert.equal((await run(repo)).status, 0);
});

test("without a goal, the score is only reported", async (t) => {
  const repo = repository(t);
  repo.save({
    "events.jsonl": saw({ Survived: 1 }),
    "stryker.config.mjs": 'export default { mutate: ["src/**/*.ts"] };',
  });
  const result = await run(repo);
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /Score: 0%/u);
});

test("a run stopped at the limit is scored on what it got through", async (t) => {
  const repo = repository(t);
  repo.save({
    "events.jsonl": saw({ Killed: 1, Survived: 3 }, { covered: 50 }),
    hang: "",
  });
  const result = await run(repo, { MINUTES: "0.02" });
  assert.equal(result.status, 1, result.output);
  assert.match(result.summary, /Tested 4 of 50 mutants/u);
});

test("a run stopped before any test warns that nothing was tested", async (t) => {
  const repo = repository(t);
  repo.save({ hang: "" });
  const result = await run(repo, { MINUTES: "0.02" });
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
  repo.save({ "events.jsonl": saw({ Killed: 1 }) });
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

test("the command fails when Stryker fails or gives no plan", async (t) => {
  const repo = repository(t);
  assert.match((await run(repo)).output, /ended without a plan/u);
  repo.save({ fail: "" });
  const failed = await run(repo);
  assert.notEqual(failed.status, 0);
  assert.match(failed.output, /Stryker failed with status 1/u);
});

test("the command refuses bad settings", async (t) => {
  const repo = repository(t);
  repo.save({ "empty.mjs": "export default {};" });
  for (const env of [
    { MODE: "all" },
    { TOOL: "other" },
    { TOOL: "toString" },
    { TOOL: "cargo-mutants" },
    { TOOL: "cargo-mutants", PACKAGE: "x", GOAL: "0" },
    { TOOL: "cargo-mutants", PACKAGE: "x", GOAL: "80", BASE: "" },
    { MINUTES: "0" },
    { MINUTES: "" },
    { BASE: "" },
    { BASE: "missing" },
    { CONFIG: "empty.mjs" },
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

test("a night takes up where the last one stopped, and rests once all is tested", async (t) => {
  const repo = repository(t);
  const { env, sent } = await issues(t, []);
  const keys = ["k0", "k1", "k2", "k3"];
  repo.save({
    "events.jsonl": saw({ Killed: 2 }, { covered: 4, keys }),
    hang: "",
  });
  const first = await run(repo, { ...env, MINUTES: "0.02" });
  assert.equal(first.status, 0, first.output);
  assert.deepEqual(first.given.options.done, []);
  assert.match(
    readFileSync(join(repo.cwd, "output"), "utf8"),
    /^(?:saved=true\n)+$/u,
  );

  rmSync(join(repo.cwd, "hang"));
  const rest = saw({ Killed: 4 }).split("\n");
  repo.save({ "events.jsonl": [rest[0], rest[3], rest[4], ""].join("\n") });
  const second = await run(repo, env);
  assert.deepEqual(second.given.options.done, ["k0", "k1"]);
  assert.match(second.summary, /2 mutants tonight, and 4 of 4/u);
  assert.match(second.summary, /Score so far: 100%/u);

  assert.equal((await run(repo, env)).given, null);
  repo.commit({ "src/x.ts": "new\n" });
  assert.deepEqual((await run(repo, env)).given.options.done, []);
  assert.deepEqual(sent, []);
});

test("results of code that is gone are dropped", async (t) => {
  const repo = repository(t);
  const { env } = await issues(t, []);
  repo.save({ "events.jsonl": saw({ Killed: 9 }, { covered: 20 }), hang: "" });
  await run(repo, { ...env, MINUTES: "0.02" });
  repo.save({
    "events.jsonl": saw(
      { Killed: 1 },
      { covered: 5, keys: ["k0", "k7", "new"] },
    ),
  });
  const result = await run(repo, { ...env, MINUTES: "0.02" });
  assert.match(result.summary, /and 2 of 5 in this round/u);
});

test("below the goal, a night opens one issue and later updates it", async (t) => {
  const weak = saw({ Killed: 1, Survived: 1 });
  const title = "Mutation tests: weak spots (server/a.mjs)";
  const none = await issues(t, [{ number: 3, title, pull_request: {} }]);
  const repo = repository(t);
  repo.save({ "events.jsonl": weak });
  const opened = await run(repo, none.env);
  assert.equal(opened.status, 0, opened.output);
  assert.equal(none.sent.length, 1);
  assert.deepEqual([none.sent[0].method, none.sent[0].title], ["POST", title]);
  assert.match(none.sent[0].body, /`src\/x\.ts:2`/u);

  const one = await issues(t, [{ number: 4, title }]);
  const again = repository(t);
  again.save({ "events.jsonl": weak });
  await run(again, one.env);
  assert.deepEqual(
    one.sent.map(({ method, url }) => [method, url]),
    [["PATCH", "/repos/o/r/issues/4"]],
  );
});

/** Stands in for cargo-mutants: lists four mutants, records its arguments and tests the ones it was not told to skip. */
const CARGO = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const names = [2, 3, 4, 5].map((line) => "src/a.rs:" + line + ":1: replace + with -");
if (args.includes("--list")) {
  if (!existsSync("nothing")) console.log(JSON.stringify(names.map((name, index) => ({ name, file: "src/a.rs", span: { start: { line: index + 2 } } }))));
  process.exit();
}
writeFileSync("given.json", JSON.stringify(args));
if (existsSync("fail")) process.exit(4);
const out = args[args.indexOf("--output") + 1] + "/mutants.out/";
const skipped = readFileSync(out + "caught.txt", "utf8").split("\\n");
writeFileSync(out + "caught.txt", "");
const left = names.filter((name) => !skipped.includes(name));
for (const name of left.slice(0, Number(readFileSync("some", "utf8"))))
  appendFileSync(out + (name.includes("a.rs:5") ? "missed.txt" : "caught.txt"), name + "\\n");
if (existsSync("hang")) setTimeout(() => {}, 60_000);
else process.exit(left.some((name) => name.includes("a.rs:5")) ? 2 : 0);
`;
function rust(t, some) {
  const repo = repository(t);
  repo.save({ "bin/cargo": CARGO, "src/a.rs": "one\n", some });
  chmodSync(join(repo.cwd, "bin/cargo"), 0o755);
  const env = {
    TOOL: "cargo-mutants",
    PACKAGE: "x",
    GOAL: "80",
    PATH: `${join(repo.cwd, "bin")}:${dirname(process.execPath)}:${process.env.PATH}`,
  };
  return { repo, env };
}

test("Rust: a pull request below the goal fails and lists the survivor", async (t) => {
  const { repo, env } = rust(t, "4");
  const result = await run(repo, env);
  assert.equal(result.status, 1, result.output);
  assert.match(result.summary, /Score: 75%/u);
  assert.match(result.summary, /`src\/a\.rs:5` replace \+ with -/u);
  assert.ok(result.given.includes("--in-diff"));
});

test("Rust: a stopped run is scored, and one with nothing to mutate or a failure is not", async (t) => {
  const { repo, env } = rust(t, "2");
  repo.save({ hang: "" });
  const stopped = await run(repo, { ...env, MINUTES: "0.02" });
  assert.equal(stopped.status, 0, stopped.output);
  assert.match(stopped.summary, /Tested 2 of 4 mutants/u);
  repo.save({ fail: "" });
  assert.match((await run(repo, env)).output, /failed with status 4/u);
  repo.save({ nothing: "" });
  const none = await run(repo, env);
  assert.equal(none.status, 0, none.output);
  assert.equal(none.given, null);
});

test("Rust: a night takes up where the last one stopped", async (t) => {
  const { repo, env } = rust(t, "3");
  const { env: nightly, sent } = await issues(t, []);
  repo.save({ hang: "" });
  const first = await run(repo, { ...env, ...nightly, MINUTES: "0.02" });
  assert.match(first.summary, /3 mutants tonight, and 3 of 4/u, first.output);
  rmSync(join(repo.cwd, "hang"));
  const second = await run(repo, { ...env, ...nightly });
  assert.match(second.summary, /1 mutant tonight, and 4 of 4/u);
  assert.match(second.summary, /Score so far: 75%/u);
  assert.equal(sent.length, 1);
});

test("a night whose report failed is followed by one that reports", async (t) => {
  let working = false;
  const { env, sent } = await issues(t, [], () => working);
  const repo = repository(t);
  repo.save({ "events.jsonl": saw({ Survived: 1 }) });
  const failed = await run(repo, env);
  assert.notEqual(failed.status, 0);
  assert.match(failed.output, /GitHub answered 503/u);
  working = true;
  assert.equal((await run(repo, env)).status, 0);
  assert.equal(sent.length, 1);
  assert.equal((await run(repo, env)).given, null);
});

test("Kotlin: a file's classes are found, with its package and the class of its functions", () => {
  const source =
    "package a.b\n\n@JvmInline value class One(val x: Int)\ninternal data class Two(\nobject Three {\n  class Nested\nfun interface Four\n// class Not\n";
  assert.deepEqual(
    classesIn("core/File.kt", source).filter((name) => !name.endsWith("$*")),
    ["a.b.FileKt", "a.b.One", "a.b.Two", "a.b.Three", "a.b.Four"],
  );
});

const mutation = (status, line) =>
  `<mutation detected='false' status='${status}' numberOfTestsRun='1'><sourceFile>File.kt</sourceFile><mutatedClass>a.b.One$Nested</mutatedClass><mutatedMethod>&lt;init&gt;</mutatedMethod><methodDescription>()V</methodDescription><lineNumber>${line}</lineNumber><mutator>M</mutator><indexes><index>4</index></indexes><blocks><block>0</block></blocks><killingTest/><description>removed call to &#39;a&#39;</description></mutation>\n`;
const pitestReport = (...mutations) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<mutations partial="true">\n${mutations.join("")}</mutations>\n`;

test("Kotlin: a Pitest report gives each mutant's place, change and status", () => {
  const [found] = mutantsIn(pitestReport(mutation("NO_COVERAGE", 7)));
  const { key, ...rest } = found;
  assert.deepEqual(rest, {
    status: "NoCoverage",
    source: "a.b.File.kt",
    line: 7,
    change: "removed call to 'a' in <init>",
  });
  assert.equal(key.length, 20);
  assert.throws(() => mutantsIn(pitestReport(mutation("NEW", 7))), /NEW/u);
});

const GRADLE = `#!/bin/sh
echo "$PITEST_CLASSES" > classes
[ -f hang ] && sleep 60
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

test("Kotlin: a run that ends early or finds no mutant does not fail", async (t) => {
  const { repo, env } = kotlin(t);
  assert.match((await run(repo, env)).summary, /nothing to mutate/u);
  repo.save({ hang: "" });
  const stopped = await run(repo, { ...env, MINUTES: "0.02" });
  assert.equal(stopped.status, 0, stopped.output);
  assert.match(stopped.output, /^::warning title=Mutation tests::/mu);
});

test("Kotlin: a night tests everything", async (t) => {
  const { env: nightly, sent } = await issues(t, []);
  const { repo, env } = kotlin(
    t,
    mutation("SURVIVED", 2),
    mutation("KILLED", 3),
  );
  const result = await run(repo, { ...env, ...nightly });
  assert.equal(result.status, 0, result.output);
  assert.match(result.summary, /Score so far: 50%/u);
  assert.equal(readFileSync(join(repo.cwd, "classes"), "utf8"), "\n");
  assert.equal(sent.length, 1);
});
