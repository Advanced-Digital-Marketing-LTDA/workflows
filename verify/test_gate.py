"""Properties of the validator over generated records: undamaged ones pass in any order, and damaged ones never do."""
import copy
import datetime
import json

import gate
import plan as planner
import pytest
import summary as summaries
from hypothesis import HealthCheck, assume, given, settings
from hypothesis import strategies as st

settings.register_profile("verify", deadline=None, database=None, suppress_health_check=[HealthCheck.too_slow])
settings.load_profile("verify")

DAY = 86_400_000
names = st.text("abcdefgh.-_/ >é1", min_size=1, max_size=12).filter(str.strip)
shas = st.text("0123456789abcdef", min_size=40, max_size=40)
some_names = st.lists(names, min_size=1, max_size=5, unique=True)


def day(now, offset):
    return (datetime.datetime.fromtimestamp(now / 1000, datetime.UTC).date() + datetime.timedelta(days=offset)).isoformat()


def span(draw, low, high):
    return sorted(draw(st.tuples(st.integers(low, high), st.integers(low, high))))


def some_of(draw, items):
    return draw(st.lists(st.sampled_from(items), min_size=1, unique=True))


@st.composite
def records(draw, faults=True):
    """A plan and evidence that satisfies it: [plan, executed, faults, mutation, now]."""
    created = draw(st.integers(DAY, 4_000 * DAY))
    now = created + draw(st.integers(10_000, 10_000_000))
    identity = {key: draw(shas) for key in ("base", "head", "revision")}
    identity |= {"repo": draw(names), "run": str(draw(st.integers(1, 10**9))), "attempt": str(draw(st.integers(1, 9)))}
    jobs = {name: {"shards": draw(st.integers(1, 3)), "artifact": draw(st.booleans())} for name in draw(some_names)}
    tests = draw(some_names)
    artifact = draw(shas)
    rows = []
    for name, job in jobs.items():
        for shard in range(1, job["shards"] + 1):
            started, finished = span(draw, created, now)
            commands = [{"name": command, "code": 0} for command in draw(some_names)]
            rows.append({"job": name, "shard": shard, **identity, "started": started, "finished": finished,
                         "commands": commands, **({"artifact": artifact} if job["artifact"] else {})})
    ran = []
    for name in tests:
        job = draw(st.sampled_from(rows))
        started, finished = span(draw, job["started"], job["finished"])
        ran.append({"id": name, "status": "pass", "attempt": 1, "job": job["job"], "shard": job["shard"],
                    "started": started, "finished": finished})
    planned_faults = [{"id": name, "tests": some_of(draw, tests)} for name in draw(some_names)] if faults else []
    tried = [{"id": fault["id"],
              "broken": [{"id": test, "status": "fail"} for test in fault["tests"]],
              "restored": [{"id": test, "status": "pass"} for test in fault["tests"]]} for fault in planned_faults]
    goal = draw(st.integers(1, 100))
    good = draw(st.integers(1, 20))
    bad = draw(st.integers(0, good * (100 - goal) // goal))
    statuses = ["Killed"] * good + draw(st.lists(st.sampled_from(gate.MISSED + gate.TIMEOUT), min_size=bad, max_size=bad))
    statuses += draw(st.lists(st.sampled_from(gate.INVALID), max_size=3))
    mutants = mutant_rows(statuses)
    total = len(mutants) + draw(st.integers(0, 5))
    # A job that no check names counts for the run as a whole.
    checks = {"build": {"jobs": some_of(draw, sorted(jobs))}, "scan": {"findings": True}, "inventory": {"inventory": True},
              "core": {"tests": some_of(draw, tests)}, "mutation": {"mutation": goal}}
    if faults:
        checks["fault"] = {"faults": True}
    plan = {"service": draw(names), "policy_version": draw(names), "stage": draw(st.sampled_from(gate.STAGES)), **identity,
            "created": created, "jobs": jobs, "checks": checks, "tests": tests, "faults": planned_faults,
            "mutants": total, "exclusions": []}
    return [plan, {"jobs": rows, "tests": ran, "findings": []}, tried,
            {"total": total, "chosen": len(mutants), "results": mutants}, now]


def mutant_rows(statuses):
    return [{"id": str(at), "status": status} for at, status in enumerate(statuses)]


def exclusion(name, until):
    return {"id": name, "owner": "owner", "reason": "reason", "control": "control", "until": until}


@given(record=records(), data=st.data())
def test_undamaged_records_pass_in_any_order(record, data):
    def mix(rows):
        return data.draw(st.permutations(rows))

    plan, executed, faults, mutation, now = record
    plan |= {key: mix(plan[key]) for key in ("tests", "faults")}
    faults = [{**row, "broken": mix(row["broken"]), "restored": mix(row["restored"])} for row in mix(faults)]
    executed = {key: mix(rows) for key, rows in executed.items()}
    status, details, checks = gate.judge(plan, executed, faults, {**mutation, "results": mix(mutation["results"])}, now)
    assert (status, details) == ("PASS", [])
    assert set(checks) == {"run", *plan["checks"]} and set(checks.values()) == {"PASS"}


def rows_of(record, kind):
    return {"job": record[1]["jobs"], "test": record[1]["tests"], "fault": record[2], "caught break": record[2][0]["broken"],
            "restored test": record[2][0]["restored"], "mutant": record[3]["results"]}[kind]


@pytest.mark.parametrize("kind", ["job", "test", "fault", "caught break", "restored test", "mutant"])
@given(record=records(), data=st.data())
def test_a_removed_row_never_passes(kind, record, data):
    rows = rows_of(record, kind)
    del rows[data.draw(st.integers(0, len(rows) - 1))]
    assert gate.judge(*record)[0] == "INCOMPLETE"


@pytest.mark.parametrize("kind", ["job", "test", "fault", "mutant"])
@given(record=records(), data=st.data())
def test_a_repeated_row_never_passes(kind, record, data):
    rows = rows_of(record, kind)
    rows.append(copy.deepcopy(data.draw(st.sampled_from(rows))))
    if kind == "mutant":
        record[3] |= {"chosen": record[3]["chosen"] + 1, "total": record[3]["total"] + 1}
        record[0]["mutants"] += 1
    assert gate.judge(*record)[0] == "INCOMPLETE"


@pytest.mark.parametrize("kind", ["test", "caught break", "restored test"])
@given(record=records(), data=st.data(), status=st.sampled_from(gate.STATUSES), inventory=st.booleans())
def test_a_second_answer_never_hides_the_first(kind, record, data, status, inventory):
    """Wherever the extra row stands, and also when the plan does not check the inventory."""
    if not inventory:
        del record[0]["checks"]["inventory"]
    record[0]["checks"]["core"]["tests"] = list(record[0]["tests"])
    rows = rows_of(record, kind)
    extra = {**data.draw(st.sampled_from(rows)), "status": status}
    rows.insert(data.draw(st.integers(0, len(rows))), extra)
    assert gate.judge(*record)[0] != "PASS"


@pytest.mark.parametrize("kind", ["test", "fault"])
@given(record=records(), data=st.data(), other=names)
def test_a_swapped_row_never_passes(kind, record, data, other):
    rows = rows_of(record, kind)
    assume(other not in {row["id"] for row in rows})
    data.draw(st.sampled_from(rows))["id"] = other
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), data=st.data(), attempt=st.integers(-1, 9).filter(lambda attempt: attempt != 1))
def test_a_retried_test_never_passes(record, data, attempt):
    data.draw(st.sampled_from(record[1]["tests"]))["attempt"] = attempt
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), data=st.data(), status=st.sampled_from(gate.STATUSES[1:]) | names)
def test_a_test_that_did_not_pass_blocks(record, data, status):
    data.draw(st.sampled_from(record[1]["tests"]))["status"] = status
    assert gate.judge(*record)[0] == ("FAIL" if status == "fail" else "INCOMPLETE")


