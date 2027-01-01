"""Properties of the collector over generated reports: no result is lost, and only a clean first pass counts as one."""
import copy
import datetime
import json
import pathlib
import subprocess
import tempfile

import collect
import gate
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st
from test_gate import DAY, records, shas, some_names

ROOT = pathlib.Path("/work/repo")
titles = st.lists(st.text("abc >[]1é", min_size=1, max_size=6), min_size=1, max_size=3)
paths = st.lists(st.text("abc.", min_size=1, max_size=5).filter(lambda part: part.strip(".")), min_size=1, max_size=3).map("/".join)
clean = {"vitest": "passed", "playwright": "passed"}
others = {"vitest": ["failed", "skipped", "pending", "todo", "disabled"],
          "playwright": ["failed", "skipped", "timedOut", "interrupted"]}


@st.composite
def suites(draw):
    """Files with their tests, each a list of titles: {path: [titles]}."""
    return draw(st.dictionaries(paths, st.lists(titles, min_size=1, max_size=4, unique_by=" > ".join), min_size=1, max_size=3))


def vitest_report(files, start):
    return {"testResults": [{
        "name": str(ROOT / path), "startTime": start, "endTime": start + 10.5, "status": "passed", "message": "",
        "assertionResults": [{"ancestorTitles": test[:-1], "title": test[-1], "status": "passed", "duration": 1.5,
                              "failureMessages": []} for test in tests]} for path, tests in files.items()]}


def playwright_report(files, start):
    moment = datetime.datetime.fromtimestamp(0, datetime.UTC) + datetime.timedelta(milliseconds=start)
    result = {"status": "passed", "retry": 0, "duration": 10, "startTime": moment.isoformat().replace("+00:00", "Z")}

    def nest(path, test):
        if len(test) == 1:
            return {"title": "", "specs": [{"title": test[0], "file": path, "tests": [
                {"projectName": name, "expectedStatus": "passed", "results": [dict(result)]} for name in ("desktop", "phone")]}]}
        return {"title": "", "specs": [], "suites": [{**nest(path, test[1:]), "title": test[0]}]}

    return {"config": {"rootDir": str(ROOT / "tests")}, "errors": [],
            "suites": [{**nest(path, test), "title": path} for path, tests in files.items() for test in tests]}


REPORTS = {"vitest": vitest_report, "playwright": playwright_report}


def results_of(kind, report):
    """Every result in the report that a test wrote."""
    if kind == "vitest":
        return [test for file in report["testResults"] for test in file["assertionResults"]]
    return [result for file in report["suites"] for spec, _ in collect.specs_of(file)
            for test in spec["tests"] for result in test["results"]]


def passes(row):
    return row["status"] == "pass" and row["attempt"] == 1


@pytest.mark.parametrize("kind", REPORTS)
@given(files=suites(), start=st.integers(DAY, 4_000 * DAY))
def test_every_passed_test_gives_one_row_inside_its_time(kind, files, start):
    report = REPORTS[kind](files, start)
    rows = collect.TESTS[kind](report, ROOT)
    assert len(rows) == len(results_of(kind, report)) == len({row["id"] for row in rows})
    assert all(passes(row) for row in rows)
    assert all(row["started"] == start and start + 10 <= row["finished"] <= start + 11 for row in rows)


@pytest.mark.parametrize("kind", REPORTS)
@given(files=suites(), data=st.data())
def test_only_the_changed_result_stops_passing(kind, files, data):
    report = REPORTS[kind](files, DAY)
    before = collect.TESTS[kind](copy.deepcopy(report), ROOT)
    results = results_of(kind, report)
    at = data.draw(st.integers(0, len(results) - 1))
    results[at]["status"] = data.draw(st.sampled_from(others[kind]))
    after = collect.TESTS[kind](report, ROOT)
    assert not passes(after[at]) and after[at]["status"] in gate.STATUSES and after[at]["id"] == before[at]["id"]
    assert [row for place, row in enumerate(after) if place != at] == [row for place, row in enumerate(before) if place != at]


@pytest.mark.parametrize("kind", REPORTS)
@given(files=suites(), data=st.data())
def test_a_retried_test_never_counts_as_a_clean_pass(kind, files, data):
    report = REPORTS[kind](files, DAY)
    result = data.draw(st.sampled_from(results_of(kind, report)))
    if kind == "vitest":
        result["failureMessages"] = data.draw(st.lists(st.text(max_size=5), min_size=1, max_size=3))
    else:
        result["retry"] = data.draw(st.integers(1, 9))
    assert sum(not passes(row) for row in collect.TESTS[kind](report, ROOT)) == 1


@given(files=suites(), data=st.data(), expected=st.sampled_from(["failed", "skipped", "timedOut"]))
def test_a_pass_that_was_not_expected_is_a_failure(files, data, expected):
    report = playwright_report(files, DAY)
    tests = [test for file in report["suites"] for spec, _ in collect.specs_of(file) for test in spec["tests"]]
    data.draw(st.sampled_from(tests))["expectedStatus"] = expected
    assert sum(row["status"] == "fail" for row in collect.playwright(report, ROOT)) == 1


