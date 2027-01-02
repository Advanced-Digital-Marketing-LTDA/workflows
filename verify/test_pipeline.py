"""Properties of the whole pipeline, run as its commands on small repositories: only an undamaged run gets a PASS."""
import contextlib
import json
import os
import pathlib
import subprocess
import sys
import tempfile

import collect
import context
import gate
import listing
import plan as planner
import pytest
from hypothesis import assume, given, settings
from hypothesis import strategies as st
from test_gate import names, policies, shas

HERE = pathlib.Path(__file__).parent
POLICIES = sorted((HERE.parent / "policies").glob("*/policy.json"))

# A suite in miniature. Each line of `code` is a test with its result: good, bad or skip.
SUITE = r"""
import json, pathlib, sys, time
root = pathlib.Path.cwd().resolve()
rows = [line.split() for line in (root / "code").read_text().splitlines()]
file = str(root / "code")
if sys.argv[1] == "list":
    found = [{"name": name, "file": file} for name, _ in rows]
else:
    now = int(time.time() * 1000)
    status = {"good": "passed", "bad": "failed", "skip": "skipped"}
    found = {"testResults": [{"name": file, "startTime": now, "endTime": now, "status": "passed", "assertionResults": [
        {"ancestorTitles": [], "title": name, "status": status[result], "failureMessages": []} for name, result in rows]}]}
(root / "report").write_text(json.dumps(found))
"""
tests = st.lists(st.text("abc", min_size=1, max_size=4), min_size=2, max_size=4, unique=True)
report = {"kind": "vitest", "path": "report"}


def text_of(code):
    return "".join(f"{name} {result}\n" for name, result in code.items())


def patch_of(code, name):
    """The break that makes one test fail, as git diff writes it."""
    lines = text_of(code).splitlines()
    return "\n".join(["diff --git a/code b/code", "--- a/code", "+++ b/code", f"@@ -1,{len(lines)} +1,{len(lines)} @@",
                      *(f"-{line}" for line in lines),
                      *(f"+{key} {'bad' if key == name else result}" for key, result in code.items())]) + "\n"


def policy_for(code, meant, hit):
    """A policy that asks for every test, and for a break of `hit` to be caught by `meant`."""
    run = {"name": "test", "run": "python3 suite.py run"}
    return {"service": "service", "policy_version": "1", "owner": "owner",
            "list": {"commands": [{"name": "list", "run": "python3 suite.py list"}], "reports": [report]},
            "required": {"pr": ["inventory", "fault"]},
            "checks": {"inventory": {"jobs": ["test"], "inventory": True}, "fault": {"jobs": ["faults"], "faults": True}},
            "jobs": {"pr": {"test": {"shards": 1, "artifact": False, "commands": [run], "reports": [report]},
                            "faults": {"shards": 1, "artifact": False, "commands": [{"name": "start", "run": "true"}],
                                       "breaks": {**report, "run": run["run"]}}}},
            "faults": [{"id": "break", "tests": [f"code > {meant}"], "patch": patch_of(code, hit)}]}


def command(folder, script, *arguments, **variables):
    return subprocess.run([sys.executable, "-B", HERE / script, *map(str, arguments)], cwd=folder, capture_output=True,
                          env={"PATH": os.environ["PATH"], **variables}).returncode


@contextlib.contextmanager
def planned(base, head, policy):
    """A folder where both commits are listed and the plan is made."""
    with tempfile.TemporaryDirectory() as name:
        folder = pathlib.Path(name).resolve()
        subprocess.run(["git", "init", "-q"], cwd=folder, check=True)  # Both templates keep their code in a subfolder.
        (folder / "listed").mkdir()
        (folder / "policy.json").write_text(json.dumps(policy))
        commits = {"base": "1" * 40, "head": "2" * 40, "revision": "3" * 40}
        about = {"repo": "owner/service", "run": "7", "attempt": "1", "stage": "pr", **commits}
        (folder / "context.json").write_text(json.dumps(about))
        for source, code in (("base", base), ("head", head)):
            (folder / source).mkdir()
            (folder / source / "code").write_text(text_of(code))
            (folder / source / "suite.py").write_text(SUITE)
            assert command(folder / source, "listing.py", folder / "policy.json", folder / "listed" / f"{source}.json") == 0
        assert command(folder, "plan.py", GITHUB_OUTPUT=str(folder / "shards")) == 0
        yield folder


