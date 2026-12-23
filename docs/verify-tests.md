# Verify tests

A test that checks nothing cannot detect a mutant. This action uses that to find useless tests without anyone reading
them. It works on the JSON report of the repository's own StrykerJS run, so each repository keeps its own services,
Node version and Stryker setup. It holds no secrets, installs nothing and calls no model.

## What it checks

| Result | When | Effect |
|---|---|---|
| Detects nothing | A test added or changed since `base` runs at least one killed or surviving mutant, and kills none | Fails |
| Strict score too low | Killed ÷ (killed + survived + timed out + not covered) is below `min-score` | Fails |
| Not checked | A new or changed test ran no mutated code, or ran only mutants that timed out | Listed |
| Not evaluated | No mutant could be scored | Listed |

- fast-check properties are judged like any other test. A property whose generator never produces useful input detects
  nothing, so it fails.
- All cases of one parameterized test share a line and are judged together.
- Deleting an assertion counts as changing its test. An edit between two tests counts for the test above it, because the
  report gives only the line where each test starts. An edit above the first test, such as to a shared helper, counts for
  every test in the file. Edits to imports, comments and blank lines count for none.
- Ignored mutants and mutants that do not compile are left out of the score. Their numbers are in the summary.

## Set up a repository

1. In the Stryker config that CI uses, set `disableBail: true` and `coverageAnalysis: "perTest"` (Stryker's default), and
   add `"json"` to `reporters`. The action refuses a report made without the first two.
2. Check out with `fetch-depth: 0`, and add this step after the Stryker step, in the same job:

```yaml
- name: Verify new and changed tests
  uses: Advanced-Digital-Marketing-LTDA/workflows/verify-tests@<published-commit-sha>
  with:
    base: ${{ github.event_name == 'pull_request' && format('origin/{0}', github.base_ref) || github.event.before }}
    min-score: 80
```

3. If CI mutates only changed files, also mutate the files that changed tests import. Otherwise a pull request that adds
   only a useless test mutates nothing, and the test is listed as not checked.
4. Set `min-score` from the repository's measured strict score, then raise it as the score improves.
5. Once it has passed on real pull requests, make the job that contains the step a required check.

Pin the full SHA of a commit on `main`. The `v0` branch is only the RewardGuard channel.

| Input | Default | Meaning |
|---|---|---|
| `base` | required | Commit SHA or remote branch to compare with; use the same one as the Stryker step |
| `min-score` | required | Lowest strict score, 0 to 100 |
| `score` | `all` | `changed` scores only the mutants in files changed since `base` |
| `report` | `reports/mutation/mutation.json` | Report path inside `working-directory` |
| `working-directory` | `.` | Folder Stryker ran in |
| `if-no-report` | `fail` | Use `nothing-mutated` only when an earlier step in the job skips Stryker because no source file changed |

## Limits

- A kill shows that a test reacts to the code, not that the expected value is right. Someone still has to approve what
  the code should do.
- Stryker reports one failure message per mutant, so the action cannot tell which tests failed by crashing instead of
  by an assertion. Both count as kills.
- Tests run in the same job that writes the report, so hostile test code could alter it. The action is for tests that
  check nothing, not for attacks on CI. Changes to workflows and Stryker configs still need an owner's review.
- Tests that Stryker does not run, such as Playwright suites and skipped tests, are not checked.
