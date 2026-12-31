# Test rewrite gate

A rewritten test can pass, look thorough and still check less than the test it replaced. This action compares them on the
same faults.

1. It takes the old version of every test file the pull request changed, moved or removed.
2. It runs those against the code **after** the change, with StrykerJS planting faults in every project file they reach.
3. It runs the changed and added test files against the faults the old versions detected.
4. It fails and lists each fault the new versions miss, and each old test that fails on the new code.

A pull request that only adds test files, or that changes only comments, blank lines or one-line imports, runs nothing.

## What counts

- Old and new versions of a fast-check property draw the same inputs: the gate gives both one seed, taken from the
  base commit. A fault is listed as missed because the rewrite checks less, not because of the draw.
- Each side is judged by the changed test files alone. A check moved to another file that the pull request also changes
  or adds is kept. A check that only an untouched test file still makes is listed as missed.
- An old test that fails on the new code fails the gate, because a change in behaviour needs approval. To approve it,
  merge past the failed check as a bypass actor of the branch's ruleset. The faults only that test detected are not
  compared. An old test file that cannot run at all fails the gate too.
- No sample is taken. A large rewrite takes long; give the job the time.
- A property test draws new inputs on each run. A fault that it detects only sometimes can be listed.

## Set up a repository

The repository needs StrykerJS and Vitest. In a pull request job that has installed the packages, check out with
`fetch-depth: 0` and add:

```yaml
- name: Compare rewritten tests with the old ones
  if: github.event_name == 'pull_request'
  uses: Advanced-Digital-Marketing-LTDA/workflows/test-rewrite-gate@<published-commit-sha>
  with:
    base: origin/${{ github.base_ref }}
    tests: src/**/*.test.ts
    exclude: src/**/test-helpers.ts
```

| Input | Default | Meaning |
|---|---|---|
| `base` | required | Commit SHA or remote branch to compare with |
| `tests` | required | Glob of the unit test files. Leave browser tests out |
| `config` | `stryker.config.mjs` | The repository's Stryker config, `.mjs`, `.js` or `.json`, read as the base commit has it |
| `working-directory` | `.` | Folder with the `package.json` that installs Stryker and Vitest |
| `exclude` | none | Globs, one per line, of files that hold no product code, such as test helpers |

The run keeps the repository's Stryker settings, including `ignoreStatic` and the files excluded from mutation.

Imports are found by relative path, `$lib` and `#lib`. Code a test reaches another way is not compared.
