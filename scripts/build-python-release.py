#!/usr/bin/env python3
"""Stage and build one Python wheel at the repository version."""

from __future__ import annotations

import argparse
import email
import json
import os
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path, PurePosixPath


ROOT = Path(__file__).resolve().parents[1]
SDK_DISTRIBUTION = "deepseek-harness-sdk"
RUNTIME_PACKAGE = ROOT / "python" / "sdk-runtime"
PLATFORM_MANIFEST = RUNTIME_PACKAGE / "platforms.json"
LAYOUT = runpy.run_path(str(RUNTIME_PACKAGE / "wheel_layout.py"))
RUNTIME_DISTRIBUTIONS = LAYOUT["RUNTIME_DISTRIBUTIONS"]
RUNTIME_DISTRIBUTION = RUNTIME_DISTRIBUTIONS["runtime"]
PAYLOAD_DIRECTORY = LAYOUT["PAYLOAD_DIRECTORY"]
MAX_WHEEL_BYTES = LAYOUT["MAX_WHEEL_BYTES"]
office_sidecar_name = LAYOUT["office_sidecar_name"]
wheel_layout = LAYOUT["wheel_layout"]
validate_payload = LAYOUT["validate_payload"]


def load_platforms(path: Path = PLATFORM_MANIFEST) -> dict[str, tuple[str, str]]:
    """Load the release platform tag and executable pairs from the build manifest."""
    try:
        payload = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"could not read runtime platform manifest from {path}") from error
    if not isinstance(payload, dict) or not payload:
        raise ValueError(f"{path} must contain a non-empty platform object")
    platforms: dict[str, tuple[str, str]] = {}
    for name, raw in payload.items():
        if (
            not isinstance(name, str)
            or not isinstance(raw, dict)
            or set(raw) != {"tag", "executable"}
            or not isinstance(raw["tag"], str)
            or not isinstance(raw["executable"], str)
        ):
            raise ValueError(f"{path} platform entries must contain string tag and executable fields")
        platforms[name] = (raw["tag"], raw["executable"])
    return platforms


PLATFORMS = load_platforms()


def wheel_filename(package: str, version: str, platform: tuple[str, str] | None = None) -> str:
    """Return the expected built filename for one release distribution."""
    distribution = SDK_DISTRIBUTION if package == "sdk" else RUNTIME_DISTRIBUTIONS[package]
    tag = "any" if platform is None else platform[0]
    return f"{distribution.replace('-', '_')}-{version}-py3-none-{tag}.whl"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--package", choices=("sdk", "runtime"))
    mode.add_argument("--check-wheelhouse", type=Path, help="verify the exact release set and its upload sizes")
    parser.add_argument(
        "--tag",
        help="optional python-v<repository-version> release tag; it must match package.json",
    )
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--platform", choices=tuple(PLATFORMS))
    parser.add_argument("--runtime-exe", type=Path)
    args = parser.parse_args()
    version = repository_version()
    validate_release_tag(args.tag, version)
    # Wheels carry the PEP 440 spelling; the tag keeps the repository spelling.
    wheel_version = pep440_version(version)
    if args.check_wheelhouse is not None:
        if args.output_dir is not None or args.runtime_exe is not None:
            parser.error("wheelhouse verification does not build wheels")
        check_wheelhouse(args.check_wheelhouse, wheel_version, args.platform)
        return
    if args.output_dir is None:
        parser.error("wheel builds require --output-dir")
    if args.package == "runtime" and (args.platform is None or args.runtime_exe is None):
        parser.error("runtime builds require --platform and --runtime-exe")
    if args.package == "sdk" and (args.platform is not None or args.runtime_exe is not None):
        parser.error("SDK builds do not accept --platform or --runtime-exe")

    output_dir = args.output_dir.resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    if args.package == "sdk":
        with tempfile.TemporaryDirectory(prefix="dsh-python-release-") as temporary:
            staging = Path(temporary) / "sdk"
            stage_sdk(staging, wheel_version)
            build_wheel(staging, output_dir, "sdk", wheel_version)
        return
    target = args.platform
    platform = PLATFORMS[target]
    executable = args.runtime_exe.resolve()
    if executable.name != platform[1]:
        raise ValueError(f"runtime executable must be named {platform[1]}, got {executable.name}")
    if sys.platform == "darwin" and target.startswith("macos-"):
        subprocess.run([sys.executable, ROOT / "scripts/check-macos-deployment-target.py",
                        "--platform", target, "--sea", executable, executable], check=True)
    layout = wheel_layout(target, platform[1])
    resource_paths = tuple(path.removeprefix(f"{target}/") for paths in layout.values()
                           for path in paths if path.startswith(f"{target}/"))
    resources = executable.parent / target
    validate_payload(resources, resource_paths)
    validate_resources = runpy.run_path(
        str(RUNTIME_PACKAGE / "src" / "deepseek_harness_runtime" / "_resources.py")
    )["validate_resources"]
    validate_resources(resources, target)
    for package, paths in layout.items():
        with tempfile.TemporaryDirectory(prefix="dsh-python-release-") as temporary:
            staging = Path(temporary) / package
            stage_runtime(staging, wheel_version, executable.parent, package, paths)
            build_wheel(staging, output_dir, package, wheel_version, platform)


