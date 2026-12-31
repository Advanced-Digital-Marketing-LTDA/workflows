import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { choose, keyOf } from "../shared/sampler.mjs";
import { temporaryRepository } from "./repository.mjs";

const script = fileURLToPath(
  new URL("../test-rewrite-gate/gate.mjs", import.meta.url),
);
const sampler = new URL("../shared/sampler.mjs", import.meta.url).href;

/** For a property test file, notes the seed that is set by the time the file declares its first test. */
const NOTE_SEED = `
const noteSeed = (path, text) => {
  if (!/"\\.\\/prop\\.js"|"fast-check"/.test(text)) return;
  const set = /seed: (\\d+)/.exec(text.slice(0, text.search(/^check /m)));
  appendFileSync("seeds.log", path + " " + (set?.[1] ?? "none") + "\\n");
};
`;

/**
 * Stands in for Stryker. A line `fault N` in a mutated file is a mutant, and a test file detects it with a line
 * `check NAME N...`, unless the appended hook skips NAME. The config's `skipFaults` plants none of those. The real
 * sampler keeps the mutants asked for.
 */
const STRYKER = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { choose } from "${sampler}";
${NOTE_SEED}
const config = JSON.parse(readFileSync(process.argv[3], "utf8"));
const plain = (path) => path.replace(/\\[(.)\\]/g, "$1");
appendFileSync("runs.log", "run\\n");
for (const path of config.testFiles.map(plain)) noteSeed(path, readFileSync(path, "utf8"));
const detected = new Set();
for (const path of config.testFiles.map(plain)) {
  const text = readFileSync(path, "utf8");
  const skipped = JSON.parse(/if \\((\\[.*?\\])\\.some/.exec(text)?.[1] ?? "[]");
  for (const [, name, ids] of text.matchAll(/^check (\\S+)((?: \\d+)*)$/gm))
    if (!skipped.includes(name)) for (const id of ids.trim().split(" ")) detected.add(id);
}
const plans = config.mutate.filter((path) => !path.startsWith("!")).map(plain).flatMap((file) =>
  [...readFileSync(file, "utf8").matchAll(/^fault (\\d+)$/gm)].filter(([, id]) => !(config.skipFaults ?? []).includes(Number(id))).map(([, id]) => ({
    plan: "Run", netTime: 1, runOptions: {},
    mutant: { fileName: file, mutatorName: "Fault", replacement: id, location: { start: { line: 0, column: 0 }, end: { line: 0, column: 1 } } },
  })));
const { chosen, total } = choose(plans, JSON.parse(readFileSync(process.env.SAMPLE_WISH, "utf8")));
const files = {};
for (const { mutant: { fileName, replacement, mutatorName } } of chosen)
  (files[fileName] ??= { mutants: [] }).mutants.push({
    mutatorName, replacement, status: detected.has(replacement) ? "Killed" : "Survived",
    location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
  });
writeFileSync(config.jsonReporter.fileName, JSON.stringify({ files }));
writeFileSync(process.env.SAMPLE_RESULT, JSON.stringify({ chosen: chosen.length, total }));
`;

/** Stands in for Vitest: a line `broken NAME` is a failing test, and `unloadable` a file that does not load. */
const VITEST = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
${NOTE_SEED}
import { resolve } from "node:path";
const files = process.argv.filter((arg) => arg.endsWith(".test.ts"));
const output = process.argv.find((arg) => arg.startsWith("--outputFile=")).split("=")[1];
writeFileSync(output, JSON.stringify({ testResults: files.map((file) => {
  const text = readFileSync(file, "utf8");
  noteSeed(file, text);
  const names = [...text.matchAll(/^broken (\\S+)$/gm)].map(([, name]) => name);
  return { name: resolve(file), message: "boom", status: names.length || /^unloadable$/m.test(text) ? "failed" : "passed",
    assertionResults: names.map((title) => ({ status: "failed", ancestorTitles: [], title })) };
}) }));
`;

const repository = (t, changes) =>
  temporaryRepository(t, changes, {
    "node_modules/@stryker-mutator/core/package.json": '{"type":"module"}',
    "node_modules/@stryker-mutator/core/bin/stryker.js": STRYKER,
    "node_modules/vitest/vitest.mjs": VITEST,
  });

function run({ cwd, base }, env = {}) {
  rmSync(join(cwd, "runs.log"), { force: true });
  const done = spawnSync(process.execPath, [script], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      BASE: base,
      TESTS: "src/**/*.test.ts",
      CONFIG: "stryker.config.mjs",
      ...env,
    },
  });
  const runs = existsSync(join(cwd, "runs.log"))
    ? readFileSync(join(cwd, "runs.log"), "utf8")
    : "";
  const missed = [...done.stdout.matchAll(/^- `src\/\S+ Fault (\d+)`$/gmu)].map(
    ([, id]) => Number(id),
  );
  return {
    ...done,
    runs: runs.split("\n").length - 1,
    missed: missed.sort((a, b) => a - b),
  };
}

