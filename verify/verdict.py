"""Joins the evidence of every job, judges it and writes the summary. Run it only in a trusted job.

Run it in a folder with plan.json and evidence/, and it writes output/. Each folder in evidence/ is one job's upload and
must hold evidence.json, with `job`, and `tests`, `findings`, `faults` and `mutation` when the job has them.
"""
import datetime
import json
import os
import pathlib
import sys

from gate import EXIT, judge, parse, require
from summary import render, summarize

NO_MUTATION = {"total": None, "chosen": 0, "results": []}


def join(documents):
    """One record of all jobs. A test always counts for the job that uploaded it, whatever the upload says."""
    jobs, tests, findings, faults, mutations = [], [], [], [], []
    for document in documents:
        job = document["job"]
        jobs.append(job)
        tests += [{**row, "job": job["job"], "shard": job["shard"]} for row in document.get("tests", [])]
        findings += document.get("findings", [])
        faults += document.get("faults", [])
        mutations += [document["mutation"]] if "mutation" in document else []
    # Without exactly one mutation report, the number of mutants is unknown, and the validator does not accept that.
    mutation = mutations[0] if len(mutations) == 1 else NO_MUTATION
    return {"jobs": jobs, "tests": tests, "findings": findings}, faults, mutation


def conclude(folder, now, attempt):
    """
    Writes the joined record, summary.json and summary.md, and returns the exit code. `attempt` is the attempt of the
    workflow run that asks. Running only some jobs again would accept a retry, so the plan must be from the same attempt.
    """
    output = folder / "output"
    output.mkdir(parents=True, exist_ok=True)
    result = {"status": "INCOMPLETE"}
    try:
        plan = parse((folder / "plan.json").read_text(encoding="utf8"))
        require(plan["attempt"] == attempt, "only some jobs ran again: run all of them")
        uploads = [upload / "evidence.json" for upload in sorted((folder / "evidence").iterdir())]
        executed, faults, mutation = join([parse(upload.read_text(encoding="utf8")) for upload in uploads])
        for name, document in (("executed", executed), ("faults", faults), ("mutation", mutation)):
            (output / f"{name}.json").write_text(json.dumps(document), encoding="utf8")
        result = summarize(plan, executed, mutation, *judge(plan, executed, faults, mutation, now))
        text = render(result)
    except (ValueError, TypeError, KeyError, AttributeError, OSError, RecursionError) as error:
        result = {"status": "INCOMPLETE", "details": [f"run: {type(error).__name__}: {error}"]}
        text = "## Testing standard: INCOMPLETE\n\nThe plan or the evidence could not be used. The log says why.\n"
    (output / "summary.json").write_text(json.dumps(result, indent=2), encoding="utf8")
    (output / "summary.md").write_text(text, encoding="utf8")
    print(json.dumps(result, indent=2))
    return EXIT[result["status"]]


if __name__ == "__main__":
    here = pathlib.Path.cwd()
    code = conclude(here, int(datetime.datetime.now(datetime.UTC).timestamp() * 1000), os.environ["GITHUB_RUN_ATTEMPT"])
    if "GITHUB_STEP_SUMMARY" in os.environ:
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf8") as page:
            page.write((here / "output" / "summary.md").read_text(encoding="utf8"))
    sys.exit(code)
