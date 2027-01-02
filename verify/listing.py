"""Lists the tests of one commit without running them, in the folder of its code. Python 3.12+, no packages.

Usage: listing.py <policy.json> <listed.json>. The policy's `list` has `commands` ({name, run}) and `reports`
({kind, path}). It stops when a command fails or a report cannot be read, so no test is missing from the list in silence.
"""
import json
import pathlib
import sys

from collect import LISTS, shell
from gate import parse, require


def listing(how, root):
    """The ID of every test that the code in root has."""
    for source in how["reports"]:
        (root / source["path"]).unlink(missing_ok=True)
    for command in how["commands"]:
        require(shell(command, root, {})["code"] == 0, f"{command['name']} failed")
    return [name for source in how["reports"]
            for name in LISTS[source["kind"]](parse((root / source["path"]).read_text(encoding="utf8")), root)]


if __name__ == "__main__":
    policy, output = map(pathlib.Path, sys.argv[1:])
    found = listing(parse(policy.read_text(encoding="utf8"))["list"], pathlib.Path.cwd().resolve())
    output.write_text(json.dumps(found), encoding="utf8")
