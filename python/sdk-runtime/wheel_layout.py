"""File ownership for the same-version Runtime wheels."""

from pathlib import Path


RUNTIME_DISTRIBUTIONS = {
    "runtime": "deepseek-harness-runtime-bin",
    "office": "deepseek-harness-runtime-office",
    "tools": "deepseek-harness-runtime-tools",
    "python": "deepseek-harness-runtime-python",
}
PAYLOAD_DIRECTORY = "payload"
MAX_WHEEL_BYTES = 100_000_000


def runtime_filenames(executable: str) -> tuple[str, ...]:
    """Return the executable and the adjacent native command files."""
    if executable.endswith(".exe"):
        return executable, f"{executable.removesuffix('.exe')}-rg.exe"
    names = executable, f"{executable}-rg"
    return (*names, f"{executable}-spawn-helper") if "-macos-" in executable else names


def office_sidecar_name(executable: str) -> str:
    """Return the directory basename used by the executable to load Office packages."""
    return f"{executable.removesuffix('.exe')}-office"


def wheel_layout(target: str, executable: str) -> dict[str, tuple[str, ...]]:
    """Assign every native payload root to the wheel that owns its files."""
    return {
        "runtime": (executable,),
        "office": (office_sidecar_name(executable),),
        "tools": (
            *runtime_filenames(executable)[1:],
            f"{target}/office-skills",
            f"{target}/primary-runtime/runtime.json",
            f"{target}/primary-runtime/dependencies/node",
            f"{target}/primary-runtime/dependencies/pnpm",
        ),
        "python": (f"{target}/primary-runtime/dependencies/python",),
    }


def validate_payload(root: Path, expected: tuple[str, ...]) -> None:
    """Check that each payload path exists and every included file has one owner."""
    paths = [Path(path) for path in expected]
    for path in paths:
        if not (root / path).exists():
            raise FileNotFoundError(f"runtime payload is missing {root / path}")
    for item in root.rglob("*"):
        relative = item.relative_to(root)
        owners = sum(relative.is_relative_to(path) for path in paths)
        if owners == 1 or owners == 0 and item.is_dir() and any(path.is_relative_to(relative) for path in paths):
            continue
        raise ValueError(f"runtime payload has ambiguous or missing ownership for {item}")