let seed = 5;
const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
const some = (list) => list.filter(() => next(2));

const FAULTS = [1, 2, 3, 4, 5, 6];
/** Product code: a.ts imports b.ts, so half of the faults are reached only through another file. */
const PRODUCT = {
  "src/a.ts": 'import "./b.js";\nfault 1\nfault 2\nfault 3\n',
  "src/b.ts": "fault 4\nfault 5\nfault 6\n",
  "src/helper.ts": "fault 7\n",
};
const HEAD =
  'import { test } from "vitest";\nimport "./a.js";\nimport "./helper.js";\n';
const testFile = (detects, extra = []) =>
  `${HEAD}check one ${detects.join(" ")}\n${extra.join("\n")}\n`.replace(
    "check one \n",
    "check one\n",
  );
const union = (lists) => [...new Set(lists.flat())].sort((a, b) => a - b);

test("the gate fails exactly when the new versions miss a fault that the old versions detected", (t) => {
  for (let round = 0; round < 25; round += 1) {
    const kind = ["changed", "removed", "added", "untouched"];
    const files = Array.from({ length: 1 + next(3) }, (_, index) => ({
      path: `src/t${index}.test.ts`,
      kind: index === 0 ? "changed" : kind[next(kind.length)],
      old: some(FAULTS),
      new: some(FAULTS),
    }));
    const before = { ...PRODUCT };
    const after = { "note.txt": String(round) };
    for (const file of files) {
      if (file.kind !== "added")
        before[file.path] = testFile(file.old, ["// old"]);
      if (file.kind === "changed")
        after[file.path] = testFile(file.new, ["new()"]);
      if (file.kind === "added") after[file.path] = testFile(file.new);
    }
    const repo = repository(t, { before, after });
    const removed = files.filter(({ kind }) => kind === "removed");
    if (removed.length) {
      repo.git("rm", "-q", ...removed.map(({ path }) => path));
      repo.git("commit", "-qm", "remove");
    }
    const detected = union(
      files
        .filter(({ kind }) => kind === "changed" || kind === "removed")
        .map((file) => file.old),
    );
    const still = union(
      files
        .filter(({ kind }) => kind === "changed" || kind === "added")
        .map((file) => file.new),
    );
    // Leaving a.ts out must not hide b.ts, which is reached only through it.
    const left = next(2) ? ["src/helper.ts", "src/a.ts"] : ["src/helper.ts"];
    const product = left.includes("src/a.ts") ? [4, 5, 6] : FAULTS;
    const lost = detected.filter(
      (id) => !still.includes(id) && product.includes(id),
    );
    const done = run(repo, { EXCLUDE: left.join("\n") });
    const what = JSON.stringify([files, left]);
    assert.deepEqual(done.missed, lost, what + done.stderr + done.stdout);
    assert.equal(done.status, lost.length ? 1 : 0, what);
    assert.equal(
      repo.git("status", "--porcelain", "--untracked-files=no"),
      "",
      what,
    );
  }
});

