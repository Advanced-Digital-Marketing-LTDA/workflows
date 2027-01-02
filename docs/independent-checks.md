# Independent checks

This reusable workflow runs the testing standard on a pull request and gives one verdict:

| Verdict | Meaning | Lets the change through |
|---|---|---|
| PASS | Everything planned ran once and passed | Yes |
| FAIL | The evidence is whole, and something is wrong with the change | No |
| INCOMPLETE | A test, a job or a report is missing, repeated, skipped, retried or damaged | No |

Nothing can be excluded from the checks, and a retried test never counts as passed.

## How it works

| Job | Runs code of the change | What it does |
|---|---|---|
| `context` | No | Reads the policy, and finds the base, head and merge commits |
| `list` | Yes | Lists the tests of the base branch and of the change, on separate machines |
| `plan` | No | Writes what must run, before any result exists |
| `run` | Yes | Runs each planned job on its own machine |
| `verdict` | No | Checks that the evidence is about this run and these commits, and judges it |

- The jobs that run the change get no secret and no write access. The code runs as a user without `sudo`, who
  cannot reach the token or change the checks.
- Every test on the base branch must run, and so must every new one. Removing, renaming or skipping one gives INCOMPLETE.
- A known break is a small patch in the policy that plants a fault. The tests named with it must fail while the fault is
  there, and pass again without it.
- Critical and high vulnerabilities and every secret found give FAIL. Ignore files and ignore comments of the scanners have
  no effect or stop the scan.
- Running only the failed jobs again gives INCOMPLETE. Run all jobs again.

## Set up a repository

1. In this repository, add `policies/<repository name>/policy.json`. Without one, the check fails.
2. Allow the event `pull_request_target` in the repository's Actions policy. GitHub blocks it in public repositories.
3. Add `.github/workflows/testing-standard.yml` to the default branch:

   ```yaml
   name: Testing standard
   on: pull_request_target
   permissions:
     contents: read
     pull-requests: read
   jobs:
     checks:
       uses: Advanced-Digital-Marketing-LTDA/workflows/.github/workflows/independent-checks.yml@<published-commit-sha>
   ```

4. Make `checks / verdict` a required status.

GitHub runs this event from the default branch, so a pull request cannot change its own check. Pin the full SHA of a commit
on `main`. Policies are read from `main` of this repository, so a merged policy applies to the next run everywhere.

## The policy

| Key | Meaning |
|---|---|
| `service`, `policy_version`, `owner` | The repository's name, the version shown in the verdict, and who decides about it |
| `folder`, `node` | The folder of the code, and its Node.js version |
| `list` | `commands` that write the lists of tests, and the `reports` to read |
| `required.pr` | The checks that must pass on a pull request |
| `checks` | For each check, what proves it: `jobs`, `tests`, `findings`, `inventory` or `faults` |
| `jobs.pr` | For each job, its `shards`, `artifact`, `commands`, `reports` and `breaks` |
| `faults` | The known breaks: `id`, the `tests` that must catch it, and its `patch`, with paths from `folder` |

When a change touches the lines around a known break, its patch may no longer apply, and the verdict is INCOMPLETE. Update
the policy first.

## Limits

- Pull requests with conflicts are not checked until the conflicts are resolved.
- Pull requests from forks are refused. Push the branch to the repository instead.
- The tests report their own results, so a change that rewrites the test tools could report a false pass. Known breaks catch
  tests that always pass. Review changes to test configuration.
- Mutation tests on new code are not part of the plan yet. A policy that requires them is refused.
- The workflow covers pull requests, not releases or nightly runs.
