"""Read the original Session and adopted answer through the built SDK profile."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from deepseek_harness import DeepSeekHarness

ROOT = Path(__file__).resolve().parents[3]
CLI = ROOT / 'apps' / 'cli' / 'lib' / 'bin.js'
FIXTURE = ROOT / 'examples' / 'headless-agent' / 'tests' / 'fixtures' / 'project-question-history'


@pytest.mark.skipif(not CLI.exists(), reason='requires the built dsh profile runtime')
def test_project_question_history(tmp_path: Path) -> None:
    with DeepSeekHarness(
        dsh_bin=str(CLI), dsh_home=str(tmp_path / 'home'), cwd=str(tmp_path),
        profile='sdk-minimal', patches=(str(FIXTURE / 'runtime.cordis.yml'),),
        provider='project-history', model='fixture', env={'DSH_TELEMETRY_DISABLED': '1'},
    ) as harness:
        session = harness.resume_session('project-question-history')
        result = session.run('Read the adopted decision.')
        assert result.finish_reason == 'completed'
        assert json.loads(result.final_response) == json.loads((FIXTURE / 'expected.json').read_text())