def build_wheel(staging: Path, output_dir: Path, package: str, version: str,
                platform: tuple[str, str] | None = None) -> None:
    """Build one wheel and validate its upload size and namespace ownership."""
    env = None if platform is None else {
        **os.environ, "DSH_RUNTIME_PLATFORM_TAG": platform[0], "DSH_RUNTIME_WHEEL_PART": package,
    }
    subprocess.run(["uv", "build", "--wheel", "--out-dir", str(output_dir), str(staging)],
                   cwd=ROOT, env=env, check=True)
    wheel = output_dir / wheel_filename(package, version, platform)
    verify_wheel(wheel, package, version, platform)
    print(wheel)


def repository_version(root: Path = ROOT) -> str:
    package_json = root / "package.json"
    try:
        payload = json.loads(package_json.read_text())
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"could not read repository version from {package_json}") from error
    version = payload.get("version") if isinstance(payload, dict) else None
    if not isinstance(version, str) or re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?", version) is None:
        raise ValueError(
            f"{package_json} version must be X.Y.Z with an optional prerelease segment, got {version!r}"
        )
    return version


def pep440_version(version: str) -> str:
    """The Python spelling of a repository version.

    A release candidate is `0.0.1-rc.1` in the repository and `0.0.1rc1` under
    PEP 440. Build backends normalize to the latter, so the wheel filename and
    metadata carry it: comparing them against the repository spelling would
    reject every prerelease build. The CoHarness suffix
    `alpha.N.coharness.M` becomes the public PEP 440 post-release spelling
    `aN.postM`; a local `+coharness.M` version is not suitable for a public
    Python index.
    """
    stable, separator, prerelease = version.partition("-")
    if not separator:
        return stable
    match = re.fullmatch(
        r"(?P<identifier>a|b|c|rc|alpha|beta|pre|preview)\.?"
        r"(?P<number>\d+)"
        r"(?:\.coharness\.(?P<fork_number>\d+))?",
        prerelease,
    )
    if match is None:
        raise ValueError(
            f"prerelease segment {prerelease!r} has no PEP 440 spelling;"
            " use rc.N, alpha.N, beta.N, or alpha.N.coharness.N"
        )
    identifier = {"alpha": "a", "beta": "b", "c": "rc", "pre": "rc", "preview": "rc"}.get(
        match.group("identifier"), match.group("identifier")
    )
    fork_number = match.group("fork_number")
    post = "" if fork_number is None else f".post{fork_number}"
    return f"{stable}{identifier}{match.group('number')}{post}"


