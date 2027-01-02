"""Finds the commits that a pull request check is about, before any of its code is fetched. Run it only in a trusted job.

Usage: context.py <policies> <output folder>, with GITHUB_TOKEN and the variables that GitHub sets for an event
pull_request_target. It writes context.json and the repository's policy.json, and the commits, the folder of the code and
its Node.js version to GITHUB_OUTPUT.
"""
import json
import os
import pathlib
import shutil
import sys
import time
import urllib.request

from gate import parse, require, text

TRIES, PAUSE = 20, 6


def same_repository(event):
    """Refuses a fork: this check runs with the trust of the base repository, which the code of a fork must not get."""
    head = event["pull_request"]["head"]["repo"]
    require(head is not None and head["id"] == event["repository"]["id"],
            "a pull request from a fork is not checked: push its branch to this repository")


def merged(head, ask, pause):
    """
    The commit that merges this head into the base branch as it is now, and the base commit. GitHub makes it some time
    after each push, and keeps an old one when a conflict appears. `ask` returns the pull request as it is now:
    `mergeable`, which is None while GitHub is still working, and the merge commit's `sha`, its `parents` and the `tip` of
    the base branch.
    """
    for _ in range(TRIES):
        now = ask()
        require(now["mergeable"] is not False, "the pull request has conflicts: resolve them first")
        if now["mergeable"] and now["parents"] == [now["tip"], head]:
            return now["sha"], now["tip"]
        pause()
    raise ValueError("GitHub has no merge commit yet for the last push and the base branch as it is now: run all jobs again")


def get(path):
    request = urllib.request.Request(f"{os.environ['GITHUB_API_URL']}/repos/{os.environ['GITHUB_REPOSITORY']}/{path}",
                                     headers={"Accept": "application/vnd.github+json",
                                              "Authorization": f"Bearer {os.environ['GITHUB_TOKEN']}"})
    with urllib.request.urlopen(request, timeout=30) as answer:
        return json.load(answer)


def merge_commit(number):
    """Asking for the pull request also makes GitHub renew an outdated merge commit."""
    pull = get(f"pulls/{number}")
    found = {"mergeable": pull["mergeable"], "sha": pull["merge_commit_sha"]}
    if not pull["mergeable"]:
        return found
    parents = [parent["sha"] for parent in get(f"git/commits/{found['sha']}")["parents"]]
    return {**found, "parents": parents, "tip": get(f"git/ref/heads/{pull['base']['ref']}")["object"]["sha"]}


def main(policies, output):
    event = parse(pathlib.Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf8"))
    require(os.environ["GITHUB_EVENT_NAME"] == "pull_request_target", "only the event pull_request_target is checked")
    same_repository(event)
    source = policies / event["repository"]["name"] / "policy.json"
    require(source.is_file(), f"there is no policy for {event['repository']['name']}")
    policy = parse(source.read_text(encoding="utf8"))
    require(text(policy["folder"]) and text(policy["node"]), "the policy has no folder or no Node.js version")
    pull = event["pull_request"]
    head = pull["head"]["sha"]
    revision, base = merged(head, lambda: merge_commit(pull["number"]), lambda: time.sleep(PAUSE))
    context = {"repo": os.environ["GITHUB_REPOSITORY"], "run": os.environ["GITHUB_RUN_ID"],
               "attempt": os.environ["GITHUB_RUN_ATTEMPT"], "base": base, "head": head, "revision": revision, "stage": "pr"}
    output.mkdir()
    shutil.copy(source, output / "policy.json")
    (output / "context.json").write_text(json.dumps(context), encoding="utf8")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as page:
        page.writelines(f"{key}={value}\n" for key, value in
                        {"base": base, "revision": revision, "folder": policy["folder"], "node": policy["node"]}.items())


if __name__ == "__main__":
    main(*map(pathlib.Path, sys.argv[1:]))
