# Verify tests

A test that checks nothing cannot detect a fault in the code it runs. This action uses that to find useless tests
without anyone reading them. It runs the repository's own StrykerJS, narrowed to the new and changed test files and the
project files they import. It holds no secrets, installs nothing and calls no model.

One detected fault proves a test, so it works in two rounds. The first plants faults in a sample of each imported file.
Only tests still unproven get a second round, against everything their test file imports. In a file that imports from
`vitest`, that round runs only the unproven tests and any that share their names: for its duration, a hook that skips the
others is appended to the test file in the checkout. In other files, every test runs again.

Each round plants a random sample of the faults, sized before it starts from how long the tests take, so that both rounds
together take about 5 minutes and always finish.

## What it checks

| Result | When | Effect |
|---|---|---|
| Detects nothing | A new or changed test ran at least one killed or surviving mutant, and killed none | Fails |
| Verified | It killed at least one mutant | Passes |
| Not checked | It ran no mutated code, or ran only mutants that timed out | Listed |
| Unproven | The second round planted only a part of the faults, and the test ran fewer than 50 of them and detected none | Listed, with a warning |

`require-proof` turns the last two results into failures for the test files it lists. Their unproven tests also skip the
sample: the second round plants every fault, so it takes as long as it needs. List with a `!` the test files that cannot
be proven, such as ones that reach their code only through a component:

```yaml
    require-proof: |
      src/**/*.test.ts
      !src/lib/db/**
```

- fast-check properties are judged like any other test. A property whose generator never produces useful input detects
  nothing, so it fails.
- All cases of one parameterized test share a line and are judged together.
- Deleting an assertion counts as changing its test. An edit between two tests counts for the test above it, because
  Stryker reports only the line where each test starts. An edit above the first test, such as to a shared helper, counts
  for every test in the file. Edits to one-line imports, comments and blank lines count for none.
- It gives no mutation score. Keep any existing Stryker step and threshold; this check does not replace them.

## Set up a repository

The repository needs StrykerJS with a test runner plugin that reports each test, such as Vitest's. Vitest 5 needs
`@stryker-mutator/vitest-runner` 10.1.1 or later: older versions silently run no test inside a `describe` block, and the
action stops with an error at the first killed or surviving mutant that only such tests cover. In a pull request job that
has already installed the packages and started any services the unit tests need, check out with `fetch-depth: 0` and add:

```yaml
- name: Verify new and changed tests
  if: github.event_name == 'pull_request'
  uses: Advanced-Digital-Marketing-LTDA/workflows/verify-tests@<published-commit-sha>
  with:
    base: origin/${{ github.base_ref }}
    tests: src/**/*.test.ts
```

Once it has passed on real pull requests, make its job a required check.

Pin the full SHA of a commit on `main`. The `v0` branch is only the RewardGuard channel.

| Input | Default | Meaning |
|---|---|---|
| `base` | required | Commit SHA or remote branch to compare with |
| `tests` | required | Glob of the unit test files. Leave browser tests out |
| `config` | `stryker.config.mjs` | The repository's Stryker config, `.mjs`, `.js` or `.json` |
| `working-directory` | `.` | Folder with the `package.json` that installs Stryker |
| `minutes` | `5` | About how long to test |
| `require-proof` | none | Globs, one per line, of test files that fail when not checked or unproven |

The run keeps the repository's Stryker settings, including the runner, `ignoreStatic`, concurrency and the files excluded
from mutation. It overrides the tests, the files to mutate, `coverageAnalysis`, `disableBail`, `incremental`, reporters and
thresholds.

## Limits

- A kill shows that a test reacts to the code, not that the expected value is right. Someone still has to approve what
  the code should do.
- Stryker reports one failure message per mutant, so the action cannot tell which tests failed by crashing instead of
  by an assertion. Both count as kills.
- Imports are found by relative path, `$lib` and `#lib`. A test that reaches its code another way is not checked.
- Tests run in the same job that writes the report, so hostile test code could alter it. The action is for tests that
  check nothing, not for attacks on CI. Changes to workflows and Stryker configs still need an owner's review.
- Skipped tests and tests outside the `tests` glob, such as Playwright suites, are not checked.