@given(files=suites(), data=st.data(), loaded=st.booleans())
def test_a_file_that_failed_by_itself_always_leaves_a_row(files, data, loaded):
    report = vitest_report(files, DAY)
    file = data.draw(st.sampled_from(report["testResults"]))
    file["status"] = "failed"
    if not loaded:
        file["assertionResults"] = []
    rows = collect.vitest(report, ROOT)
    assert [row["status"] for row in rows if not passes(row)] == ["error"]


@pytest.mark.parametrize("read", [collect.playwright, collect.listed_by_playwright])
@given(files=suites(), message=st.text(max_size=9))
def test_a_playwright_error_is_never_read_as_results(read, files, message):
    report = playwright_report(files, DAY) | {"errors": [{"message": message}]}
    with pytest.raises(ValueError):
        read(report, ROOT)


@pytest.mark.parametrize("kind", REPORTS)
@given(files=suites())
def test_a_list_and_a_run_name_the_tests_alike(kind, files):
    ran = [row["id"] for row in collect.TESTS[kind](REPORTS[kind](files, DAY), ROOT)]
    if kind == "vitest":
        listed = collect.listed_by_vitest([{"file": str(ROOT / path), "name": " > ".join(test)}
                                           for path, tests in files.items() for test in tests], ROOT)
    else:
        listed = collect.listed_by_playwright(playwright_report(files, DAY), ROOT)
    assert listed == ran


severities = st.sampled_from(sorted(collect.SEVERITIES))
blocking = {"HIGH", "CRITICAL"}


@st.composite
def scans(draw):
    """A Trivy report, and its items by the name a finding gets."""
    results, items = [], {}
    for target in draw(st.lists(paths, min_size=1, max_size=3, unique=True)):
        result = {"Target": target}
        for name in draw(st.lists(shas, max_size=3, unique=True)):
            item = {"Severity": draw(severities), "Title": "title"}
            if draw(st.booleans()):
                item |= {"VulnerabilityID": name, "PkgName": target}
                result.setdefault("Vulnerabilities", []).append(item)
            else:
                item |= {"ID": name, "Status": "FAIL"}
                result.setdefault("Misconfigurations", []).append(item)
            items[f"{name} {target}"] = item
        results.append(result)
    return {"Results": results}, items


@given(made=scans(), data=st.data())
def test_exactly_the_critical_and_high_findings_block(made, data):
    report, items = made
    assert {row["id"] for row in collect.trivy(report, ROOT)} == {name for name, item in items.items() if item["Severity"] in blocking}
    for item in items.values():
        item["Severity"] = data.draw(st.sampled_from(sorted(blocking)))
    assert {row["id"] for row in collect.trivy(report, ROOT)} == set(items)


@given(empty=st.sampled_from([{}, {"Results": None}, {"Results": []}]))
def test_a_scan_of_nothing_is_not_a_clean_scan(empty):
    with pytest.raises(ValueError):
        collect.trivy(empty, ROOT)


@given(found=st.dictionaries(shas, some_names, max_size=4), secret=shas)
def test_every_secret_is_found_and_none_is_shown(found, secret):
    report = [{"Fingerprint": name, "RuleID": rules[0], "Secret": secret + "!", "Match": secret + "!"} for name, rules in found.items()]
    rows = collect.gitleaks(report, ROOT)
    assert [row["id"] for row in rows] == list(found)
    assert secret + "!" not in json.dumps(rows)


def planned(record, name, job):
    """The plan of a generated record with this one job."""
    return record[0] | {"jobs": {name: {"shards": 1, "artifact": False, "commands": [], **job}}}


codes = st.lists(st.integers(0, 255), min_size=1, max_size=3)


@settings(max_examples=25)
@given(record=records(), codes=codes, shard=st.integers(1, 9), artifact=shas)
def test_a_job_records_what_every_command_did(record, codes, shard, artifact):
    with tempfile.TemporaryDirectory() as name:
        root = pathlib.Path(name)
        commands = [{"name": str(at), "run": f'echo "$SHARD/$SHARDS" >> ran; exit {code}'} for at, code in enumerate(codes)]
        plan = planned(record, "job", {"commands": commands, "shards": 9, "artifact": True})
        before = collect.now()
        job = collect.run(plan, "job", shard, root, artifact)["job"]
        assert [command["code"] for command in job["commands"]] == codes
        assert (root / "ran").read_text().split() == [f"{shard}/9"] * len(codes)
        assert before <= job["started"] <= job["finished"] <= collect.now()
        assert job["artifact"] == artifact and {key: job[key] for key in gate.IDENTITY} == {key: plan[key] for key in gate.IDENTITY}


