#!/usr/bin/env bash
# Scans the repository that holds the current folder for secrets, vulnerable packages and risky configuration.
# Usage: scan.sh <report folder>, with BASE set to the base commit. It writes trivy.json, secrets.json (every file) and
# new-secrets.json (every commit since BASE). Findings do not change the exit code: the validator judges them.
set -euo pipefail

output=$(realpath "$1")
source=$(git rev-parse --show-toplevel)
tools=$(mktemp -d)

fetch() {
  curl --fail --silent --show-error --location --retry 3 --output "$tools/archive" "$1"
  echo "$2  $tools/archive" | sha256sum --check --quiet
  tar --extract --gzip --file "$tools/archive" --directory "$tools" "$3"
}
fetch https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_Linux-64bit.tar.gz \
  c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6 trivy
fetch https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz \
  551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb gitleaks

# A change cannot hide a finding: its scanner settings and ignore files are not used, and ignore comments stop the scan.
if git -C "$source" grep --line-number --extended-regexp '(trivy|tfsec)[:]ignore'; then
  echo "Remove the ignore comments listed above: nothing can be excluded from the scan." >&2
  exit 1
fi
printf '[extend]\nuseDefault = true\n' > "$tools/gitleaks.toml"
touch "$tools/none"
rm -f "$source/.gitleaksignore"
cd "$tools"

./trivy filesystem --config "$tools/none" --ignorefile "$tools/none" --scanners vuln,misconfig --include-dev-deps \
  --skip-dirs '**/node_modules' --format json --output "$output/trivy.json" "$source"
secrets=(--config "$tools/gitleaks.toml" --gitleaks-ignore-path "$tools/none" --ignore-gitleaks-allow --redact --no-banner
  --exit-code 0 --report-format json)
./gitleaks dir "${secrets[@]}" --report-path "$output/secrets.json" "$source"
./gitleaks git "${secrets[@]}" --log-opts "$BASE..HEAD" --report-path "$output/new-secrets.json" "$source"