def run_jobs(folder):
    for row in json.loads((folder / "shards").read_text().removeprefix("shards=")):
        upload = folder / "evidence" / f"{row['job']}-{row['shard']}"
        upload.mkdir(parents=True)
        job = (folder / "plan.json", row["job"], row["shard"], upload / "evidence.json")
        assert command(folder / "head", "collect.py", *job) == 0


def verdict_of(folder, attempt="1"):
    code = command(folder, "verdict.py", GITHUB_RUN_ATTEMPT=attempt)
    made = json.loads((folder / "output" / "summary.json").read_text())["status"]
    assert code == gate.EXIT[made]
    return made


@settings(max_examples=15)
@given(found=tests, data=st.data())
def test_a_change_passes_only_when_no_test_was_removed_skipped_or_broken(found, data):
    base = dict.fromkeys(found, "good")
    change = data.draw(st.sampled_from(["nothing", "added", "removed", "renamed", "skip", "bad"]))
    meant, other = found[0], data.draw(st.sampled_from(found[1:]))
    head = dict(base)
    if change == "added":
        head["new"] = "good"
    elif change == "removed":
        del head[other]
    elif change == "renamed":
        head = {"new" if name == other else name: result for name, result in base.items()}
    elif change != "nothing":
        head[other] = change
    with planned(base, head, policy_for(head, meant, meant)) as folder:
        run_jobs(folder)
        expected = {"nothing": "PASS", "added": "PASS", "bad": "FAIL"}.get(change, "INCOMPLETE")
        assert verdict_of(folder) == expected


@settings(max_examples=10)
@given(found=tests, data=st.data())
def test_a_known_break_must_be_caught_by_the_test_that_is_meant_to(found, data):
    code = dict.fromkeys(found, "good")
    meant, hit = data.draw(st.sampled_from(found)), data.draw(st.sampled_from(found))
    with planned(code, code, policy_for(code, meant, hit)) as folder:
        run_jobs(folder)
        assert verdict_of(folder) == ("PASS" if meant == hit else "FAIL")


@pytest.mark.parametrize("damage", ["missing", "duplicate", "another commit", "older", "another attempt", "no plan"])
@settings(max_examples=5)
@given(found=tests, data=st.data())
def test_damaged_evidence_never_passes(damage, found, data):
    code = dict.fromkeys(found, "good")
    with planned(code, code, policy_for(code, found[0], found[0])) as folder:
        run_jobs(folder)
        assert verdict_of(folder) == "PASS"
        file = data.draw(st.sampled_from(sorted((folder / "evidence").glob("*/evidence.json"))))
        evidence = json.loads(file.read_text())
        if damage == "missing":
            file.unlink()
        elif damage == "duplicate":
            (folder / "evidence" / "again").mkdir()
            (folder / "evidence" / "again" / "evidence.json").write_text(file.read_text())
        elif damage == "another commit":
            evidence["job"][data.draw(st.sampled_from(["base", "head", "revision"]))] = data.draw(shas)
            file.write_text(json.dumps(evidence))
        elif damage == "older":
            evidence["job"]["started"] -= data.draw(st.integers(10**6, 10**9))
            file.write_text(json.dumps(evidence))
        elif damage == "no plan":
            (folder / "plan.json").unlink()
        assert verdict_of(folder, "2" if damage == "another attempt" else "1") == "INCOMPLETE"


@settings(max_examples=25)
@given(found=tests, code=st.integers(1, 255), damage=st.sampled_from(["failed", "no report", "cut short"]), cut=st.data())
def test_a_list_that_may_be_short_stops_the_run(found, code, damage, cut):
    """An old list, of fewer tests, is there before, as a change could have committed it."""
    with tempfile.TemporaryDirectory() as name:
        root = pathlib.Path(name).resolve()
        whole = json.dumps([{"name": test, "file": str(root / "code")} for test in found])
        (root / "whole").write_text(whole)
        (root / "report").write_text(json.dumps([]))
        how = {"commands": [{"name": "list", "run": "cp whole report"}], "reports": [report]}
        assert listing.listing(how, root) == [f"code > {test}" for test in found]
        if damage == "failed":
            how["commands"][0]["run"] += f"; exit {code}"
        elif damage == "no report":
            how["commands"][0]["run"] = "true"
        else:
            (root / "whole").write_text(whole[:cut.draw(st.integers(0, len(whole) - 1))])
        with pytest.raises((ValueError, OSError)):
            listing.listing(how, root)


