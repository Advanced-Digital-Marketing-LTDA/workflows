"""Builds plan.json from the approved policy, before any result is read. Run it only in a trusted job."""
from gate import STAGES, active, number, require, text, unique


def build(policy, context, listed, mutants):
    """
    context: repo, run, attempt, base, head, revision, stage, created and today.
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
    active(policy["exclusions"], context["today"])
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
        "mutants": mutants, "exclusions": policy["exclusions"],
    }
