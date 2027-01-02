"""Verify the relationship between the two assembled manifests and the three detached rescue archives."""
import hashlib
import json
import os
from pathlib import Path
import shutil


def require(ok, message):
    if not ok:
        raise ValueError(message)


def verify(temp):
    reports = temp / "reports"
    targets = {"linux-x64", "darwin-arm64", "win32-x64"}
    expected = {
        "primary": ("fd29b473efc9965aaf9b61b9e34ed140f389fadd", "0.4.0-rc.17602"),
        "reserve": ("9fb1aae3cb569cbc8f46f9699ccbad74b3565a97", "0.4.0-rc.17601"),
    }
    ids = set()
    migrations = []
    for slot, (commit, version) in expected.items():
        packages = json.loads((reports / (slot + ".json")).read_bytes())["packages"]
        require(len(packages) == 3, "missing platform")
        seen = set()
        for package in packages:
            build = package["build"]
            target = build["platform"] + "-" + build["arch"]
            require(target in targets and target not in seen, "wrong or duplicate platform")
            seen.add(target)
            require((build["commit"], build["version"]) == (commit, version), "wrong candidate")
            require(build["workflowRun"] == "53258993664", "wrong workflow")
            require(build["releaseId"] not in ids, "duplicate package")
            ids.add(build["releaseId"])
            history = build["migrations"]
            require(history["governance"]["latest"] == 176 and history["nodeContent"]["latest"] == 20, "wrong database")
            migrations.append(history)
            if slot == "reserve":
                continue
            root = temp / "inputs" / ("rescue-" + target)
            receipt = json.loads((root / "rescue.json").read_bytes())
            require(receipt["build"] == build and receipt["count"] > 0, "rescue origin mismatch")
            require(receipt["rescueRun"] == os.environ["GITHUB_RUN_ID"], "wrong rescue run")
            require(receipt["rescueCommit"] == os.environ["GITHUB_SHA"], "wrong rescue driver")
            require(receipt["primaryArchive"] == package["archive"], "wrong parent archive")
            filename = build["releaseId"] + "-rescue.tar.gz"
            require(set(p.name for p in root.iterdir()) == {filename, "rescue.json"}, "unexpected rescue artifact")
            archive = root / filename
            with archive.open("rb") as stream:
                sha = hashlib.file_digest(stream, "sha256").hexdigest()
            require(receipt["archive"] == {"file": filename, "bytes": archive.stat().st_size, "sha256": sha}, "rescue archive mismatch")
            shutil.copyfile(root / "rescue.json", reports / (target + ".json"))
    require(len(ids) == 6 and all(item == migrations[0] for item in migrations), "divergent migration history")
    print("Verified 6 candidates and 3 rescue archives. No release registration.")


if __name__ == "__main__":
    verify(Path(os.environ["RUNNER_TEMP"]))
