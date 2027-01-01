"""Properties of a check that names its tests, in a plan that does not check the inventory: only a whole answer passes."""
import gate
import pytest
from hypothesis import given
from hypothesis import strategies as st
from test_gate import DAY, records


@st.composite
def required(draw):
    """A record whose check names every test, without an inventory check, and one of its test rows."""
    record = draw(records(faults=False))
    del record[0]["checks"]["inventory"]
    record[0]["checks"]["core"]["tests"] = list(record[0]["tests"])
    return record, draw(st.sampled_from(record[1]["tests"]))


not_the_first = st.integers(-1, 9).filter(lambda attempt: attempt != 1) | st.sampled_from([True, 1.0, "1", None])


@given(made=required(), attempt=not_the_first)
def test_only_the_first_attempt_passes(made, attempt):
    record, row = made
    assert gate.judge(*record)[0] == "PASS"
    row["attempt"] = attempt
    assert gate.judge(*record)[0] == "INCOMPLETE"


@pytest.mark.parametrize("key,shift", [("started", -1), ("finished", 1)])
@given(made=required(), by=st.integers(1, 400 * DAY))
def test_a_required_test_outside_its_job_never_passes(key, shift, made, by):
    record, row = made
    job = next(job for job in record[1]["jobs"] if (job["job"], job["shard"]) == (row["job"], row["shard"]))
    row[key] = job[key] + shift * by
    assert gate.judge(*record)[0] == "INCOMPLETE"


@given(made=required(), status=st.sampled_from(gate.STATUSES))
def test_only_a_pass_satisfies_a_required_test(made, status):
    record, row = made
    row["status"] = status
    assert gate.judge(*record)[0] == ("PASS" if status == "pass" else "FAIL" if status == "fail" else "INCOMPLETE")


@given(made=required(), repeat=st.booleans())
def test_a_required_test_that_did_not_run_once_never_passes(made, repeat):
    record, row = made
    if repeat:
        record[1]["tests"].append(dict(row))
    else:
        record[1]["tests"].remove(row)
    assert gate.judge(*record)[0] == "INCOMPLETE"
