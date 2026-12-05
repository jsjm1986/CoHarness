"""Native child cleanup and durable endings through both foreground Consumers."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess

import pytest

from deepseek_harness import DeepSeekHarness

ROOT = Path(__file__).resolve().parents[3]
CLI = ROOT / 'apps' / 'cli' / 'lib' / 'bin.js'
FIXTURE = ROOT / 'examples' / 'headless-agent' / 'tests' / 'fixtures' / 'workflow-foreground-recovery'
PREPARATION = ROOT / 'packages' / 'test-support' / 'session-snapshot' / 'lib' / 'index.js'


@pytest.mark.skipif(not CLI.exists() or not PREPARATION.exists(), reason='requires built CLI and fixture preparation')
@pytest.mark.parametrize('mode', ['workflow', 'ralph', 'workflow-shutdown'])
def test_workflow_foreground_recovery_expected(tmp_path: Path, mode: str) -> None:
    prepared = json.loads(subprocess.run(
        ['node', str(FIXTURE / 'prepare.mjs'), str(tmp_path.resolve())],
        cwd=ROOT, check=True, capture_output=True, text=True,
    ).stdout)
    expected = json.loads((FIXTURE / 'expected.json').read_text())
    with DeepSeekHarness(
        dsh_bin=str(CLI), profile='sdk-minimal', dsh_home=str(tmp_path / '.dsh'), cwd=str(tmp_path),
        patches=tuple(prepared['patches']), provider=prepared['provider'], model=prepared['model'],
        initialize_timeout_seconds=110, request_timeout_seconds=110, shutdown_timeout_seconds=30,
        env={'DSH_TELEMETRY_DISABLED': '1', 'DSH_AGENTS_HOME': str(tmp_path / '.agents'),
             'DSH_FOREGROUND_WORKFLOW': mode},
    ) as harness:
        result = harness.run('Verify foreground workflow cleanup recovery.', session_id='foreground-workflow')
        proof = json.loads((tmp_path / 'foreground-workflow-proof.json').read_text())
        if mode == 'workflow-shutdown':
            assert result.final_response == expected[mode]['reply']
            assert proof == expected[mode]['proof']
        else:
            assert result.final_response == expected['reply']
            assert proof == expected[mode]
    if mode == 'workflow-shutdown':
        logs = list((tmp_path / '.dsh' / 'sessions').glob('*/foreground-workflow/*.jsonl'))
        assert len(logs) == 1
        events = [json.loads(line) for line in logs[0].read_text().splitlines()]
        records = [event for event in events if event.get('type', '').startswith('tool-workflow/')]
        assert [event['type'] for event in records] == expected[mode]['recordTypes']
        assert len({event['data']['runId'] for event in records}) == 1
