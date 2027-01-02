"""Runs one planned job on the code under test and writes its evidence.json. Python 3.12+, no packages.

Usage: collect.py <plan.json> <job> <shard> <evidence.json>, in the folder of the code under test. SHARD and SHARDS tell
the commands which part to run, and ARTIFACT holds the identity of the artifact they use.

A job in the plan has `shards`, `artifact`, `commands` ({name, run}) and `reports` ({kind, path}, and
the `check` of a scanner's findings). A job that tries the known breaks has
`breaks` ({run, kind, path}) too, and then each fault in the plan has its `patch`.
"""
import datetime
import json
import math
import os
import pathlib
import subprocess
import sys
import time

from gate import IDENTITY, first, parse, require

VITEST = {"passed": "pass", "failed": "fail", "skipped": "skip", "pending": "skip", "todo": "skip", "disabled": "skip"}
PLAYWRIGHT = {"passed": "pass", "failed": "fail", "skipped": "skip", "timedOut": "timeout", "interrupted": "error"}
SEVERITIES = {"UNKNOWN": False, "LOW": False, "MEDIUM": False, "HIGH": True, "CRITICAL": True}


def name_of(path, titles, root):
    """The ID of a test: its file, then its titles."""
    return " > ".join([pathlib.Path(path).relative_to(root).as_posix(), *titles])


def vitest(report, root):
    """One row per test. Vitest reports a retried test as passed, and only its failure messages tell."""
    rows = []
    for file in report["testResults"]:
        window = {"started": math.floor(file["startTime"]), "finished": math.ceil(file["endTime"])}
        tests = file["assertionResults"]
        for test in tests:
            retried = test["status"] == "passed" and test["failureMessages"]
            rows.append({"id": name_of(file["name"], [*test["ancestorTitles"], test["title"]], root),
                         "status": VITEST[test["status"]], "attempt": 2 if retried else 1, **window})
        # A file that did not load reports no test, and a file can fail after its tests passed.
        if file["status"] != "passed" and not any(test["status"] == "failed" for test in tests):
            rows.append({"id": name_of(file["name"], [], root), "status": "error", "attempt": 1, **window})
    return rows


def specs_of(suite, titles=()):
    for spec in suite["specs"]:
        yield spec, [*titles, spec["title"]]
    for inner in suite.get("suites", []):
        yield from specs_of(inner, [*titles, inner["title"]])


def playwright(report, root):
    """One row per attempt. A test that is expected to fail never counts as passed."""
    require(not report["errors"], f"Playwright could not run: {json.dumps(report['errors'])[:500]}")
    rows = []
    for file in report["suites"]:
        for spec, titles in specs_of(file):
            path = pathlib.Path(report["config"]["rootDir"]) / spec["file"]
            for test in spec["tests"]:
                for result in test["results"]:
                    status = PLAYWRIGHT[result["status"]]
                    if status == "pass" and test["expectedStatus"] != "passed":
                        status = "fail"
                    started = milliseconds(result["startTime"])
                    rows.append({"id": name_of(path, [*titles, f"[{test['projectName']}]"], root), "status": status,
                                 "attempt": result["retry"] + 1, "started": started,
                                 "finished": started + math.ceil(result["duration"])})
    return rows


def milliseconds(moment):
    """Exact milliseconds of an ISO time. A float of seconds could lose one."""
    epoch = datetime.datetime.fromtimestamp(0, datetime.UTC)
    return (datetime.datetime.fromisoformat(moment) - epoch) // datetime.timedelta(milliseconds=1)


def trivy(report, _):
    """Critical and high findings. The log lists the others, which do not block."""
    require(report.get("Results"), "Trivy scanned nothing")
    found = {}
    for result in report["Results"]:
        for item in result.get("Vulnerabilities", []):
            found[f"{item['VulnerabilityID']} {item['PkgName']}"] = item
        for item in result.get("Misconfigurations", []):
            if item["Status"] != "PASS":
                found[f"{item['ID']} {result['Target']}"] = item
    for name, item in sorted(found.items()):
        if not SEVERITIES[item["Severity"]]:
            print(f"reported, does not block: {item['Severity']} {name}")
    return [{"id": name, "title": f"{item['Severity']} {item.get('Title', '')}".strip()}
            for name, item in sorted(found.items()) if SEVERITIES[item["Severity"]]]


def gitleaks(report, _):
    """Every secret. The title names the rule and never the secret."""
    return [{"id": item["Fingerprint"], "title": item["RuleID"]} for item in report]


def listed_by_vitest(report, root):
    """Test IDs from `vitest list --json --no-static-parse`. A static list has other names for generated tests."""
    return [name_of(test["file"], [test["name"]], root) for test in report]


