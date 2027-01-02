"""Judges the evidence of one run against its plan. Run it only in a trusted job. Python 3.12+, no packages.

PASS means every planned item ran once and passed. FAIL means the evidence is whole and something is wrong with the
change. INCOMPLETE means the evidence proves nothing. Only PASS lets a change through.

Usage: gate.py < record.json, one JSON object with plan, executed, faults and mutation.
"""
import datetime
import json
import sys
from collections import Counter

STAGES = ("pr", "release", "nightly")
IDENTITY = ("repo", "run", "attempt", "base", "head", "revision")
STATUSES = ("pass", "fail", "skip", "timeout", "error")
CAUGHT, MISSED, TIMEOUT = ("Killed",), ("Survived", "NoCoverage"), ("Timeout",)
INVALID = ("CompileError", "RuntimeError")
EXIT = {"PASS": 0, "FAIL": 1, "INCOMPLETE": 2}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def text(value):
    return type(value) is str and bool(value.strip())


def number(value):
    return type(value) is int and value >= 0


def first(attempt):
    """Whether a result is from the first attempt. No check accepts a retry."""
    return type(attempt) is int and attempt == 1


def unique(values, name):
    """The values as a set. They must be non-empty texts without repeats."""
    require(type(values) is list and all(map(text, values)), f"{name} must be a list of names")
    repeated = sorted(value for value, count in Counter(values).items() if count > 1)
    require(not repeated, f"{name} repeated: {', '.join(repeated)}")
    return set(values)


def active(exclusions, today):
    """The IDs that approved exclusions cover today. An expired exclusion covers nothing."""
    for item in exclusions:
        require(all(text(item.get(key)) for key in ("id", "owner", "reason", "control", "until")),
                "an exclusion needs id, owner, reason, control and until")
    unique([item["id"] for item in exclusions], "exclusions")
    return {item["id"] for item in exclusions if today <= datetime.date.fromisoformat(item["until"])}


def scores(results):
    """The official score, where a timeout counts as caught, and the strict one, where it does not. In percent."""
    count = Counter(row["status"] for row in results)
    caught, missed, timeouts = (sum(count[status] for status in group) for group in (CAUGHT, MISSED, TIMEOUT))
    total = caught + missed + timeouts
    return {
        "official": 100 * (caught + timeouts) / total if total else None,
        "strict": 100 * caught / total if total else None,
        "caught": caught, "survived": missed, "timeouts": timeouts,
        "build_errors": count["CompileError"], "invalid": count["RuntimeError"],
    }


class Verdict:
    """Collects what is wrong, by check."""

    def __init__(self):
        self.problems = []

    def fail(self, check, message):
        self.problems.append((check, "FAIL", message))

    def incomplete(self, check, message):
        self.problems.append((check, "INCOMPLETE", message))

    def status(self, check=None):
        found = {status for name, status, _ in self.problems if check in (None, name)}
        return next((status for status in ("INCOMPLETE", "FAIL") if status in found), "PASS")


def judge_job(plan, job, now, verdict):
    """One shard's evidence is about this run and these commits, and was made after the plan."""
    name = f"job {job['job']} shard {job['shard']}"
    for key in IDENTITY:
        if job[key] != plan[key]:
            verdict.incomplete("run", f"{name} is about another {key}")
    if not (number(job["started"]) and number(job["finished"])
            and plan["created"] <= job["started"] <= job["finished"] <= now):
        verdict.incomplete("run", f"{name} did not run between the plan and now")
    if not job["commands"]:
        verdict.incomplete("run", f"{name} ran no command")


def judge_artifacts(plan, jobs, verdict):
    """All jobs that use the artifact used the same one."""
    users = [job for job in jobs if plan["jobs"].get(job["job"], {}).get("artifact")]
    for job in users:
        if not text(job.get("artifact")):
            verdict.incomplete("run", f"job {job['job']} shard {job['shard']} did not record the artifact")
    if len({job.get("artifact") for job in users}) > 1:
        verdict.incomplete("run", "the jobs used different artifacts")


def judge_jobs(plan, jobs, now, verdict):
    """Every planned shard reported once."""
    planned = {(name, shard) for name, job in plan["jobs"].items() for shard in range(1, job["shards"] + 1)}
    seen = Counter((job["job"], job["shard"]) for job in jobs)
    for name, shard in sorted(planned - set(seen)):
        verdict.incomplete("run", f"job {name} shard {shard} left no evidence")
    for name, shard in sorted(set(seen) - planned):
        verdict.incomplete("run", f"job {name} shard {shard} was not planned")
    for name, shard in sorted(key for key, count in seen.items() if count > 1):
        verdict.incomplete("run", f"job {name} shard {shard} reported twice")
    for job in jobs:
        judge_job(plan, job, now, verdict)
    judge_artifacts(plan, jobs, verdict)