@st.composite
def unfinished(draw, head, tip):
    """An answer of GitHub before it has merged this head into this tip."""
    parents = draw(st.sampled_from([[draw(shas), head], [tip, draw(shas)], [head, tip], [tip], [tip, head, head]]))
    assume(parents != [tip, head])
    return draw(st.sampled_from([{"mergeable": None, "sha": None}, {"mergeable": True, "sha": draw(shas), "parents": parents, "tip": tip}]))


@given(head=shas, tip=shas, revision=shas, data=st.data())
def test_only_the_last_push_merged_into_the_base_as_it_is_now_is_checked(head, tip, revision, data):
    """Until then GitHub may show no merge, or one of an older push or an older base."""
    stale = data.draw(st.lists(unfinished(head, tip), max_size=context.TRIES + 3))
    conflict = data.draw(st.booleans())
    last = {"mergeable": not conflict, "sha": revision, "parents": [tip, head], "tip": tip}
    answers = iter([*stale, last])
    if len(stale) < context.TRIES and not conflict:
        assert context.merged(head, lambda: next(answers), lambda: None) == (revision, tip)
    else:
        with pytest.raises(ValueError):
            context.merged(head, lambda: next(answers), lambda: None)


@given(own=st.integers(1, 99), source=st.integers(1, 99) | st.none())
def test_only_a_branch_of_the_same_repository_is_checked(own, source):
    event = {"repository": {"id": own}, "pull_request": {"head": {"repo": source and {"id": source}}}}
    with contextlib.nullcontext() if source == own else pytest.raises(ValueError):
        context.same_repository(event)


@given(made=policies(), data=st.data())
def test_every_shard_of_every_job_runs_once(made, data):
    policy, about, listed = made
    jobs = {name: {"shards": data.draw(st.integers(1, 5))} for name in data.draw(st.lists(names, min_size=1, unique=True))}
    plan = planner.build({**policy, "jobs": {about["stage"]: jobs}}, about, listed, 0)
    rows = [(row["job"], row["shard"]) for row in planner.shards(plan)]
    assert len(rows) == len(set(rows)) == sum(job["shards"] for job in jobs.values())
    assert all(1 <= shard <= jobs[name]["shards"] for name, shard in rows)


@pytest.mark.parametrize("source", POLICIES, ids=lambda path: path.parent.name)
@given(data=st.data(), commits=st.tuples(shas, shas, shas), new=st.lists(names, max_size=3, unique=True))
def test_an_approved_policy_can_pass_and_every_test_it_names_is_needed(source, data, commits, new):
    policy = gate.parse(source.read_text(encoding="utf8"))
    new = new if policy["list"]["reports"] else []
    about = {**dict(zip(("base", "head", "revision"), commits, strict=True)), "repo": f"owner/{source.parent.name}",
             "run": "1", "attempt": "1", "stage": "pr", "created": 1}
    plan = planner.build(policy, about, {"base": new, "head": new}, 0)
    jobs = [{"job": row["job"], "shard": row["shard"], **{key: plan[key] for key in gate.IDENTITY}, "started": 1,
             "finished": 3, "commands": [{"name": "run", "code": 0}]} for row in planner.shards(plan)]
    ran = [{"id": name, "status": "pass", "attempt": 1, "job": jobs[0]["job"], "shard": 1, "started": 2,
            "finished": 2} for name in plan["tests"]]
    tried = [{"id": fault["id"], "broken": [{"id": name, "status": "fail"} for name in fault["tests"]],
              "restored": [{"id": name, "status": "pass"} for name in fault["tests"]]} for fault in plan["faults"]]
    nothing = {"total": 0, "chosen": 0, "results": []}
    assert gate.judge(plan, {"jobs": jobs, "tests": ran, "findings": []}, tried, nothing, 4)[0] == "PASS"
    assert set(policy["required"]["pr"]) == set(policy["checks"])
    kinds = {*collect.TESTS, *collect.FINDINGS, "mutation"}
    assert all(report["kind"] in kinds for job in plan["jobs"].values() for report in job.get("reports", []))
    if ran:
        del ran[data.draw(st.integers(0, len(ran) - 1))]
        assert gate.judge(plan, {"jobs": jobs, "tests": ran, "findings": []}, tried, nothing, 4)[0] == "INCOMPLETE"
