"""Properties of the verdict over generated uploads: only a whole set of undamaged uploads passes."""
import copy
import json
import pathlib
import subprocess
import sys
import tempfile

import gate
import pytest
import verdict
from hypothesis import assume, given, settings
from hypothesis import strategies as st
from test_gate import names, records


def uploads(draw, record):
    """The record as its jobs would upload it."""
    _, executed, faults, mutation, _ = record
    made = []
    for job in executed["jobs"]:
        own = [{key: value for key, value in row.items() if key not in ("job", "shard")} for row in executed["tests"]
               if (row["job"], row["shard"]) == (job["job"], job["shard"])]
        made.append({"job": job, "tests": own})
    draw(st.sampled_from(made))["mutation"] = mutation
    for fault in faults:
        draw(st.sampled_from(made)).setdefault("faults", []).append(fault)
    return made


def fill(folder, record, texts):
    """Puts the plan and these evidence.json texts in the folder. None stands for an upload without the file."""
    (folder / "plan.json").write_text(json.dumps(record[0]), encoding="utf8")
    (folder / "evidence").mkdir()
    for at, text in enumerate(texts):
        (folder / "evidence" / str(at)).mkdir()
        if text is not None:
            (folder / "evidence" / str(at) / "evidence.json").write_text(text, encoding="utf8")
    return folder


def conclude(record, texts):
    """The exit code and summary for these evidence.json texts."""
    with tempfile.TemporaryDirectory() as name:
        folder = fill(pathlib.Path(name), record, texts)
        code = verdict.conclude(folder, record[4], record[0]["attempt"])
        return code, json.loads((folder / "output" / "summary.json").read_text(encoding="utf8"))


@given(record=records(), data=st.data())
def test_whole_uploads_pass_in_any_order(record, data):
    texts = data.draw(st.permutations([json.dumps(upload) for upload in uploads(data.draw, record)]))
    code, made = conclude(record, texts)
    assert (code, made["status"]) == (0, "PASS")
    assert made["tests"]["completed"] == made["tests"]["planned"]


@pytest.mark.parametrize("damage", ["removed", "repeated", "without a file", "cut short", "a repeated key", "not a record"])
@given(record=records(), data=st.data())
def test_a_damaged_upload_never_passes(damage, record, data):
    texts = [json.dumps(upload) for upload in uploads(data.draw, record)]
    at = data.draw(st.integers(0, len(texts) - 1))
    if damage == "removed":
        del texts[at]
    elif damage == "repeated":
        texts.append(texts[at])
    elif damage == "without a file":
        texts[at] = None
    elif damage == "cut short":
        texts[at] = texts[at][:data.draw(st.integers(0, len(texts[at]) - 1))]
    elif damage == "a repeated key":
        texts[at] = texts[at][:-1] + ', "job": {}}'
    else:
        texts[at] = json.dumps(data.draw(st.sampled_from([None, 1, "x", [], {}, {"job": None}, {"job": {}}])))
    code, made = conclude(record, texts)
    assert (code, made["status"]) == (2, "INCOMPLETE")


@given(record=records(), data=st.data())
def test_exactly_one_mutation_report_counts(record, data):
    made = uploads(data.draw, record)
    owner = next(upload for upload in made if "mutation" in upload)
    if data.draw(st.booleans()):
        del owner["mutation"]
    else:
        others = [upload for upload in made if upload is not owner]
        assume(others)
        data.draw(st.sampled_from(others))["mutation"] = copy.deepcopy(owner["mutation"])
    assert conclude(record, map(json.dumps, made))[0] == 2


@given(record=records(), data=st.data(), claimed=names, shard=st.integers(-3, 9))
def test_an_upload_cannot_speak_for_another_job(record, data, claimed, shard):
    made = uploads(data.draw, record)
    for upload in made:
        for row in upload["tests"]:
            row |= {"job": claimed, "shard": shard}
    joined = verdict.join(made)[0]
    owners = {row["id"]: (row["job"], row["shard"]) for row in record[1]["tests"]}
    assert {row["id"]: (row["job"], row["shard"]) for row in joined["tests"]} == owners


@given(record=records(), data=st.data(), status=st.sampled_from(gate.STATUSES))
def test_the_verdict_agrees_with_the_validator(record, data, status):
    data.draw(st.sampled_from(record[1]["tests"]))["status"] = status
    code, made = conclude(record, map(json.dumps, uploads(data.draw, record)))
    assert made["status"] == gate.judge(*record)[0]
    assert code == gate.EXIT[made["status"]]


def command(record, texts, before):
    """Runs the command as a job does, and returns its exit code and status after checking what it published."""
    with tempfile.TemporaryDirectory() as name:
        folder = fill(pathlib.Path(name), record, texts)
        page = folder / "page.md"
        page.write_text(before, encoding="utf8")
        done = subprocess.run([sys.executable, "-B", verdict.__file__], cwd=folder,
                              env={"GITHUB_STEP_SUMMARY": str(page), "GITHUB_RUN_ATTEMPT": record[0]["attempt"]}, capture_output=True)
        made = json.loads((folder / "output" / "summary.json").read_text(encoding="utf8"))
        text = (folder / "output" / "summary.md").read_text(encoding="utf8")
        assert page.read_text(encoding="utf8") == before + text
        assert made["status"] in text
        assert done.returncode == gate.EXIT[made["status"]]
        return done.returncode, made["status"]


@settings(max_examples=25)
@given(record=records(), data=st.data(), before=st.text("abc\n"))
def test_the_command_passes_whole_evidence_and_stops_when_any_is_lost(record, data, before):
    texts = [json.dumps(upload) for upload in uploads(data.draw, record)]
    lost = data.draw(st.sets(st.integers(0, len(texts) - 1), min_size=1))
    assert command(record, texts, before) == (gate.EXIT["PASS"], "PASS")
    kept = [None if at in lost else text for at, text in enumerate(texts)]
    assert command(record, kept, before) == (gate.EXIT["INCOMPLETE"], "INCOMPLETE")