def validate_release_tag(tag: str | None, version: str) -> None:
    if tag is None:
        return
    expected = f"python-v{version}"
    if tag != expected:
        raise ValueError(
            f"release tag must match repository version: expected {expected!r}, got {tag!r}"
        )


def copy_package(source: Path, destination: Path) -> None:
    generated_parent = source / "src" / "deepseek_harness_runtime"
    ignore_files = shutil.ignore_patterns(
        ".venv", ".pytest_cache", "__pycache__", "*.pyc", "dist", "node_modules",
    )

    def ignore(directory: str, names: list[str]) -> set[str]:
        ignored = ignore_files(directory, names)
        if Path(directory) == generated_parent:
            ignored.update(("runtime", PAYLOAD_DIRECTORY))
        return ignored

    shutil.copytree(
        source,
        destination,
        ignore=ignore,
    )


def rewrite_version(pyproject: Path, version: str) -> None:
    text, count = re.subn(
        r'^version = "[^"]+"$',
        f'version = "{version}"',
        pyproject.read_text(),
        count=1,
        flags=re.MULTILINE,
    )
    if count != 1:
        raise RuntimeError(f"could not rewrite version in {pyproject}")
    pyproject.write_text(text)


def stage_license_files(destination: Path, *, include_notices: bool) -> None:
    """Copy legal files and declare them as wheel license payloads."""
    shutil.copy2(ROOT / "LICENSE", destination / "LICENSE")
    shutil.copy2(ROOT / "NOTICE", destination / "NOTICE")
    license_files = '["LICENSE", "NOTICE"]'
    if include_notices:
        shutil.copy2(ROOT / "THIRD_PARTY_NOTICES.md", destination / "THIRD_PARTY_NOTICES.md")
        license_files = '["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]'
    pyproject = destination / "pyproject.toml"
    text, count = re.subn(
        r'^(license = "[^"]+")$',
        rf"\1\nlicense-files = {license_files}",
        pyproject.read_text(),
        count=1,
        flags=re.MULTILINE,
    )
    if count != 1:
        raise RuntimeError(f"could not declare license files in {pyproject}")
    pyproject.write_text(text)


def stage_sdk(destination: Path, version: str) -> None:
    copy_package(ROOT / "python" / "sdk", destination)
    stage_license_files(destination, include_notices=False)
    pyproject = destination / "pyproject.toml"
    rewrite_version(pyproject, version)
    text, count = re.subn(
        r'"deepseek-harness-runtime-bin==[^"]+"',
        f'"deepseek-harness-runtime-bin=={version}"',
        pyproject.read_text(),
        count=1,
    )
    if count != 1:
        raise RuntimeError("SDK must contain exactly one runtime dependency pin")
    pyproject.write_text(text)


def stage_runtime(destination: Path, version: str, source: Path, package: str, paths: tuple[str, ...]) -> None:
    """Stage the files owned by one platform distribution."""
    copy_package(RUNTIME_PACKAGE, destination)
    stage_license_files(destination, include_notices=True)
    pyproject = destination / "pyproject.toml"
    rewrite_version(pyproject, version)
    module = destination / "src" / "deepseek_harness_runtime"
    text = pyproject.read_text()
    if package == "runtime":
        requirements = json.dumps(runtime_requirements(version))
        text = text.replace(f'version = "{version}"\n', f'version = "{version}"\ndependencies = {requirements}\n', 1)
    else:
        for item in module.iterdir():
            item.unlink()
        text = text.replace(f'name = "{RUNTIME_DISTRIBUTION}"', f'name = "{RUNTIME_DISTRIBUTIONS[package]}"', 1)
        text = text.replace('[project.scripts]\ndsh = "deepseek_harness_runtime:main"\n\n', "", 1)
    pyproject.write_text(text)
    for path in paths:
        item = source / path
        output = module / PAYLOAD_DIRECTORY / path
        output.parent.mkdir(parents=True, exist_ok=True)
        if item.is_dir():
            shutil.copytree(item, output)
        else:
            shutil.copy2(item, output)


