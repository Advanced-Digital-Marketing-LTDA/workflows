"""A known break is judged on first attempts only, so a retried pass never shows that the tests passed again."""
import json
import pathlib
import subprocess
import tempfile

import collect
import gate
from hypothesis import given, settings
from hypothesis import strategies as st
from test_collect import planned
from test_gate import records

# Writes a report in which the tests fail while the code is broken and pass without it. `retried` lists the tests that
# needed a second attempt to pass.
SUITE = r"""
import json, pathlib
root = pathlib.Path.cwd().resolve()
broken = (root / "code").read_text() == "bad\n"
size, retried = json.loads((root / "setup").read_text())
tests = [{"ancestorTitles": [], "title": str(at), "status": "failed" if broken else "passed",
          "failureMessages": ["failed"] if broken or at in retried else []} for at in range(size)]
(root / "report").write_text(json.dumps({"testResults": [
    {"name": str(root / "code"), "startTime": 1, "endTime": 2, "status": "passed", "assertionResults": tests}]}))
"""
PATCH = "--- a/code\n+++ b/code\n@@ -1 +1 @@\n-good\n+bad\n"


@settings(max_examples=40)
@given(record=records(), data=st.data(), size=st.integers(1, 4))
def test_a_break_counts_as_caught_only_when_its_test_passes_again_at_the_first_attempt(record, data, size):
    retried = data.draw(st.sets(st.integers(0, size - 1)))
    meant = data.draw(st.integers(0, size - 1))
    with tempfile.TemporaryDirectory() as name:
        root = pathlib.Path(name).resolve()
        (root / "code").write_text("good\n")
        (root / "setup").write_text(json.dumps([size, sorted(retried)]))
        (root / "suite.py").write_text(SUITE)
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
        test = f"code > {meant}"
        plan = planned(record, "job", {"breaks": {"run": "python3 suite.py", "kind": "vitest", "path": "report"}})
        plan |= {"faults": [{"id": "break", "tests": [test], "patch": PATCH}], "tests": [test],
                 "checks": {"fault": {"faults": True}}, "created": collect.now()}
        evidence = collect.run(plan, "job", 1, root, None)
        executed = {"jobs": [evidence["job"]], "tests": [], "findings": []}
        expected = "INCOMPLETE" if meant in retried else "PASS"
        assert gate.judge(plan, executed, evidence["faults"], record[3], collect.now())[0] == expected
