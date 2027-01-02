"""Builds plan.json from the approved policy, before any result is read. Run it only in a trusted job.

Usage: plan.py, in a folder with policy.json, context.json and listed/base.json and listed/head.json. It writes plan.json,
and the shards of every job to GITHUB_OUTPUT.
"""
import json
import os
import pathlib
import time

from gate import STAGES, number, parse, require, text, unique


def build(policy, context, listed, mutants):
    """
    context: repo, run, attempt, base, head, revision, stage and created.
    listed: the test IDs of the base branch and of the change, each as its runner lists them.
    mutants: how many mutants the new code has.
    """
    stage = context["stage"]
    require(stage in STAGES, "unknown stage")
    for key in ("service", "policy_version", "owner"):
        require(text(policy.get(key)), f"the policy has no {key}")
    require(context["repo"].rsplit("/", 1)[-1].lower() == policy["service"].lower(), "the policy is for another repository")
    required = unique(policy["required"][stage], "required checks")
    require(required, "the policy requires no check at this stage")
    require(required <= set(policy["checks"]), f"checks without a definition: {', '.join(sorted(required - set(policy['checks'])))}")
    checks = {name: policy["checks"][name] for name in policy["required"][stage]}
    require("exclusions" not in policy, "nothing can be excluded from the checks")
    require(number(mutants), "the number of mutants is unknown")
    tests = set()
    for name, spec in checks.items():
        tests |= unique(spec.get("tests", []), f"tests of {name}")
    for source in ("base", "head"):
        tests |= unique(listed[source], f"tests of the {source}")
    return {
        "service": policy["service"], "policy_version": policy["policy_version"], "stage": stage,
        **{key: context[key] for key in ("repo", "run", "attempt", "base", "head", "revision", "created")},
        "jobs": policy["jobs"][stage], "checks": checks, "tests": sorted(tests),
        "faults": [{key: fault[key] for key in ("id", "tests", "patch")} for fault in policy["faults"]],
        "mutants": mutants,
    }


def shards(plan):
    """Every shard of every job, as the matrix of the jobs that run them."""
    return [{"job": name, "shard": shard} for name, job in plan["jobs"].items() for shard in range(1, job["shards"] + 1)]


def write(folder, created):
    """Writes plan.json and returns it."""
    policy, context, base, head = (parse((folder / name).read_text(encoding="utf8"))
                                   for name in ("policy.json", "context.json", "listed/base.json", "listed/head.json"))
    planned = [policy["checks"][name] for name in policy["required"][context["stage"]] if name in policy["checks"]]
    require(not any("mutation" in spec for spec in planned), "the mutants on new code cannot be counted yet")
    plan = build(policy, {**context, "created": created}, {"base": base, "head": head}, 0)
    (folder / "plan.json").write_text(json.dumps(plan), encoding="utf8")
    return plan


if __name__ == "__main__":
    made = write(pathlib.Path.cwd(), time.time_ns() // 1_000_000)
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as output:
        output.write(f"shards={json.dumps(shards(made))}\n")
