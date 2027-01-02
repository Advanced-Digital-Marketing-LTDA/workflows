#!/usr/bin/env bash
# Runs one of these scripts on the code of a change, as a user who cannot reach the runner, its token or its tools.
# Usage: as-guest.sh <repository> <folder in it> <input file> <output file> <script> [arguments]
# The script gets the input file, its arguments and a file to write, and runs in a copy of the repository. BASE is the
# base commit.
set -euo pipefail

repository=$1 folder=$2 input=$3 output=$4 script=$5
shift 5
home=/home/guest

sudo useradd --create-home --shell /bin/bash guest
sudo cp --recursive "$(dirname "$0")" /opt/verify
sudo cp "$input" /opt/verify/input.json
sudo chmod --recursive a+rX,go-w /opt/verify
sudo cp --recursive "$repository" "$home/code"
sudo chown --recursive guest:guest "$home/code"

# Nothing but these variables reaches the code.
status=0
sudo --user=guest env --ignore-environment HOME="$home" PATH="$PATH" LANG=C.UTF-8 CI=true CHECKS=/opt/verify BASE="$BASE" \
  PYTHONDONTWRITEBYTECODE=1 bash -c 'cd "$1" && shift && exec python3 "$@"' run "$home/code/$folder" \
  "/opt/verify/$script" /opt/verify/input.json "$@" "$home/output.json" || status=$?
mkdir --parents "$(dirname "$output")"
# Read as the guest, so that a link in place of the file reaches nothing that the guest cannot read.
sudo --user=guest cat "$home/output.json" > "$output"
exit "$status"
