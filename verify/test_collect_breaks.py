"""Properties of known breaks: each one reaches the plan, and an old report never decides what caught it."""
import json
import pathlib
import subprocess
import tempfile

import collect
import plan as planner
from hypothesis import given, settings
from hypothesis import strategies as st
from test_collect import planned
from test_gate import names, policies, records, some_names


@given(made=policies(), ids=some_names, tests=some_names, patch=names)
def test_the_plan_holds_every_known_break_of_the_policy(made, ids, tests, patch):
    policy, context, listed = made
    faults = [{"id": name, "tests": tests, "patch": patch + name} for name in ids]
    assert planner.build({**policy, "faults": faults}, context, listed, 0)["faults"] == faults


@settings(max_examples=25)
@given(record=records(), ids=some_names, old=st.sampled_from(["passed", "failed"]))
def test_an_old_report_never_answers_for_a_known_break(record, ids, old):
    """The command writes no report, so the tests gave no answer, whatever a report from before says."""
    with tempfile.TemporaryDirectory() as name:
        root = pathlib.Path(name).resolve()
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
        (root / "code").write_text("good\n")
        report = json.dumps({"testResults": [{"name": str(root / "code"), "startTime": 1, "endTime": 2, "status": "passed",
                                              "assertionResults": [{"ancestorTitles": [], "title": "test", "status": old,
                                                                    "failureMessages": []}]}]})
        (root / "report").write_text(report)
        patch = "--- a/code\n+++ b/code\n@@ -1 +1 @@\n-good\n+bad\n"
        plan = planned(record, "job", {"breaks": {"run": "true", "kind": "vitest", "path": "report"}})
        plan["faults"] = [{"id": fault, "tests": ["code > test"], "patch": patch} for fault in ids]
        faults = collect.run(plan, "job", 1, root, None)["faults"]
        assert faults == [{"id": fault, "broken": [], "restored": []} for fault in ids]