@pytest.mark.parametrize("kind", ["job", "test"])
@pytest.mark.parametrize("key,shift", [("started", -1), ("finished", 1)])
@given(record=records(), data=st.data(), by=st.integers(1, 400 * DAY))
def test_a_row_outside_its_time_never_passes(kind, key, shift, record, data, by):
    row = data.draw(st.sampled_from(rows_of(record, kind)))
    job = next(job for job in record[1]["jobs"] if (job["job"], job["shard"]) == (row["job"], row["shard"]))
    low, high = (record[0]["created"], record[4]) if kind == "job" else (job["started"], job["finished"])
    row[key] = (low if shift < 0 else high) + shift * by
    assert gate.judge(*record)[0] == "INCOMPLETE"


@pytest.mark.parametrize("kind", ["job", "test"])
@given(record=records(), data=st.data())
def test_a_row_that_ends_before_it_starts_never_passes(kind, record, data):
    row = data.draw(st.sampled_from(rows_of(record, kind)))
    assume(row["started"] < row["finished"])
    row["started"], row["finished"] = row["finished"], row["started"]
    assert gate.judge(*record)[0] == "INCOMPLETE"


@pytest.mark.parametrize("key", gate.IDENTITY)
@given(record=records(), data=st.data(), other=names)
def test_evidence_about_something_else_never_passes(key, record, data, other):
    job = data.draw(st.sampled_from(record[1]["jobs"]))
    assume(job[key] != other)
    job[key] = other
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), data=st.data(), other=st.none() | st.just(" ") | names)
def test_jobs_must_use_one_artifact(record, data, other):
    users = [job for job in record[1]["jobs"] if "artifact" in job]
    assume(users and (len(users) > 1 or not gate.text(other)))
    data.draw(st.sampled_from(users))["artifact"] = other
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), data=st.data(), code=st.integers().filter(bool) | st.none() | st.booleans())
def test_a_command_that_failed_blocks(record, data, code):
    job = data.draw(st.sampled_from(record[1]["jobs"]))
    data.draw(st.sampled_from(job["commands"]))["code"] = code
    status, _, checks = gate.judge(*record)
    assert status == ("FAIL" if type(code) is int else "INCOMPLETE")
    assert checks["build" if job["job"] in record[0]["checks"]["build"]["jobs"] else "run"] == status


