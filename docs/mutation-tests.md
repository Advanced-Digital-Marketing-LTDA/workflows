# Mutation tests

This action runs mutation tests for a limited time and scores what it got through. It uses the repository's own StrykerJS,
[cargo-mutants](https://mutants.rs) for Rust, or the build's own Pitest plugin for Kotlin. It installs nothing and calls no model. It has two modes.

| Mode | Runs on | Mutates | Below the goal |
|---|---|---|---|
| `changed` | Pull requests | Only mutants that lie fully on lines the pull request adds or changes | Fails |
| `nightly` | A schedule on `main` | The next part of all the code | Opens or updates one issue |

The goal is `thresholds.break` in the Stryker config. Without one, the score is only reported. For
Rust and Kotlin, it is the `goal` input.

## Pull requests

Mutants run in random order until all are tested or the time is up. Stryker reports code that no test covers at once and
the rest one by one, so for a stopped run the share detected so far stands for all covered mutants. If the time is up
before any mutant was tested, the step passes with a warning. If no mutated file changed, Stryker does not start.

In a pull request job that has already installed the packages and started any services the unit tests need, check out with
`fetch-depth: 0` and add:

```yaml
- uses: Advanced-Digital-Marketing-LTDA/workflows/mutation-tests@<published-commit-sha>
  with:
    base: origin/${{ github.base_ref }}
```

Stryker first runs the tests once without faults, which counts towards the limit. When the whole suite takes minutes, set
`tests` to the glob of the unit test files. Then only the tests that import a changed file run or, when none does, those
that import it through the fewest other files. Changed tests that reach the file always run. A fault that only a more
distant test detects counts as not detected, and changed code that no test reaches fails.

## Every night

Each night tests mutants that no earlier night in the same round has tested, so a round covers all the code without
repeats. The results so far are kept in the Actions cache.

- Changing a file puts its mutants back in the round. A change elsewhere, such as to a test, counts from the next round.
- Once a round is complete, nights are skipped until the code changes, and then a new round starts.
- GitHub removes a cache after 7 days without use. A round then starts over.
- The issue is titled "Mutation tests: weak spots" with the config or package, and lists up to 50 undetected mutants.

```yaml
on:
  schedule:
    - cron: "0 6 * * *"
permissions:
  contents: read
  issues: write
```

```yaml
- uses: Advanced-Digital-Marketing-LTDA/workflows/mutation-tests@<published-commit-sha>
  with:
    mode: nightly
    minutes: "60"
```

## Rust

Install cargo-mutants, and cargo-nextest if the repository uses it, before this step. It tests two mutants at a time.

```yaml
- uses: Advanced-Digital-Marketing-LTDA/workflows/mutation-tests@<published-commit-sha>
  with:
    tool: cargo-mutants
    package: simulation
    goal: "80"
    base: origin/${{ github.base_ref }}
```

On pull requests, cargo-mutants does not first run the tests without a mutant, so the job must `need` the one that does. A
mutant counts as on changed lines when the code it replaces touches one.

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

It runs the module's Pitest task on the classes in changed files, and only mutants on changed lines count. The classes and
the threshold in the build apply to runs by hand. Pitest reports only at the end, so a stopped run tests nothing. Compile
the module before this step. Every night tests all the code.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `mode` | `changed` | `changed` or `nightly` |
| `base` | none | For `changed`: commit SHA or remote branch to compare with |
| `tool` | `stryker` | `stryker`, `cargo-mutants` or `pitest` |
| `package` | none | The package for `cargo-mutants`, or the Gradle module for `pitest` |
| `goal` | none | For `cargo-mutants` and `pitest`: the lowest score that passes, in percent |
| `config` | `stryker.config.mjs` | For `stryker`: the repository's config, `.mjs`, `.js` or `.json`. It needs a `mutate` list |
| `tests` | none | For `changed`: glob of the unit test files, to run only the tests closest to the changed code |
| `working-directory` | `.` | Folder with the `package.json` that installs Stryker, the Cargo workspace or the Gradle build |
| `minutes` | `5` | Longest time to test |

A Stryker run keeps the repository's settings. It overrides the reporters, the thresholds and `incremental`, and for
pull requests the files to mutate. Pin the full SHA of a commit on `main`.