def runtime_requirements(version: str) -> list[str]:
    """Return the executable wheel's exact companion pins."""
    return [f"{name}=={version}" for package, name in RUNTIME_DISTRIBUTIONS.items() if package != "runtime"]


def verify_office_payload(archive: zipfile.ZipFile, office_modules: str, platform_tag: str) -> None:
    """Check packaged engine assets and native helper executable permissions."""
    names = set(archive.namelist())
    adapter = f"{office_modules}/@deepseek-ai/libreoffice-kit/package.json"
    if adapter not in names:
        raise RuntimeError("Office dependency is missing: libreoffice-kit")
    engines = f"{office_modules}/@deepseek-ai"
    target = next(name for name, value in PLATFORMS.items() if value[0] == platform_tag)
    native_target = target.replace("win-", "win32-").replace("macos-", "darwin-")
    # Linux distribution targets are glibc builds; Kit 0.2.x publishes its Linux engines
    # only with a -glibc suffix and no longer ships a WASM fallback engine.
    if native_target.startswith("linux-"):
        native_target = f"{native_target}-glibc"
    declared = json.loads(archive.read(adapter)).get("optionalDependencies", {})
    selected = native_target
    if f"@deepseek-ai/libreoffice-kit-{selected}" not in declared:
        raise RuntimeError(f"Office engine is not declared for {platform_tag}: libreoffice-kit-{selected}")
    for required in (f"libreoffice-kit-{selected}/prebuilds.json",):
        if f"{engines}/{required}" not in names:
            raise RuntimeError(f"Office dependency is missing: {required}")
    manifests = (
        name for name in names
        if name.startswith(f"{engines}/libreoffice-kit-")
        and name.endswith("/prebuilds.json")
        and name.count("/") == engines.count("/") + 2
    )
    for manifest_path in manifests:
        if manifest_path != f"{engines}/libreoffice-kit-{selected}/prebuilds.json":
            raise RuntimeError(f"Unexpected Office engine for {platform_tag}: {manifest_path}")
        manifest = json.loads(archive.read(manifest_path))
        engine = manifest["engine"]
        native = engine["kind"] == "native"
        fields = ("executable",) if native else ("loader", "wasm", "data", "metadata")
        for field in fields:
            asset = f"{manifest_path.rsplit('/', 1)[0]}/{engine[field]}"
            if asset not in names:
                raise RuntimeError(f"Office engine asset is missing: {asset}")
            mode = archive.getinfo(asset).external_attr >> 16
            if native and platform_tag != "win_amd64" and mode & stat.S_IXUSR == 0:
                raise RuntimeError(f"Office helper lost its executable bit: {asset}")