def judge_commands(check, names, jobs, verdict):
    for name in names:
        rows = [job for job in jobs if job["job"] == name]
        if not rows:
            verdict.incomplete(check, f"job {name} left no evidence")
        for command in (command for job in rows for command in job["commands"]):
            if type(command["code"]) is not int:
                verdict.incomplete(check, f"{name}: {command['name']} has no exit code")
            elif command["code"] != 0:
                verdict.fail(check, f"{name}: {command['name']} ended with {command['code']}")


def judge_row(check, row, window, excluded, verdict):
    """One test ran once, in its job's time, and passed. Only an excluded test may be skipped."""
    name, status = row["id"], row["status"]
    if not first(row["attempt"]):
        verdict.incomplete(check, f"retry needs review: {name}")
    if status not in STATUSES:
        verdict.incomplete(check, f"unknown status of {name}")
    elif status == "fail":
        verdict.fail(check, f"failed: {name}")
    elif status != "pass" and not (status == "skip" and name in excluded):
        verdict.incomplete(check, f"{status}: {name}")
    if not (window and number(row["started"]) and number(row["finished"])
            and window[0] <= row["started"] <= row["finished"] <= window[1]):
        verdict.incomplete(check, f"outside its job's time: {name}")


def judge_rows(check, rows, jobs, excluded, verdict):
    windows = {(job["job"], job["shard"]): (job["started"], job["finished"]) for job in jobs}
    for row in rows:
        judge_row(check, row, windows.get((row["job"], row["shard"])), excluded, verdict)


def judge_inventory(check, plan, executed, excluded, verdict):
    """The planned and executed tests are the same."""
    planned = unique(plan["tests"], "planned tests")
    if not planned:
        verdict.incomplete(check, "no test was planned")
    seen = Counter(row["id"] for row in executed["tests"])
    for name in sorted(planned - set(seen) - excluded):
        verdict.incomplete(check, f"missing test: {name}")
    for name in sorted(set(seen) - planned):
        verdict.incomplete(check, f"unplanned test: {name}")
    for name in sorted(name for name, count in seen.items() if count > 1):
        verdict.incomplete(check, f"test ran or reported more than once: {name}")
    judge_rows(check, executed["tests"], executed["jobs"], excluded, verdict)


def answers(rows):
    """Every status that each test reported, so a repeated row cannot hide an earlier one."""
    found = {}
    for row in rows:
        found.setdefault(row["id"], []).append(row["status"])
    return found


def judge_tests(check, names, plan, executed, excluded, verdict):
    """The tests that prove one check each ran once and passed. A check whose tests are all excluded proves nothing."""
    wanted = unique(names, f"tests of {check}")
    if not wanted - excluded:
        verdict.incomplete(check, "no test proves this check")
    for name in sorted(wanted - excluded - set(plan["tests"])):
        verdict.incomplete(check, f"not planned: {name}")
    rows = [row for row in executed["tests"] if row["id"] in wanted]
    seen = Counter(row["id"] for row in rows)
    for name in sorted(wanted):
        if seen[name] > 1 or (seen[name] == 0 and name not in excluded):
            verdict.incomplete(check, f"did not run exactly once: {name}")
    judge_rows(check, rows, executed["jobs"], excluded, verdict)


def judge_faults(check, plan, faults, verdict):
    """Each known break made its intended tests fail, and they passed again without it."""
    planned = {fault["id"]: unique(fault["tests"], f"tests of fault {fault['id']}") for fault in plan["faults"]}
    unique([fault["id"] for fault in plan["faults"]], "planned faults")
    if not planned:
        verdict.incomplete(check, "no known break was planned")
    seen = Counter(row["id"] for row in faults)
    for name in sorted(set(planned) ^ set(seen)):
        verdict.incomplete(check, f"planned and tried breaks differ: {name}")
    for name in sorted(name for name, count in seen.items() if count > 1):
        verdict.incomplete(check, f"break tried twice: {name}")
    for row in faults:
        wanted = planned.get(row["id"], set())
        if not wanted:
            verdict.incomplete(check, f"no test is meant to catch {row['id']}")
        broken, restored = answers(row["broken"]), answers(row["restored"])
        for test in sorted(wanted):
            if broken.get(test) == ["pass"]:
                verdict.fail(check, f"{test} did not catch {row['id']}")
            elif broken.get(test) != ["fail"]:
                verdict.incomplete(check, f"{test} gave no single answer on {row['id']}")
            if restored.get(test) != ["pass"]:
                verdict.incomplete(check, f"{test} did not pass again after {row['id']}")