@given(record=records(), data=st.data())
def test_a_job_without_commands_never_passes(record, data):
    data.draw(st.sampled_from(record[1]["jobs"]))["commands"] = []
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), data=st.data(), status=st.sampled_from(("pass", "timeout", "error", "skip")))
def test_a_break_must_fail_its_tests(record, data, status):
    row = data.draw(st.sampled_from(record[2]))
    data.draw(st.sampled_from(row["broken"]))["status"] = status
    assert gate.judge(*record)[0] == ("FAIL" if status == "pass" else "INCOMPLETE")


@given(record=records(), data=st.data(), status=st.sampled_from(gate.STATUSES[1:]))
def test_tests_must_pass_again_after_a_break(record, data, status):
    row = data.draw(st.sampled_from(record[2]))
    data.draw(st.sampled_from(row["restored"]))["status"] = status
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), name=names, title=names, planned=st.booleans(), offset=st.integers(-400, 400))
def test_only_an_exclusion_in_force_covers_a_finding(record, name, title, planned, offset):
    assume(name not in record[0]["tests"])
    record[1]["findings"].append({"check": "scan" if planned else "other", "id": name, "title": title})
    assert gate.judge(*record)[0] == ("FAIL" if planned else "INCOMPLETE")
    record[0]["exclusions"] = [exclusion(name, day(record[4], offset))]
    assert gate.judge(*record)[0] == ("INCOMPLETE" if not planned else "PASS" if offset >= 0 else "FAIL")


@pytest.mark.parametrize("how", ["skip", "remove"])
@given(record=records(faults=False), data=st.data(), offset=st.integers(-400, 400))
def test_only_an_exclusion_in_force_covers_a_test(how, record, data, offset):
    row = data.draw(st.sampled_from(record[1]["tests"]))
    if how == "skip":
        row["status"] = "skip"
    else:
        record[1]["tests"].remove(row)
    assert gate.judge(*record)[0] == "INCOMPLETE"
    record[0]["exclusions"] = [exclusion(row["id"], day(record[4], offset))]
    # A check with no test left proves nothing, whatever is excluded.
    left = set(record[0]["checks"]["core"]["tests"]) - {row["id"]}
    assert gate.judge(*record)[0] == ("PASS" if offset >= 0 and left else "INCOMPLETE")


