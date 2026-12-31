"""Properties of a check that names its tests, in a plan that does not check the inventory: only a whole answer passes."""
import gate
import pytest
from hypothesis import given
from hypothesis import strategies as st
from test_gate import DAY, day, exclusion, records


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


@given(made=required(), status=st.sampled_from(gate.STATUSES), offset=st.integers(-400, 400))
def test_an_exclusion_covers_only_a_skip(made, status, offset):
    """An exclusion in force turns a skip into a pass when another test is left, and changes no other status."""
    record, row = made
    row["status"] = status
    before = gate.judge(*record)[0]
    record[0]["exclusions"] = [exclusion(row["id"], day(record[4], offset))]
    after = gate.judge(*record)[0]
    if offset < 0:
        assert after == before
    elif len(record[0]["tests"]) == 1:
        assert after == "INCOMPLETE"
    else:
        assert after == ("PASS" if status == "skip" else before)


@given(made=required(), excluded=st.booleans())
def test_a_repeated_required_test_never_passes(made, excluded):
    record, row = made
    record[1]["tests"].append(dict(row))
    if excluded:
        record[0]["exclusions"] = [exclusion(row["id"], day(record[4], 1))]
    assert gate.judge(*record)[0] == "INCOMPLETE"
