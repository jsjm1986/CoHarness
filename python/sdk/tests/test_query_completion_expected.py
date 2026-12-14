"""Command admission and caller lifetime through the Python SDK application."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess

import pytest

from deepseek_harness import DeepSeekHarness

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = ROOT / 'examples' / 'headless-agent' / 'tests' / 'fixtures' / 'query-completion'
SOURCE = os.environ.get('DSH_EXAMPLE_MODE') == 'src'
CLI = ROOT / 'apps' / 'cli' / ('src/bin.ts' if SOURCE else 'lib/bin.js')


@pytest.mark.skipif(not CLI.exists(), reason='requires the selected CLI')
def test_query_completion_expected(tmp_path: Path) -> None:
    patch = tmp_path / 'runtime.cordis.yml'
    patch.write_text((FIXTURE / patch.name).read_text().replace('./plugin.mjs', (FIXTURE / 'plugin.mjs').as_uri()))
    env = {
        'DSH_HOME': str(tmp_path / '.dsh'), 'DSH_AGENTS_HOME': str(tmp_path / '.agents'),
        'DSH_TELEMETRY_DISABLED': '1',
    }
    args = ['node']
    if SOURCE:
        loader = subprocess.run(
            ['node', '--input-type=module', '-e', 'console.log(import.meta.resolve("tsx/esm"))'],
            cwd=ROOT, check=True, capture_output=True, text=True,
        ).stdout.strip()
        args.extend(['--import', loader])
        env['TSX_TSCONFIG_PATH'] = str(CLI.parent.parent / 'tsconfig.json')
    args.extend([str(CLI), '--profile', 'sdk-minimal'])
    if SOURCE:
        args.extend(['--patch', str(CLI.parent / 'sdk-source.cordis.patch.yml')])
    args.extend(['--patch', str(patch)])
    with DeepSeekHarness(
        _launch_args=tuple(args), cwd=str(tmp_path), env=env,
        provider='query-completion', model='m', initialize_timeout_seconds=110,
        request_timeout_seconds=110, shutdown_timeout_seconds=30,
    ) as harness:
        for case in json.loads((FIXTURE / 'expected.json').read_text()):
            action = case['input']
            result = harness.run(f'/plan {action}', session_id=f'query-{action}')
            assert result.finish_reason == case['finishReason']
            assert result.final_response == case['finalResponse']
