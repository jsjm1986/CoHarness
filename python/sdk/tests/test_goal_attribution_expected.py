"""Goal completion attribution through the real Python SDK application."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess

import pytest

from deepseek_harness import DeepSeekHarness, Notification

ROOT = Path(__file__).resolve().parents[3]
CLI = ROOT / 'apps' / 'cli' / 'lib' / 'bin.js'
FIXTURE = ROOT / 'examples' / 'headless-agent' / 'tests' / 'fixtures' / 'sdk-goal-attribution'
PREPARATION = ROOT / 'packages' / 'test-support' / 'session-snapshot' / 'lib' / 'index.js'


@pytest.mark.skipif(not CLI.exists() or not PREPARATION.exists(), reason='requires built CLI and fixture preparation')
def test_goal_attribution_expected(tmp_path: Path) -> None:
    prepared = json.loads(subprocess.run(
        ['node', str(FIXTURE / 'prepare.mjs'), str(tmp_path.resolve())],
        cwd=ROOT, check=True, capture_output=True, text=True,
    ).stdout)
    expected = json.loads((FIXTURE / 'expected.json').read_text())
    session_id = 'sdk-goal-attribution'
    with DeepSeekHarness(
        dsh_bin=str(CLI), profile='sdk-minimal', dsh_home=str(tmp_path / '.dsh'), cwd=str(tmp_path),
        patches=tuple(prepared['patches']), provider=prepared['provider'], model=prepared['model'],
        initialize_timeout_seconds=110, request_timeout_seconds=110, shutdown_timeout_seconds=30,
        env={'DSH_TELEMETRY_DISABLED': '1', 'DSH_AGENTS_HOME': str(tmp_path / '.agents')},
    ) as harness:
        message_id: str | None = None

        def queue_independent_prompt(notification: Notification) -> None:
            nonlocal message_id
            if message_id is not None or notification.method != 'session.event':
                return
            event = notification.payload['event']
            if event['type'] == 'user/message' and event['data']['source']['kind'] == 'goal':
                message_id = harness.client.session_prompt(session_id, [{'type': 'text', 'text': 'Independent question.'}])

        result = harness.run('/goal Finish the assigned project.', session_id=session_id,
                             on_notification=queue_independent_prompt)
        assert message_id is not None
        assert any(event['type'] == 'user/message' and event['data']['id'] == message_id for event in result.events)
        replies = [
            block['text']
            for event in result.events if event['type'] == 'assistant/message'
            for block in event['data']['message']['content'] if block['type'] == 'text'
        ]
        assert {'finalResponse': result.final_response, 'finishReason': result.finish_reason, 'replies': replies} == expected
