// A temporary git repository for running the actions' scripts on a real change.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A real repository: `before` is the base commit, `after` the change, and `later` is committed on the base branch afterwards. */
export function temporaryRepository(
  t,
  { before, after, later, rename, project = "." },
  modules,
) {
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
  const save = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
  };
  const commit = (files) => {
    save(files);
    git("add", ".");
    git("commit", "-qm", "x");
  };
  git("init", "-q", "-b", "main");
  commit({
    ".gitignore": "node_modules\n",
    "src/x.ts": "x",
    "stryker.config.mjs": 'export default { testRunner: "vitest" };',
    ...before,
  });
  git("checkout", "-qb", "change");
  if (rename) git("mv", ...rename);
  commit(after);
  if (later) {
    git("checkout", "-q", "main");
    commit(later);
    git("checkout", "-q", "change");
  }
  save(modules);
  return { root, cwd, project, save, git, base: git("rev-parse", "main") };
}
