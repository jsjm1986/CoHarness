"""Working directories owned by the installed runtime smoke tests."""

from __future__ import annotations

import shutil
import sys
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def runtime_workspace(*, prefix: str) -> Iterator[Path]:
    """Remove the working directory once the runtime and its process handles have closed."""
    if sys.platform != "win32":
        with tempfile.TemporaryDirectory(prefix=prefix) as temporary:
            yield Path(temporary).resolve()
        return

    # Windows can briefly retain the shell's cwd or the Office executable after exit.
    # Python 3.10 TemporaryDirectory recursively retries a locked directory on its own.
    root = Path(tempfile.mkdtemp(prefix=prefix))
    try:
        yield root.resolve()
    finally:
        deadline = time.monotonic() + 30
        while True:
            try:
                shutil.rmtree(root)
                break
            except (PermissionError, NotADirectoryError):
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.5)