def judge_mutation(check, goal, plan, mutation, verdict):
    """The mutants on new code match the plan, and enough of them were caught. A timeout is not a catch."""
    expected, results = plan["mutants"], mutation["results"]
    require(number(expected), "the plan must say how many mutants to expect")
    require(type(goal) in (int, float) and 0 < goal <= 100, "the mutation goal must be a percentage")
    unique([row["id"] for row in results], "mutants")
    unknown = {row["status"] for row in results} - {*CAUGHT, *MISSED, *TIMEOUT, *INVALID}
    if unknown:
        verdict.incomplete(check, f"unknown mutant status: {', '.join(sorted(map(str, unknown)))}")
    if mutation["total"] != expected:
        verdict.incomplete(check, f"{mutation['total']} mutants were found and {expected} were planned")
    if not (number(mutation["total"]) and len(results) == mutation["chosen"] <= mutation["total"]):
        verdict.incomplete(check, f"{len(results)} mutants reported, {mutation['chosen']} chosen")
    strict = scores(results)["strict"]
    if expected == 0:
        return
    if strict is None:
        verdict.incomplete(check, "no mutant could be tested")
    elif strict < goal:
        verdict.fail(check, f"strict score {strict:.1f}% is under {goal}%")


def judge_findings(check, findings, excluded, verdict):
    for finding in findings:
        if finding["check"] == check and finding["id"] not in excluded:
            verdict.fail(check, f"{finding['id']}: {finding['title']}")


def judge_check(check, spec, record, excluded, verdict):
    """Everything the plan asks of one check."""
    plan, executed, faults, mutation = record
    known = {"jobs", "findings", "inventory", "tests", "faults", "mutation"}
    require(spec and set(spec) <= known, f"{check} says nothing to check, or something unknown")
    judge_commands(check, spec.get("jobs", []), executed["jobs"], verdict)
    if "findings" in spec:
        judge_findings(check, executed["findings"], excluded, verdict)
    if "inventory" in spec:
        judge_inventory(check, plan, executed, excluded, verdict)
    if "tests" in spec:
        judge_tests(check, spec["tests"], plan, executed, excluded, verdict)
    if "faults" in spec:
        judge_faults(check, plan, faults, verdict)
    if "mutation" in spec:
        judge_mutation(check, spec["mutation"], plan, mutation, verdict)


def evaluate(plan, executed, faults, mutation, now):
    """The status, what is wrong, and the status of each check. `now` and all times are milliseconds since 1970."""
    verdict = Verdict()
    require(plan["stage"] in STAGES, "unknown stage")
    require(all(text(plan[key]) for key in ("service", "policy_version", *IDENTITY)), "the plan has no identity")
    require(number(plan["created"]), "the plan has no time")
    require(plan["checks"] and plan["jobs"], "empty plan")
    excluded = active(plan["exclusions"], datetime.datetime.fromtimestamp(now / 1000, datetime.UTC).date())
    judge_jobs(plan, executed["jobs"], now, verdict)
    for finding in executed["findings"]:
        if finding["check"] not in plan["checks"]:
            verdict.incomplete("run", f"finding for an unplanned check: {finding['check']}")
    # A job that no check names counts for the run as a whole.
    claimed = {name for spec in plan["checks"].values() for name in spec.get("jobs", [])}
    judge_commands("run", sorted({job["job"] for job in executed["jobs"]} - claimed), executed["jobs"], verdict)
    for check, spec in plan["checks"].items():
        judge_check(check, spec, (plan, executed, faults, mutation), excluded, verdict)
    details = [f"{check}: {message}" for check, _, message in verdict.problems]
    return verdict.status(), details, {check: verdict.status(check) for check in ("run", *plan["checks"])}


def strict(pairs):
    out = {}
    for key, value in pairs:
        require(key not in out, f"duplicate JSON key: {key}")
        out[key] = value
    return out


def parse(document):
    """JSON without repeated keys, which would hide a value."""
    return json.loads(document, object_pairs_hook=strict)


def judge(plan, executed, faults, mutation, now):
    """Like evaluate, but damaged records are INCOMPLETE instead of an error."""
    try:
        return evaluate(plan, executed, faults, mutation, now)
    except (ValueError, TypeError, KeyError, AttributeError, OverflowError) as error:
        return "INCOMPLETE", [f"run: damaged record: {type(error).__name__}: {error}"], {"run": "INCOMPLETE"}


def main(document, now):
    try:
        record = parse(document)
        parts = [record[key] for key in ("plan", "executed", "faults", "mutation")]
    except (ValueError, TypeError, KeyError, RecursionError) as error:
        status, details, checks = "INCOMPLETE", [f"run: {type(error).__name__}: {error}"], {"run": "INCOMPLETE"}
    else:
        status, details, checks = judge(*parts, now)
    print(json.dumps({"status": status, "details": details, "checks": checks}, indent=2))
    return EXIT[status]


if __name__ == "__main__":
    sys.exit(main(sys.stdin.read(), int(datetime.datetime.now(datetime.UTC).timestamp() * 1000)))