def listed_by_playwright(report, root):
    """Test IDs from `playwright test --list --reporter=json`."""
    require(not report["errors"], f"Playwright could not list: {json.dumps(report['errors'])[:500]}")
    return [name_of(pathlib.Path(report["config"]["rootDir"]) / spec["file"], [*titles, f"[{test['projectName']}]"], root)
            for file in report["suites"] for spec, titles in specs_of(file) for test in spec["tests"]]


TESTS = {"vitest": vitest, "playwright": playwright}
LISTS = {"vitest": listed_by_vitest, "playwright": listed_by_playwright}
FINDINGS = {"trivy": trivy, "gitleaks": gitleaks}


def now():
    return time.time_ns() // 1_000_000


def shell(command, root, extra):
    print(f"::group::{command['name']}", flush=True)
    code = subprocess.run(["bash", "-euo", "pipefail", "-c", command["run"]], cwd=root, env={**os.environ, **extra}).returncode
    print(f"::endgroup::\n{command['name']} ended with {code}", flush=True)
    return {"name": command["name"], "code": code}


def read(source, root):
    """The rows of one report."""
    report = parse((root / source["path"]).read_text(encoding="utf8"))
    return {**TESTS, **FINDINGS, "mutation": lambda whole, _: whole}[source["kind"]](report, root)


def attempt(source, root):
    """The rows of one report, and a command that has no exit code when the report cannot be read."""
    name = f"read {source['path']}"
    try:
        return read(source, root), {"name": name, "code": 0}
    except (ValueError, TypeError, KeyError, AttributeError, OSError) as error:
        print(f"{name}: {type(error).__name__}: {error}", flush=True)
        return None, {"name": name, "code": None}


def measure(breaks, root, extra):
    """
    What the tests answer to the code as it is now, and the exit code. No old report may stay. A result that needed a
    retry becomes an error, because the validator sees only the status here.
    """
    (root / breaks["path"]).unlink(missing_ok=True)
    code = shell({"name": "test a known break", "run": breaks["run"]}, root, extra)["code"]
    rows, _ = attempt(breaks, root)
    return [{"id": row["id"], "status": row["status"] if first(row["attempt"]) else "error"} for row in rows or []], code


def patch(root, text, *options):
    """Applies a patch whose paths start at root, also when root is a folder inside a repository."""
    subprocess.run(["git", "apply", "--whitespace=nowarn", *options, "-"], cwd=root, input=text.encode(), check=True,
                   env={**os.environ, "GIT_CEILING_DIRECTORIES": str(root.parent)})


def try_faults(plan, breaks, root, extra):
    """Each known break: the tests with it, and again without it, when the whole command must succeed."""
    tried, commands = [], []
    for fault in plan["faults"]:
        patch(root, fault["patch"])
        try:
            broken, _ = measure(breaks, root, extra)
        finally:
            patch(root, fault["patch"], "--reverse")
        restored, code = measure(breaks, root, extra)
        tried.append({"id": fault["id"], "broken": broken, "restored": restored})
        commands.append({"name": f"without {fault['id']}", "code": code})
    return tried, commands


def run(plan, name, shard, root, artifact):
    """The evidence of one shard of a job."""
    job = plan["jobs"][name]
    extra = {"SHARD": str(shard), "SHARDS": str(job["shards"])}
    reports = job.get("reports", [])
    for source in reports:
        (root / source["path"]).unlink(missing_ok=True)
    started = now()
    commands = [shell(command, root, extra) for command in job["commands"]]
    evidence = {"tests": [], "findings": []}
    for source in reports:
        rows, command = attempt(source, root)
        commands.append(command)
        if rows is None:
            continue
        if source["kind"] in TESTS:
            evidence["tests"] += rows
        elif source["kind"] in FINDINGS:
            evidence["findings"] += [{**row, "check": source["check"]} for row in rows]
        else:
            evidence["mutation"] = rows
    if "breaks" in job:
        evidence["faults"], ran = try_faults(plan, job["breaks"], root, extra)
        commands += ran
    evidence["job"] = {"job": name, "shard": shard, **{key: plan[key] for key in IDENTITY}, "started": started,
                       "finished": now(), "commands": commands, **({"artifact": artifact} if job["artifact"] else {})}
    return evidence


if __name__ == "__main__":
    source, name, shard, output = sys.argv[1:]
    planned = parse(pathlib.Path(source).read_text(encoding="utf8"))
    made = run(planned, name, int(shard), pathlib.Path.cwd().resolve(), os.environ.get("ARTIFACT"))
    pathlib.Path(output).write_text(json.dumps(made), encoding="utf8")