@given(record=records(), data=st.data())
def test_an_exclusion_does_not_cover_a_failure(record, data):
    row = data.draw(st.sampled_from(record[1]["tests"]))
    row["status"] = "fail"
    record[0]["exclusions"] = [exclusion(row["id"], day(record[4], 1))]
    assert gate.judge(*record)[0] != "PASS"


@pytest.mark.parametrize("key", ["id", "owner", "reason", "control", "until"])
@given(record=records(), name=names, value=st.none() | st.sampled_from(["", " "]))
def test_an_exclusion_needs_every_field(key, record, name, value):
    record[0]["exclusions"] = [exclusion(name, day(record[4], 1)) | {key: value}]
    assert gate.judge(*record)[0] == "INCOMPLETE"


mutant_statuses = st.lists(st.sampled_from(gate.CAUGHT + gate.MISSED + gate.TIMEOUT + gate.INVALID), max_size=40)


@given(statuses=mutant_statuses, data=st.data())
def test_a_timeout_never_raises_the_strict_score(statuses, data):
    caught = [at for at, status in enumerate(statuses) if status == "Killed"]
    assume(caught)
    before = gate.scores(mutant_rows(statuses))
    statuses[data.draw(st.sampled_from(caught))] = "Timeout"
    after = gate.scores(mutant_rows(statuses))
    assert after["strict"] < before["strict"]
    assert after["official"] == before["official"]


@given(statuses=mutant_statuses)
def test_scores_count_every_mutant_once(statuses):
    score = gate.scores(mutant_rows(statuses))
    parts = [score[key] for key in ("caught", "survived", "timeouts", "build_errors", "invalid")]
    assert sum(parts) == len(statuses)
    tested = sum(parts[:3])
    if tested == 0:
        assert score["strict"] is score["official"] is None
    else:
        assert 0 <= score["strict"] <= score["official"] <= 100
        assert round(score["strict"] * tested / 100) == score["caught"]
        assert round((100 - score["official"]) * tested / 100) == score["survived"]


@given(record=records(), statuses=mutant_statuses.filter(bool))
def test_mutants_pass_only_at_the_goal(record, statuses):
    record[3] = {"total": len(statuses), "chosen": len(statuses), "results": mutant_rows(statuses)}
    record[0]["mutants"] = len(statuses)
    tested = len([status for status in statuses if status not in gate.INVALID])
    enough = statuses.count("Killed") * 100 >= record[0]["checks"]["mutation"]["mutation"] * tested
    assert gate.judge(*record)[0] == ("INCOMPLETE" if not tested else "PASS" if enough else "FAIL")


@given(record=records(), key=st.sampled_from(["total", "chosen"]), change=st.integers(-9, 9).filter(bool))
def test_mutant_counts_must_match(record, key, change):
    record[3][key] += change
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), data=st.data(), status=st.sampled_from(gate.STATUSES))
def test_an_unknown_total_changes_no_other_check(record, data, status):
    data.draw(st.sampled_from(record[1]["tests"]))["status"] = status
    before = gate.judge(*record)[2]
    record[3]["total"] = None
    assert gate.judge(*record)[2] == {**before, "mutation": "INCOMPLETE"}


@given(record=records(), data=st.data(), status=names)
def test_an_unknown_mutant_status_never_passes(record, data, status):
    data.draw(st.sampled_from(record[3]["results"]))["status"] = status
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), planned=st.integers(0, 3))
def test_nothing_to_mutate_passes_only_when_planned(record, planned):
    record[3] = {"total": 0, "chosen": 0, "results": []}
    record[0]["mutants"] = planned
    assert gate.judge(*record)[0] == ("PASS" if planned == 0 else "INCOMPLETE")