def verify_wheel(
    wheel: Path,
    package: str,
    version: str,
    platform: tuple[str, str] | None,
) -> None:
    size = wheel.stat().st_size
    if size >= MAX_WHEEL_BYTES:
        raise RuntimeError(f"{wheel.name} is {size} bytes, expected fewer than {MAX_WHEEL_BYTES}")
    expected_tag = "py3-none-any" if platform is None else f"py3-none-{platform[0]}"
    expected_distribution = SDK_DISTRIBUTION if package == "sdk" else RUNTIME_DISTRIBUTIONS[package]
    dist_info = f"{expected_distribution.replace('-', '_')}-{version}.dist-info"
    with zipfile.ZipFile(wheel) as archive:
        wheel_metadata_path = f"{dist_info}/WHEEL"
        metadata_path = f"{dist_info}/METADATA"
        wheel_metadata = email.message_from_bytes(archive.read(wheel_metadata_path))
        metadata = email.message_from_bytes(archive.read(metadata_path))
        if wheel_metadata.get_all("Tag") != [expected_tag]:
            raise RuntimeError(f"{wheel} has wrong WHEEL tags: {wheel_metadata.get_all('Tag')}")
        if metadata.get("Version") != version:
            raise RuntimeError(f"{wheel} has version {metadata.get('Version')}, expected {version}")
        if metadata.get("Name") != expected_distribution:
            raise RuntimeError(
                f"{wheel} has distribution name {metadata.get('Name')}, expected {expected_distribution}"
            )
        if metadata.get("License-Expression") != "Apache-2.0":
            raise RuntimeError(
                f"{wheel} has license expression {metadata.get('License-Expression')}, expected Apache-2.0"
            )
        expected_license_files = ["LICENSE", "NOTICE"] if package == "sdk" else ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]
        license_files = [Path(name).name for name in metadata.get_all("License-File") or []]
        if license_files != expected_license_files:
            raise RuntimeError(
                f"{wheel} has license files {license_files}, expected {expected_license_files}"
            )
        prefix = f"deepseek_harness_runtime/{PAYLOAD_DIRECTORY}/"
        files = [info.filename for info in archive.infolist() if not info.is_dir()]
        if any(name.startswith("deepseek_harness_runtime/runtime/") for name in files):
            raise RuntimeError(f"{wheel.name} includes files from the legacy Runtime payload directory")
        payload = [name.removeprefix(prefix) for name in files if name.startswith(prefix)]
        requirements = metadata.get_all("Requires-Dist") or []
        if package != "sdk":
            assert platform is not None
            target = next(name for name, value in PLATFORMS.items() if value == platform)
            roots = [PurePosixPath(path) for path in wheel_layout(target, platform[1])[package]]
            found = set()
            for name in payload:
                path = PurePosixPath(name)
                owners = [root for root in roots if path.is_relative_to(root)]
                if len(owners) != 1 or ".." in path.parts:
                    raise RuntimeError(f"{wheel.name} contains an unowned runtime file: {name}")
                found.add(owners[0])
                if len(path.parts) == 1 and platform[0] != "win_amd64":
                    mode = archive.getinfo(f"{prefix}{name}").external_attr >> 16
                    if mode & stat.S_IXUSR == 0:
                        raise RuntimeError(f"{wheel} runtime executable lost its executable bit: {name}")
            if found != set(roots):
                raise RuntimeError(f"{wheel.name} is missing runtime payload roots: {set(roots) - found}")
            if package == "office":
                verify_office_payload(archive, f"{prefix}{office_sidecar_name(platform[1])}/node_modules", platform[0])
            expected_requirements = runtime_requirements(version) if package == "runtime" else []
            if sorted(requirements) != sorted(expected_requirements):
                raise RuntimeError(f"{wheel.name} must require {expected_requirements}, found {requirements}")
            if package != "runtime" and any(not name.startswith((prefix, f"{dist_info}/")) for name in files):
                raise RuntimeError(f"{wheel.name} contains files owned by another distribution")
        else:
            if payload:
                raise RuntimeError("SDK wheel unexpectedly contains runtime files")
            expected_requirement = f"{RUNTIME_DISTRIBUTION}=={version}"
            if expected_requirement not in requirements:
                raise RuntimeError(f"{wheel} does not pin {expected_requirement}; found {requirements}")


def check_wheelhouse(directory: Path, version: str, target: str | None) -> None:
    """Require every release wheel for the selected platform or the complete public set."""
    platforms = PLATFORMS.values() if target is None else (PLATFORMS[target],)
    expected = {
        wheel_filename(package, version, platform): (package, platform)
        for platform in platforms for package in RUNTIME_DISTRIBUTIONS
    }
    if target is None:
        expected[wheel_filename("sdk", version)] = ("sdk", None)
    actual = {wheel.name for wheel in directory.glob("*.whl")}
    if actual != expected.keys():
        raise RuntimeError(f"wheelhouse mismatch: missing {sorted(expected.keys() - actual)},"
                           f" unexpected {sorted(actual - expected.keys())}")
    for filename, (package, platform) in expected.items():
        verify_wheel(directory / filename, package, version, platform)


if __name__ == "__main__":
    main()
