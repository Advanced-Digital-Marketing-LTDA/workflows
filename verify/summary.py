"""One summary per tested commit. It holds IDs, counts and scores, and no output of the tests."""
from collections import Counter

from gate import scores


def summarize(plan, executed, mutation, status, details, checks):
    ran = Counter(row["status"] for row in executed["tests"])
    names = {row["id"] for row in executed["tests"]}
    return {
        **{key: plan[key] for key in ("service", "repo", "run", "attempt", "base", "head", "revision", "stage", "policy_version")},
        "status": status, "checks": checks, "details": details,
        "tests": {**{key: ran[key] for key in sorted(ran)}, "planned": len(plan["tests"]),
                  "completed": len(names & set(plan["tests"])), "missing": sorted(set(plan["tests"]) - names)},
        "retried": sorted({row["id"] for row in executed["tests"] if row["attempt"] != 1}),
        "mutation": {"planned": plan["mutants"], "found": mutation["total"], "tested": mutation["chosen"], **scores(mutation["results"])},
        "seconds": (max((job["finished"] for job in executed["jobs"]), default=plan["created"]) - plan["created"]) // 1000,
    }


def percent(value):
    return "none" if value is None else f"{int(value * 10) / 10}%"


def clean(value):
    """Text from a pull request, unable to add rows, links or HTML to the page."""
    return str(value).replace("`", "'").replace("|", "/").replace("\n", " ").replace("\r", " ")


def render(summary):
    mutation, tests = summary["mutation"], summary["tests"]
    lines = [
        f"## Testing standard: {summary['status']}", "",
        f"Commit `{clean(summary['revision'])}`, policy {clean(summary['policy_version'])}, {summary['seconds']} s", "",
        "| Check | Result |", "|---|---|",
        *(f"| `{clean(name)}` | {result} |" for name, result in summary["checks"].items()), "",
        f"Tests: {tests['completed']} of {tests['planned']} planned ran.",
    ]
    if mutation["found"] is not None:
        lines += [
            f"Mutants on new code: {mutation['tested']} of {mutation['found']} tested. Official score {percent(mutation['official'])}, "
            f"strict score {percent(mutation['strict'])}. Timeouts {mutation['timeouts']}, build errors {mutation['build_errors']}, "
            f"invalid {mutation['invalid']}.",
        ]
    if summary["details"]:
        lines += ["", "### What is wrong", "", *(f"- `{clean(detail)}`" for detail in summary["details"])]
    return "\n".join(lines) + "\n"