@pytest.mark.parametrize("goal", [0, -1, 101, None, "80", True])
@given(record=records())
def test_the_mutation_goal_must_be_a_percentage(goal, record):
    record[0]["checks"]["mutation"]["mutation"] = goal
    assert gate.judge(*record)[0] == "INCOMPLETE"


@pytest.mark.parametrize("empty", ["jobs", "checks", "tests", "faults"])
@given(record=records())
def test_an_empty_plan_never_passes(empty, record):
    record[0][empty] = type(record[0][empty])()
    if empty in ("jobs", "tests"):
        record[1] |= {"jobs": record[1]["jobs"] if empty == "tests" else [], "tests": []}
    if empty == "faults":
        record[2] = []
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), data=st.data(), spec=st.sampled_from([{}, {"other": True}]))
def test_a_check_must_say_what_it_checks(record, data, spec):
    record[0]["checks"][data.draw(st.sampled_from(sorted(record[0]["checks"])))] = spec
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), kind=st.sampled_from(["jobs", "tests"]), other=names)
def test_a_check_cannot_name_a_job_or_test_outside_the_plan(record, kind, other):
    assume(other not in record[0][kind])
    record[0]["checks"]["build" if kind == "jobs" else "core"] = {kind: [other]}
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), data=st.data(), junk=st.none() | st.integers() | st.just([]) | st.just({}) | st.text(max_size=3))
def test_junk_in_the_evidence_never_passes_or_crashes(record, data, junk):
    rows = [record[3], *record[1]["jobs"], *record[1]["tests"], *record[2], *record[3]["results"]]
    places = [(record, 1), (record, 2), (record, 3)] + [(row, key) for row in rows for key in row]
    place, key = data.draw(st.sampled_from(places))
    # Another name or time of the right type can be valid. Other properties cover those.
    assume(type(junk) is not type(place[key]))
    place[key] = junk
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(record=records(), data=st.data())
def test_the_exit_code_is_zero_only_for_a_pass(record, data):
    data.draw(st.sampled_from(record[1]["tests"]))["status"] = data.draw(st.sampled_from(gate.STATUSES))
    parts = dict(zip(("plan", "executed", "faults", "mutation"), record))
    whole = json.dumps(parts)
    assert gate.main(whole, record[4]) == {"PASS": 0, "FAIL": 1, "INCOMPLETE": 2}[gate.judge(*record)[0]]
    key = data.draw(st.sampled_from(sorted(parts)))
    assert gate.main(json.dumps({name: part for name, part in parts.items() if name != key}), record[4]) == 2
    assert gate.main(whole[:data.draw(st.integers(0, len(whole) - 1))], record[4]) == 2
    assert gate.main(f'{whole[:-1]}, "{key}": {json.dumps(parts[key])}}}', record[4]) == 2


@st.composite
def policies(draw):
    checks = {name: {"tests": draw(some_names)} for name in draw(some_names)}
    policy = {"service": draw(st.text("abcXYZ-", min_size=1)), "policy_version": draw(names), "owner": draw(names),
              "required": {stage: some_of(draw, sorted(checks)) for stage in gate.STAGES}, "checks": checks,
              "jobs": {stage: {"run": {"shards": 1}} for stage in gate.STAGES}, "faults": [], "exclusions": []}
    context = {key: draw(shas) for key in ("base", "head", "revision")}
    context |= {"repo": f"{draw(st.sampled_from(['a', 'b']))}/{policy['service']}", "run": "1", "attempt": "1",
                "stage": draw(st.sampled_from(gate.STAGES)), "created": 1, "today": datetime.date(2000, 1, 1)}
    return policy, context, {source: draw(st.lists(names, unique=True)) for source in ("base", "head")}


@given(made=policies(), mutants=st.integers(0, 99))
def test_a_plan_holds_every_test_of_the_policy_the_base_and_the_change(made, mutants):
    policy, context, listed = made
    plan = planner.build(policy, context, listed, mutants)
    required = policy["required"][context["stage"]]
    expected = {test for name in required for test in policy["checks"][name]["tests"]} | {*listed["base"], *listed["head"]}
    assert set(plan["tests"]) == expected and len(plan["tests"]) == len(expected)
    assert list(plan["checks"]) == required and plan["mutants"] == mutants
    assert {key: plan[key] for key in gate.IDENTITY} == {key: context[key] for key in gate.IDENTITY}