@pytest.mark.parametrize("kind", ["vitest", "playwright", "trivy", "gitleaks", "mutation"])
@settings(max_examples=25)
@given(record=records(), old=st.sampled_from(["", "[]", "{}", '{"testResults": []}']), cut=st.sampled_from([None, "", "{", '{"a": 1, "a": 2}']))
def test_a_report_that_this_run_did_not_write_is_never_used(kind, record, old, cut):
    """An old report, a missing one or a damaged one leaves a command without an exit code, and that never passes."""
    with tempfile.TemporaryDirectory() as name:
        root = pathlib.Path(name)
        (root / "report").write_text(old)
        commands = [] if cut is None else [{"name": "write", "run": f"printf '%s' '{cut}' > report"}]
        plan = planned(record, "job", {"commands": commands, "reports": [{"kind": kind, "path": "report", "check": "scan"}]})
        made = collect.run(plan, "job", 1, root, None)
        assert made["job"]["commands"][-1]["code"] is None
        assert made["tests"] == made["findings"] == [] and "mutation" not in made
        executed = {"jobs": [made["job"]], "tests": [], "findings": []}
        plan |= {"checks": {"scan": {"findings": True}}, "created": made["job"]["started"]}
        assert gate.judge(plan, executed, [], record[3], collect.now())[0] == "INCOMPLETE"


@settings(max_examples=25)
@given(record=records(), files=suites(), made=scans())
def test_a_job_keeps_every_row_of_its_reports(record, files, made):
    with tempfile.TemporaryDirectory() as name:
        root = pathlib.Path(name).resolve()
        whole = {"vitest": vitest_report(files, DAY), "trivy": made[0], "mutation": record[3]}
        for file in whole["vitest"]["testResults"]:
            file["name"] = str(root / pathlib.Path(file["name"]).relative_to(ROOT))
        for kind, report in whole.items():
            (root / f"{kind}.source").write_text(json.dumps(report))
        commands = [{"name": kind, "run": f"cp {kind}.source {kind}.json"} for kind in whole]
        reports = [{"kind": kind, "path": f"{kind}.json", "check": "scan"} for kind in whole]
        evidence = collect.run(planned(record, "job", {"commands": commands, "reports": reports}), "job", 1, root, None)
        assert {command["code"] for command in evidence["job"]["commands"]} == {0}
        assert evidence["tests"] == collect.vitest(whole["vitest"], root)
        assert evidence["findings"] == [{**row, "check": "scan"} for row in collect.trivy(made[0], root)]
        assert evidence["mutation"] == record[3]


# A suite in miniature: each line of `code` is one test, which passes when its line says good.
SUITE = r"""
import json, pathlib
root = pathlib.Path.cwd().resolve()
lines = (root / "code").read_text().split()
if "broken" not in lines:
    tests = [{"ancestorTitles": [], "title": str(at), "status": "passed" if line == "good" else "failed", "failureMessages": []}
             for at, line in enumerate(lines)]
    (root / "report").write_text(json.dumps({"testResults": [
        {"name": str(root / "code"), "startTime": 1, "endTime": 2, "status": "passed", "assertionResults": tests}]}))
"""


@settings(max_examples=25)
@given(record=records(), data=st.data(), size=st.integers(1, 4))
def test_a_known_break_is_caught_only_when_its_own_test_fails(record, data, size):
    """The break lands on one line. A test of another line misses it, and a suite that cannot run catches nothing."""
    with tempfile.TemporaryDirectory() as name:
        root = pathlib.Path(name).resolve()
        good = ["good"] * size
        (root / "code").write_text("\n".join(good) + "\n")
        (root / "suite.py").write_text(SUITE)
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
        hit, meant = data.draw(st.integers(0, size - 1)), data.draw(st.integers(0, size - 1))
        word = data.draw(st.sampled_from(["bad", "broken"]))
        after = [word if at == hit else line for at, line in enumerate(good)]
        patch = "\n".join(["--- a/code", "+++ b/code", f"@@ -1,{size} +1,{size} @@", *(f"-{line}" for line in good),
                           *(f"+{line}" for line in after)]) + "\n"
        test = f"code > {meant}"
        plan = planned(record, "job", {"breaks": {"run": "python3 suite.py", "kind": "vitest", "path": "report"}})
        plan |= {"faults": [{"id": "break", "tests": [test], "patch": patch}], "tests": [test],
                 "checks": {"fault": {"faults": True}}}
        plan["created"] = collect.now()
        evidence = collect.run(plan, "job", 1, root, None)
        assert (root / "code").read_text().split() == good
        executed = {"jobs": [evidence["job"]], "tests": [], "findings": []}
        expected = "INCOMPLETE" if word == "broken" else "PASS" if hit == meant else "FAIL"
        assert gate.judge(plan, executed, evidence["faults"], record[3], collect.now())[0] == expected
