# Shared organization workflows

## Codecov

Call `.github/workflows/codecov.yml` after your test job generates and uploads a
coverage report. The reusable workflow downloads the artifact from the same run
and uploads the report to Codecov for the **calling repository**. It does not
install dependencies or run tests, so callers can use their own language, test
runner, and toolchain.

Add a `CODECOV_TOKEN` Actions secret in each calling repository, or an organization
secret available to the intended repositories. Configure the matching repository
in Codecov. Do not put tokens in workflow files.

For a project that already generates `coverage/lcov.info`, add these parts to its
workflow. Keep its existing test and installation steps:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      # Existing checkout, installation, and coverage-producing test steps go here.
      - name: Upload coverage artifact
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4
        with:
          name: coverage
          path: coverage/lcov.info
          if-no-files-found: error
          retention-days: 1

  codecov:
    needs: test
    if: ${{ github.event_name == 'push' || github.event.pull_request.head.repo.full_name == github.repository }}
    uses: Advanced-Digital-Marketing-LTDA/workflows/.github/workflows/codecov.yml@<published-commit-sha>
    permissions:
      contents: read
    with:
      artifact-name: coverage
    secrets:
      CODECOV_TOKEN: ${{ secrets.CODECOV_TOKEN }}
```

Replace `<published-commit-sha>` with a full commit SHA containing this workflow.
The workflow must be published before another repository can call it. Each caller
must opt in; this does not automatically change organization repositories. If the
workflow repository is private, its Actions access settings must permit callers.

The artifact downloads into `coverage/`. Uploading `coverage/lcov.info` stores the
file as `lcov.info`, so its downloaded path is `coverage/lcov.info`. For another
report format, pass `coverage-file` with its downloaded path, for example
`coverage/cobertura.xml`. The artifact name defaults to `coverage`.

Fork pull requests skip the secret-backed upload job and can still run tests.
Report download and Codecov upload errors fail the job. Successful local coverage
generation does not verify GitHub execution or Codecov receipt.

Run the local workflow contract tests with `node --test tests/*.test.mjs`.

## Rewardguard

`.github/workflows/rewardguard.yml` provides the shared
[reward-hacking-checker](https://github.com/Advanced-Digital-Marketing-LTDA/reward-hacking-checker)
action for pull requests and pushes. It checks for test gaming and adds content review to the same
check path. Optional repository test suites run in a separate job with no secrets.

Content review first detects content-bearing changes, then asks Jev whether they are a content task.
At a task probability of **0.60 or higher**, Jev judges applicable defects independently: below 0.60 is
ignored, 0.60 to below 0.80 warns, and 0.80 or higher fails. Claude Haiku explains each finding using
only its focused skill and necessary trusted context. Missing evidence is reported as `not_evaluated`,
not as a content defect or a claimed pass. These thresholds are fixed; `[thresholds]` configuration is
unsupported.

Callers select `pull_request` and `push` triggers, pass `TYPESAFE_API_KEY` and
`CLAUDE_CODE_OAUTH_TOKEN` explicitly, and follow
`Advanced-Digital-Marketing-LTDA/workflows/.github/workflows/rewardguard.yml@v0`.
The shared workflow pins both RewardGuard jobs to a full published-release SHA. Dependabot opens
one grouped upgrade PR; review, merge and successful main RewardGuard CI advance `v0` automatically.
Existing SHA-pinned callers require a one-time migration. See
[`docs/rewardguard.md`](docs/rewardguard.md) for setup, promotion gates and rollback.

## Independent checks

`.github/workflows/independent-checks.yml` runs the testing standard on a pull request and gives one verdict: PASS, FAIL or
INCOMPLETE. What must run is in `policies/`, where the tested repository cannot change it, and the validator is in `verify/`.
See [`docs/independent-checks.md`](docs/independent-checks.md) for setup and limits.

## Verify tests

The [`verify-tests`](verify-tests/action.yml) action fails a pull request when a new or changed unit test runs the code
it imports but detects no fault planted in it. It uses the repository's own StrykerJS and needs no secrets. See
[`docs/verify-tests.md`](docs/verify-tests.md) for setup and limits.

## Test rewrite gate

The [`test-rewrite-gate`](test-rewrite-gate/action.yml) action fails a pull request when the changed versions of its
tests miss a planted fault that the old versions detected. See
[`docs/test-rewrite-gate.md`](docs/test-rewrite-gate.md) for setup and limits.

## Mutation tests

The [`mutation-tests`](mutation-tests/action.yml) action runs StrykerJS or Pitest on a random sample: about 5 minutes of the
TypeScript or JavaScript lines a pull request changes, all changed Kotlin lines, or half of all the code every night. See
[`docs/mutation-tests.md`](docs/mutation-tests.md) for setup and limits.

## Coveralls

The existing `.github/workflows/coveralls.yml` remains available separately.

## License

Workflows is source-available under the [PolyForm Shield License 1.0.0](LICENSE).
Commercial use is permitted when it complies with that license. For uses not
permitted by PolyForm Shield, see [commercial licensing](COMMERCIAL.md).