test("old and new versions of every property test are given the same inputs", (t) => {
  const seeds = new Set();
  for (let round = 0; round < 8; round += 1) {
    const names = Array.from(
      { length: 1 + next(3) },
      (_, i) => `src/p${i}.test.ts`,
    );
    // fast-check is used by the test file itself or only through a helper.
    const uses = names.map(() =>
      next(2) ? 'import fc from "fast-check";' : 'import "./prop.js";',
    );
    const files = (marker) =>
      Object.fromEntries(
        names.map((name, i) => [
          name,
          `${uses[i]}\n${testFile(FAULTS, [marker])}`,
        ]),
      );
    const repo = repository(t, {
      before: {
        ...PRODUCT,
        "src/prop.ts": 'import fc from "fast-check";\n',
        "note.txt": `${next(1_000_000)}`,
        ...files("// old"),
      },
      after: files("new()"),
    });
    const done = run(repo);
    assert.equal(done.status, 0, done.stderr + done.stdout);
    const given = readFileSync(join(repo.cwd, "seeds.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" "));
    // Each file in the plain run of the old tests and in both mutation runs, all with one seed.
    assert.equal(given.length, 3 * names.length, `${given}`);
    assert.equal(new Set(given.map(([, seed]) => seed)).size, 1, `${given}`);
    assert.match(given[0][1], /^\d+$/u);
    seeds.add(given[0][1]);
    assert.equal(repo.git("status", "--porcelain", "--untracked-files=no"), "");
  }
  // The seed follows the change's base commit; no one seed is relied on.
  assert.ok(seeds.size > 1, `${[...seeds]}`);
});

test("the gate fails exactly when an old test fails on the new code, and names each one", (t) => {
  for (let round = 0; round < 20; round += 1) {
    const kept = some(FAULTS);
    const broken = Array.from(
      { length: next(4) },
      (_, index) => `t${next(1_000_000)}-${index}`,
    );
    // A test that reaches no product code must still pass on the new code.
    const reaches = next(2) === 1;
    const old = (extra) =>
      reaches
        ? testFile(kept, extra)
        : ['import { test } from "vitest";', ...extra, ""].join("\n");
    const repo = repository(t, {
      before: {
        ...PRODUCT,
        "src/x.test.ts": old(
          broken.flatMap((name) => [
            `check ${name} ${some(FAULTS).join(" ")}`.trim(),
            `broken ${name}`,
          ]),
        ),
      },
      after: {
        "src/x.test.ts": reaches ? testFile(kept, ["new()"]) : old(["new()"]),
      },
    });
    const done = run(repo);
    const what = JSON.stringify([kept, broken, reaches]) + done.stderr;
    assert.equal(done.status, broken.length ? 1 : 0, what + done.stdout);
    // What only the failing tests detected is not compared, so it is not listed as missed.
    assert.deepEqual(done.missed, [], what + done.stdout);
    for (const name of broken)
      assert.match(
        done.stdout,
        new RegExp(`- \`src/x\\.test\\.ts\` \`${name}\``, "u"),
        what,
      );
    assert.equal(
      repo.git("status", "--porcelain", "--untracked-files=no"),
      "",
      what,
    );
  }
});

test("an old test file that cannot run fails the gate and leaves the checkout as it was", (t) => {
  const repo = repository(t, {
    before: { ...PRODUCT, "src/x.test.ts": testFile(FAULTS, ["unloadable"]) },
    after: { "src/x.test.ts": testFile(FAULTS) },
  });
  const done = run(repo);
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /cannot run on the new code/u);
  assert.equal(repo.git("status", "--porcelain", "--untracked-files=no"), "");
});

test("a change that narrows the Stryker config does not narrow what its own gate plants", (t) => {
  for (let round = 0; round < 8; round += 1) {
    const kept = some(FAULTS);
    const dropped = FAULTS.filter((id) => !kept.includes(id));
    const repo = repository(t, {
      before: { ...PRODUCT, "src/x.test.ts": testFile(FAULTS) },
      after: {
        "src/x.test.ts": testFile(kept),
        "stryker.config.mjs": `export default { testRunner: "vitest", skipFaults: ${JSON.stringify(dropped)} };`,
      },
    });
    const done = run(repo);
    assert.deepEqual(done.missed, dropped, done.stderr + done.stdout);
    assert.equal(done.status, dropped.length ? 1 : 0, done.stderr);
    // The stand-in Stryker writes runs.log. The gate itself leaves nothing behind.
    assert.equal(repo.git("status", "--porcelain"), "?? runs.log");
  }
});

test("nothing is run when no existing test changed in what it does", (t) => {
  const old = testFile(FAULTS);
  const inert = [
    () => `// why ${next(1000)}`,
    () => "",
    () => `import "./m${next(1000)}.js";`,
  ];
  for (let round = 0; round < 12; round += 1) {
    const edits = Array.from({ length: 1 + next(4) }, () =>
      inert[next(inert.length)](),
    );
    const after = {
      "src/x.test.ts": `${old}${edits.join("\n")}\n`,
      ...(next(2) && { [`src/n${next(9)}.test.ts`]: testFile(some(FAULTS)) }),
      ...(next(2) && { "src/a.ts": `fault ${next(9)}\n` }),
    };
    const done = run(
      repository(t, { before: { ...PRODUCT, "src/x.test.ts": old }, after }),
    );
    assert.deepEqual(
      [done.status, done.runs],
      [0, 0],
      JSON.stringify(after) + done.stderr,
    );
  }
});

test("the gate refuses bad settings", (t) => {
  const repo = repository(t, {
    before: { ...PRODUCT, "src/x.test.ts": testFile(FAULTS) },
    after: { "src/x.test.ts": testFile([]) },
  });
  for (let round = 0; round < 5; round += 1) {
    const name = `missing${next(100_000)}`;
    for (const env of [
      { TESTS: "" },
      { BASE: "" },
      { BASE: name },
      { CONFIG: `${name}.mjs` },
    ])
      assert.notEqual(run(repo, env).status, 0, JSON.stringify(env));
  }
});

test("asked for some mutants by their report keys, the sampler keeps exactly those", () => {
  const at = (line) => ({
    start: { line, column: 2 },
    end: { line, column: 9 },
  });
  for (let round = 0; round < 200; round += 1) {
    const plans = Array.from({ length: next(12) }, (_, index) => ({
      plan: "Run",
      mutant: {
        fileName: `src/${next(3)}.ts`,
        mutatorName: "M",
        replacement: "x",
        location: at(index),
      },
    }));
    const wanted = some(plans);
    // Stryker counts from 0 in its plan and from 1 in its report.
    const only = wanted.map(({ mutant }) =>
      keyOf(mutant.fileName, {
        ...mutant,
        location: {
          start: { line: mutant.location.start.line + 1, column: 3 },
          end: { line: mutant.location.end.line + 1, column: 10 },
        },
      }),
    );
    const { chosen, total } = choose(plans, { share: 1, only });
    assert.deepEqual(new Set(chosen), new Set(wanted));
    assert.equal(total, wanted.length);
  }
});