@given(made=policies(), data=st.data())
def test_a_change_cannot_take_a_test_out_of_the_plan(made, data):
    policy, context, listed = made
    whole = set(planner.build(policy, context, listed, 0)["tests"])
    kept = data.draw(st.sets(st.sampled_from(listed["head"]))) if listed["head"] else set()
    fewer = set(planner.build(policy, context, {**listed, "head": sorted(kept)}, 0)["tests"])
    assert {*listed["base"], *kept} <= fewer <= whole
    assert whole - fewer <= set(listed["head"]) - kept


@pytest.mark.parametrize("damage", ["service", "policy_version", "owner", "required", "unknown", "repo", "stage", "repeat",
                                    "mutants", "exclusion"])
@given(made=policies(), name=names)
def test_a_policy_that_does_not_fit_makes_no_plan(damage, made, name):
    policy, context, listed = made
    if damage in ("service", "policy_version", "owner"):
        policy[damage] = " "
    elif damage == "required":
        policy["required"][context["stage"]] = []
    elif damage == "unknown":
        policy["required"][context["stage"]].append(name + "?")
    elif damage == "repo":
        context["repo"] += "x"
    elif damage == "stage":
        context["stage"] = name
    elif damage == "repeat":
        listed["base"] = [name, name]
    elif damage == "exclusion":
        policy["exclusions"] = [{"id": name}]
    with pytest.raises(ValueError):
        planner.build(policy, context, listed, -1 if damage == "mutants" else 0)


@given(record=records(), data=st.data())
def test_a_summary_accounts_for_every_test(record, data):
    ran = record[1]["tests"]
    for row in ran:
        row |= {"status": data.draw(st.sampled_from(gate.STATUSES)), "attempt": data.draw(st.integers(1, 3))}
    removed = data.draw(st.sets(st.sampled_from([row["id"] for row in ran])))
    record[1]["tests"] = [row for row in ran if row["id"] not in removed]
    made = summaries.summarize(record[0], record[1], record[3], *gate.judge(*record))
    assert made["tests"]["missing"] == sorted(removed)
    assert made["tests"]["completed"] + len(removed) == made["tests"]["planned"]
    assert sum(made["tests"].get(key, 0) for key in gate.STATUSES) == len(record[1]["tests"])
    assert made["retried"] == sorted(row["id"] for row in record[1]["tests"] if row["attempt"] != 1)
    assert made["mutation"]["strict"] == gate.scores(record[3]["results"])["strict"]
    assert 0 <= made["seconds"] * 1000 <= record[4] - record[0]["created"]


@given(record=records(), data=st.data())
def test_no_status_can_change_the_totals_of_a_summary(record, data):
    totals = ("planned", "completed", "missing")
    before = summaries.summarize(record[0], record[1], record[3], *gate.judge(*record))["tests"]
    data.draw(st.sampled_from(record[1]["tests"]))["status"] = data.draw(st.sampled_from(totals) | names)
    after = summaries.summarize(record[0], record[1], record[3], *gate.judge(*record))["tests"]
    assert {key: after[key] for key in totals} == {key: before[key] for key in totals}


@given(record=records(), text=st.text("`|\n\r<>[]()a", min_size=1))
def test_text_from_a_change_cannot_leave_its_place_in_the_summary(record, text):
    def shape(value):
        made = summaries.summarize(record[0], record[1], record[3], "FAIL", [value], {value: "FAIL"})
        return [(line.count("|"), line.count("`")) for line in summaries.render(made).splitlines()]

    assert shape(text) == shape("a")


@given(value=st.none() | st.floats(0, 100))
def test_a_shown_percentage_is_never_rounded_up(value):
    shown = summaries.percent(value)
    if value is None:
        assert shown == "none"
    else:
        assert value - 0.1 - 1e-9 <= float(shown[:-1]) <= value + 1e-9
