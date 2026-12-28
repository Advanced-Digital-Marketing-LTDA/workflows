# Mutation tests

This action runs mutation tests on a random sample of the code and scores them. It uses the repository's own StrykerJS, or
the Pitest plugin of its Gradle build for Kotlin. It installs nothing and calls no model.

| Mode | Runs on | Tests | Below the goal |
|---|---|---|---|
| `changed` | Pull requests | A sample of the changed lines that takes about 5 minutes | Fails |
| `nightly` | A schedule on `main` | A random half of all the code, new each night | Opens or updates one issue |

The goal is `thresholds.break` in the Stryker config, or the `goal` input for Pitest. A Stryker config without one only
gets a report.

## Pull requests

Only mutants that lie fully on lines the pull request adds or changes count. Stryker first runs the tests once without a
mutant, which shows how long the tests for each mutant take. The action then picks mutants at random until they fill the
rest of the 5 minutes, so the run always finishes. It tests at least 10, or all if there are fewer. The
commit the pull request starts from seeds the sample, so a rerun or another push does not draw a new one.

In a pull request job that has already installed the packages and started any services the unit tests need, check out with
`fetch-depth: 0` and add:

```yaml
- uses: Advanced-Digital-Marketing-LTDA/workflows/mutation-tests@<published-commit-sha>
  with:
    base: origin/${{ github.base_ref }}
```

When the whole suite takes minutes, set `tests` to the glob of the unit test files. Then it tests random changed files
that need about 10 test files together, and more of them while less than half of the time is used. Only the tests that
import such a file run or, when none does, those that import it through the fewest other files. If there are more than
10, these come first: changed tests, the file's own test and tests in the nearest folders. A fault that only a more
distant test detects counts as not detected. When no test reaches any of the changed files, the step fails.

## Every night

```yaml
on:
  schedule:
    - cron: "0 6 * * *"
```

The job needs `issues: write` besides `contents: read`.

```yaml
- uses: Advanced-Digital-Marketing-LTDA/workflows/mutation-tests@<published-commit-sha>
  with:
    mode: nightly
```

The issue is titled "Mutation tests: weak spots" with the config or module, and lists up to 50 undetected mutants.

## Kotlin

```yaml
- uses: Advanced-Digital-Marketing-LTDA/workflows/mutation-tests@<published-commit-sha>
  with:
    tool: pitest
    package: ":core"
    goal: "80"
    working-directory: android
    base: origin/${{ github.base_ref }}
```

This tests the classes in the changed files, or in a random half of the files at night. For a pull request, only mutants
on changed lines count, and all of them are tested. The threshold in the build applies to runs by hand.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `mode` | `changed` | `changed` or `nightly` |
| `base` | none | For `changed`: commit SHA or remote branch to compare with |
| `tool` | `stryker` | `stryker` or `pitest` |
| `config` | `stryker.config.mjs` | For `stryker`: the repository's config, `.mjs`, `.js` or `.json`. It needs a `mutate` list of whole files |
| `tests` | none | For `changed` with `stryker`: glob of the unit test files, to run only the closest ones |
| `package` | none | For `pitest`: the Gradle module |
| `goal` | none | For `pitest`: the lowest score that passes, in percent |
| `working-directory` | `.` | Folder with the `package.json` that installs Stryker, or the Gradle build |
| `minutes` | `5` | For `changed` with `stryker`: about how long to test |

A Stryker run keeps the repository's settings, except the reporters, the thresholds, `incremental` and, for pull requests,
the files to mutate. Pin the full SHA of a commit on `main`.
