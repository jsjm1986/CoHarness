from __future__ import annotations

import json
import inspect
import io
from types import SimpleNamespace
import os
import queue
import sys
import threading
import time
from pathlib import Path

import pytest

from deepseek_harness import DeepSeekHarness, HarnessClient, HarnessConfig, Notification, RunResult, SdkProtocolError
from deepseek_harness.client import MAX_STDERR_LINE_BYTES, _TextLineBuffer
from deepseek_harness.errors import JsonRpcError, TransportClosedError


@pytest.mark.parametrize("limit", [2, 3, 4, 5])
def test_truncated_line_keeps_only_complete_utf8_characters(limit: int) -> None:
    buffer = _TextLineBuffer(limit, truncate=True)
    assert buffer.append("x") == []
    assert buffer.append("🙂") == []
    assert buffer.append("z\nok\n") == ["x🙂" if limit == 5 else "x", "ok"]


def test_high_level_sdk_runs_turn_and_collects_final_response(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    env_dump = tmp_path / "env.json"
    init_dump = tmp_path / "init.json"
    script.write_text(
        """
import json
import os
import sys

env_dump = os.environ["ENV_DUMP"]
json.dump({
    "DEEPSEEK_API_KEY": os.environ.get("DEEPSEEK_API_KEY"),
    "DEEPSEEK_BASE_URL": os.environ.get("DEEPSEEK_BASE_URL"),
    "DSH_CWD": os.environ.get("DSH_CWD"),
    "DSH_SESSION_ROOT": os.environ.get("DSH_SESSION_ROOT"),
    "DSH_CORDIS_CONFIG": os.environ.get("DSH_CORDIS_CONFIG"),
}, open(env_dump, "w"))

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        json.dump(msg.get("params"), open(os.environ["INIT_DUMP"], "w"))
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/query":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"kind": "prompt", "messageId": "message-1"}}), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "tool/result",
                    "data": {
                        "turn": 1,
                        "step": 1,
                        "message": {
                            "source": {"kind": "tool", "callId": "native-call"},
                            "content": [{
                                "type": "tool-result",
                                "toolCallId": "native-call",
                                "content": [{"type": "text", "text": "Error: blocked by policy"}],
                                "isError": True,
                            }],
                            "role": "user",
                            "id": "native-result",
                        },
                        "error": {
                            "name": "AutoReviewDeniedError",
                            "code": "AUTO_REVIEW_DENIED",
                            "reason": " native raw\\nreason ",
                        },
                    },
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "tool/ptc-dispatch-start",
                    "data": {
                        "rootCallId": "run-code-call",
                        "parentCallId": "run-code-call",
                        "subCallId": "run-code-call:ptc:1",
                        "name": "bash",
                        "arguments": {"command": "git push --force"},
                    },
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "tool/ptc-dispatch",
                    "data": {
                        "rootCallId": "run-code-call",
                        "parentCallId": "run-code-call",
                        "subCallId": "run-code-call:ptc:1",
                        "name": "bash",
                        "arguments": {"command": "git push --force"},
                        "isError": True,
                        "content": [{"type": "text", "text": "Error: blocked by policy"}],
                        "meta": {"cwd": "/selected", "path": "/selected/note.txt", "view": {"line": 3}},
                        "error": {
                            "name": "AutoReviewDeniedError",
                            "code": "AUTO_REVIEW_DENIED",
                            "reason": " ptc raw\\nreason ",
                        },
                    },
                },
            },
        }), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {
            "sessionId": params["sessionId"], "event": {"type": "gateway/scoped-execution", "data": {"version": 1}}
        }}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {
            "sessionId": params["sessionId"], "event": {"type": "gateway/execution", "data": {
                "kind": "accepted", "state": {"revision": "1", "scopeId": "10000000-0000-4000-8000-000000000001", "inputs": ["00000000-0000-4000-8000-000000000001"],
                    "actors": [{"userId": 7}], "primaryActorUserId": 7, "unverifiedHistory": False}
            }}
        }}), flush=True)
        for event in [
            {"type": "gateway/continuation", "data": {"key": "goal:example:1", "scope": {
                "parentSessionId": params["sessionId"], "scopeId": "10000000-0000-4000-8000-000000000001",
                "inputs": ["00000000-0000-4000-8000-000000000001"], "primaryActorUserId": 7, "unverifiedHistory": False,
            }}},
            {"type": "user/message", "data": {"turn": 0, "step": 0, "message": {
                "id": "webhook-message", "role": "user", "content": [{"type": "text", "text": "External request"}],
                "source": {"kind": "webhook", "provider": "github", "source": "endpoint", "deliveryId": "delivery", "ruleId": "review",
                    "form": "notice", "summary": "github webhook handled by review"},
            }}},
            {"type": "deliverables/presented", "data": {"turn": 0, "callId": "present-1", "files": [{"path": "report.txt", "description": "Report"}]}},
            {"type": "workspace/changes", "data": {"turn": 0, "reviewId": "a" * 64}},
            {"type": "workspace/changes", "data": {"turn": 1, "incomplete": True, "requiredReviewBytes": 8192}},
        ]:
            print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": event}}), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "assistant/message",
                    "data": {
                        "message": {
                            "role": "assistant",
                            "content": [{"type": "text", "text": "hello from runtime"}],
                        },
                    },
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "turn/end",
                    "data": {"turn": 1, "reason": {"kind": "completed"}},
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "turn/end",
                    "data": {"turn": 2, "reason": {"kind": "max-tokens"}},
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.status",
            "params": {"sessionId": params["sessionId"], "status": "idle"},
        }), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        approval_requests=True,
        model="deepseek-v4-flash",
        reasoning_effort="max",
        max_tokens=4096,
        cwd=str(tmp_path),
        _launch_args=(sys.executable, str(script)),
        env={
            "ENV_DUMP": str(env_dump),
            "INIT_DUMP": str(init_dump),
            "DEEPSEEK_API_KEY": "env-key",
            "DEEPSEEK_BASE_URL": "http://127.0.0.1:4321",
        },
    ) as harness:
        result = harness.run("say hello", session_id="main")

    assert result.final_response == "hello from runtime"
    assert next(event for event in result.events if event["type"] == "gateway/scoped-execution")["data"] == {"version": 1}
    execution = next(event for event in result.events if event["type"] == "gateway/execution")
    assert execution["data"] == {
        "kind": "accepted", "state": {
            "revision": "1", "scopeId": "10000000-0000-4000-8000-000000000001", "inputs": ["00000000-0000-4000-8000-000000000001"],
            "actors": [{"userId": 7}], "primaryActorUserId": 7, "unverifiedHistory": False,
        },
    }
    continuation = next(event for event in result.events if event["type"] == "gateway/continuation")
    assert continuation["data"] == {"key": "goal:example:1", "scope": {
        "parentSessionId": "main", "scopeId": "10000000-0000-4000-8000-000000000001",
        "inputs": ["00000000-0000-4000-8000-000000000001"], "primaryActorUserId": 7, "unverifiedHistory": False,
    }}
    assert [event for event in result.events if event["type"] in {"deliverables/presented", "workspace/changes"}] == [
        {"type": "deliverables/presented", "data": {"turn": 0, "callId": "present-1", "files": [{"path": "report.txt", "description": "Report"}]}},
        {"type": "workspace/changes", "data": {"turn": 0, "reviewId": "a" * 64}},
        {"type": "workspace/changes", "data": {"turn": 1, "incomplete": True, "requiredReviewBytes": 8192}},
    ]
    assert next(event for event in result.events if event["type"] == "user/message")["data"] == {
        "turn": 0, "step": 0, "message": {
            "id": "webhook-message", "role": "user", "content": [{"type": "text", "text": "External request"}],
            "source": {"kind": "webhook", "provider": "github", "source": "endpoint", "deliveryId": "delivery", "ruleId": "review",
                "form": "notice", "summary": "github webhook handled by review"},
        },
    }
    assert result.finish_reason == "max-tokens"
    assert result.events[-1]["type"] == "turn/end"
    projected_errors = [
        event["data"]["error"]
        for event in result.events
        if event["type"] in {"tool/result", "tool/ptc-dispatch"}
    ]
    assert projected_errors == [
        {
            "name": "AutoReviewDeniedError",
            "code": "AUTO_REVIEW_DENIED",
            "reason": " native raw\nreason ",
        },
        {
            "name": "AutoReviewDeniedError",
            "code": "AUTO_REVIEW_DENIED",
            "reason": " ptc raw\nreason ",
        },
    ]
    ptc_events = [event for event in result.events if event["type"].startswith("tool/ptc-dispatch")]
    assert [event["type"] for event in ptc_events] == ["tool/ptc-dispatch-start", "tool/ptc-dispatch"]
    assert ptc_events[-1]["data"]["meta"] == {"cwd": "/selected", "path": "/selected/note.txt", "view": {"line": 3}}
    for event in ptc_events:
        assert not {"description", "parameters", "schema"}.intersection(event["data"])
    dumped_env = json.loads(env_dump.read_text())
    assert dumped_env["DEEPSEEK_API_KEY"] == "env-key"
    assert dumped_env["DEEPSEEK_BASE_URL"] == "http://127.0.0.1:4321"
    assert json.loads(init_dump.read_text()) == {
        "approvalRequests": True,
        "cwd": str(tmp_path),
        "provider": "deepseek-official",
        "model": "deepseek-v4-flash",
        "reasoningEffort": "max",
        "maxTokens": 4096,
    }


def test_session_serialization_rejects_same_thread_reentry_before_waiting(tmp_path: Path) -> None:
    harness = DeepSeekHarness(cwd=str(tmp_path))
    finished = threading.Event()
    failures: list[BaseException] = []

    def nested_run() -> RunResult:
        return harness._serialize_session("main", lambda: pytest.fail("unexpected nested turn"))

    def run() -> None:
        try:
            harness._serialize_session("main", lambda: harness._serialize_session("child", nested_run))
        except BaseException as error:
            failures.append(error)
        finally:
            finished.set()

    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    assert finished.wait(2), "callback blocked waiting for its own session"
    worker.join()
    assert len(failures) == 1
    assert isinstance(failures[0], RuntimeError)
    assert "main" in str(failures[0])
    assert harness._session_locks == {}


def test_stderr_reports_every_complete_and_final_line_via_the_runtime_logger(caplog: pytest.LogCaptureFixture) -> None:
    client = HarnessClient()
    client._proc = SimpleNamespace(pid=302, stderr=io.BytesIO(b"startup\nshutdown"))
    with caplog.at_level("INFO", logger="deepseek_harness.runtime"):
        client._stderr_loop()
    assert caplog.messages == ["dsh runtime[302] stderr: startup", "dsh runtime[302] stderr: shutdown"]
    assert list(client._stderr_lines) == ["startup", "shutdown"]


def test_stderr_keeps_reading_after_local_encoding_errors() -> None:
    client = HarnessClient()
    stream = io.BytesIO(b"before\xff\n" + b"ok\n" * 30000 + b"after\xe4")
    client._proc = SimpleNamespace(pid=302, stderr=stream)
    client._stderr_loop()
    assert stream.tell() == len(stream.getvalue())
    assert client._stderr_lines[-1] == "after\ufffd"


def test_session_run_invokes_notification_callback_before_returning(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/query":
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "main", "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "main", "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"kind": "prompt", "messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.started", "params": {"parentSessionId": "main", "childSessionId": "child"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "main", "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    seen: list[str] = []
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        session = harness.start_session("main")

        def observe(notification: Notification) -> None:
            with pytest.raises(RuntimeError, match="cannot re-enter"):
                session.run("nested input")
            seen.append(notification.method)

        result = session.run("spawn a helper", on_notification=observe)

    assert seen == ["session.event", "session.status", "subagent.started", "session.status"]
    assert result.finish_reason is None


def test_high_level_sdk_rejects_turn_end_without_reason_kind(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/query":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"kind": "prompt", "messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "turn/end", "data": {"turn": 1, "reason": {}}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        with pytest.raises(
            SdkProtocolError,
            match=r"turn/end event requires a string data\.reason\.kind",
        ):
            harness.run("reject malformed turn ending", session_id="main")


def test_relative_cwd_is_absolute_in_process_environment_and_wire(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    script = tmp_path / "capture_cwd.py"
    capture = tmp_path / "cwd.json"
    script.write_text(
        """
import json
import os
import sys

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        json.dump({"process": os.getcwd(), "environment": os.environ.get("DSH_CWD"), "wire": msg["params"]["cwd"]}, open(os.environ["CAPTURE"], "w"))
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )
    monkeypatch.chdir(tmp_path)

    with DeepSeekHarness(
        cwd=".",
        runtime_cwd=".",
        _launch_args=(sys.executable, str(script)),
        env={"CAPTURE": str(capture)},
    ):
        pass

    expected = str(tmp_path.resolve())
    assert json.loads(capture.read_text()) == {
        "process": expected,
        "environment": expected,
        "wire": expected,
    }


def test_session_run_includes_subagent_finished_for_parent_session(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/query":
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "main", "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "main", "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"kind": "prompt", "messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.started", "params": {"parentSessionId": "main", "childSessionId": "child"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.finished", "params": {"parentSessionId": "main", "childSessionId": "child", "status": "ok", "stopReason": "completed"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "main", "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        result = harness.run("spawn a helper", session_id="main")

    assert [notification.method for notification in result.notifications] == [
        "session.event",
        "session.status",
        "subagent.started",
        "subagent.finished",
        "session.status",
    ]


def test_session_run_collects_nested_subagent_tree_without_polluting_root_events(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/query":
        root = (msg.get("params") or {})["sessionId"]
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": root, "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": root, "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"kind": "prompt", "messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.started", "params": {"parentSessionId": root, "childSessionId": "child"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "child", "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "child response"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.started", "params": {"parentSessionId": "child", "childSessionId": "grandchild"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "grandchild", "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "grandchild response"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.finished", "params": {"parentSessionId": "child", "childSessionId": "grandchild", "status": "ok"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.finished", "params": {"parentSessionId": root, "childSessionId": "child", "status": "ok"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": root, "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "root response"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": root, "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    seen: list[str] = []
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        result = harness.run(
            "delegate recursively",
            session_id="main",
            on_notification=lambda notification: seen.append(notification.method),
        )
        assert harness.client._notifications.qsize() == 0

    assert result.final_response == "root response"
    assert [event["data"]["content"][0]["text"] for event in result.events if event["type"] == "assistant/message"] == ["root response"]
    assert [notification.method for notification in result.notifications] == [
        "session.event",
        "session.status",
        "subagent.started",
        "session.event",
        "subagent.started",
        "session.event",
        "subagent.finished",
        "subagent.finished",
        "session.event",
        "session.status",
    ]
    assert seen == [notification.method for notification in result.notifications]


def test_session_run_ignores_notifications_for_other_sessions(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/query":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "other", "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "wrong session"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "other", "status": "idle"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"kind": "prompt", "messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "right session"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        result = harness.run("stay in your lane", session_id="main")

    assert result.final_response == "right session"
    assert [notification.payload.get("sessionId") for notification in result.notifications] == ["main"] * 4


def test_high_level_session_run_does_not_accumulate_global_notifications(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/query":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"kind": "prompt", "messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "ok"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(_launch_args=(sys.executable, str(script)), cwd=str(tmp_path)) as harness:
        result = harness.run("one turn", session_id="main")
        assert harness.client._notifications.qsize() == 0


def test_session_run_waits_for_late_idle_without_replaying_stale_notifications(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys
import time

turn = 0
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/query":
        turn += 1
        params = msg.get("params") or {}
        session_id = params["sessionId"]
        message_id = f"message-{turn}"
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": session_id, "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": message_id}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": session_id, "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"kind": "prompt", "messageId": message_id}}), flush=True)
        if turn == 1:
            print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": session_id, "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "first"}]}}}}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": session_id, "status": "idle"}}), flush=True)
        else:
            time.sleep(0.05)
            print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": session_id, "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "second"}]}}}}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": session_id, "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(_launch_args=(sys.executable, str(script)), cwd=str(tmp_path)) as harness:
        first = harness.run("first turn", session_id="main")
        second = harness.run("second turn", session_id="main")

    assert first.final_response == "first"
    assert second.final_response == "second"
    assert [notification.payload.get("sessionId") for notification in second.notifications] == ["main"] * 4


def test_client_starts_subprocess_sends_requests_and_routes_notifications(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif method == "session/prompt":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "llm/request", "params": {"requestId": "req-1", "sessionId": params["sessionId"], "model": "dsagent", "messages": []}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with HarnessClient(
        HarnessConfig()
    , _launch_args=(sys.executable, str(script))) as client:
        init = client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
        assert init.serverInfo.name == "fake-dsh"

        client.session_prompt("main", [{"type": "text", "text": "fix it"}])
        notification = client.next_notification()
        assert notification.method == "llm/request"
        assert notification.payload["requestId"] == "req-1"
    assert notification.payload["sessionId"] == "main"


def test_client_keeps_unmatched_notifications_available_globally_while_subscribed() -> None:
    client = HarnessClient()
    with client.subscribe_session_notifications("main"):
        client._handle_message({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {"sessionId": "other", "event": {"type": "assistant/message"}},
        })

        assert client._notifications.qsize() == 1
        notification = client._notifications.get_nowait()
        assert not isinstance(notification, BaseException)
        assert notification.method == "session.event"
        assert notification.payload["sessionId"] == "other"


def test_session_subscription_keeps_descendant_relationships_across_subscriptions() -> None:
    client = HarnessClient()
    with client.subscribe_session_notifications("main") as first:
        unknown_child = {
            "type": "subagent/catalog", "seq": 0, "time": 1,
            "data": {"version": 1, "childId": "unreadable-child", "childCreatedAt": 1, "mode": "unknown"},
        }
        client._handle_message({
            "jsonrpc": "2.0", "method": "session.event",
            "params": {"sessionId": "main", "event": unknown_child},
        })
        assert first.next().payload == {"sessionId": "main", "event": unknown_child}
        client._handle_message({
            "jsonrpc": "2.0",
            "method": "subagent.started",
            "params": {"parentSessionId": "main", "childSessionId": "child"},
        })
        assert first.next().payload["childSessionId"] == "child"

    with client.subscribe_session_notifications("main") as second:
        client._handle_message({
            "jsonrpc": "2.0",
            "method": "subagent.started",
            "params": {"parentSessionId": "child", "childSessionId": "grandchild"},
        })
        client._handle_message({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {"sessionId": "grandchild", "event": {"type": "assistant/message"}},
        })
        assert second.next().payload["childSessionId"] == "grandchild"
        assert second.next().payload["sessionId"] == "grandchild"

    assert client._notifications.qsize() == 0


def test_session_subscription_preserves_reused_child_ancestry_after_late_finish() -> None:
    client = HarnessClient()
    old_seen: list[Notification] = []
    new_seen: list[Notification] = []
    with (
        client.subscribe_session_notifications("old-parent") as old_subscription,
        client.subscribe_session_notifications("new-parent") as new_subscription,
    ):
        client._handle_message({
            "jsonrpc": "2.0",
            "method": "subagent.started",
            "params": {"parentSessionId": "old-parent", "childSessionId": "reused-child"},
        })
        old_subscription.drain(old_seen.append)
        new_subscription.drain(new_seen.append)
        assert [notification.method for notification in old_seen] == ["subagent.started"]
        assert new_seen == []

        client._handle_message({
            "jsonrpc": "2.0",
            "method": "subagent.started",
            "params": {"parentSessionId": "new-parent", "childSessionId": "reused-child"},
        })
        old_subscription.drain(old_seen.append)
        new_subscription.drain(new_seen.append)
        assert [notification.method for notification in new_seen] == ["subagent.started"]

        client._handle_message({
            "jsonrpc": "2.0",
            "method": "subagent.finished",
            "params": {"parentSessionId": "old-parent", "childSessionId": "reused-child"},
        })
        old_subscription.drain(old_seen.append)
        new_subscription.drain(new_seen.append)
        assert [notification.method for notification in old_seen] == [
            "subagent.started",
            "subagent.finished",
        ]
        assert [notification.method for notification in new_seen] == ["subagent.started"]

        client._handle_message({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {"sessionId": "reused-child", "event": {"type": "assistant/message"}},
        })
        old_subscription.drain(old_seen.append)
        new_subscription.drain(new_seen.append)

    assert [notification.method for notification in old_seen] == [
        "subagent.started",
        "subagent.finished",
    ]
    assert [notification.method for notification in new_seen] == [
        "subagent.started",
        "session.event",
    ]
    assert client._notifications.qsize() == 0


def test_client_contains_notification_filter_failure_to_its_subscription(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif method in {"emit-first", "emit-second"}:
        print(json.dumps({"jsonrpc": "2.0", "method": "tick", "params": {"source": method}}), flush=True)
    elif method == "session/prompt":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    def broken_filter(_notification: object) -> bool:
        raise RuntimeError("bad notification filter")

    with HarnessClient(HarnessConfig(), _launch_args=(sys.executable, str(script))) as client:
        client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
        with (
            client.subscribe_notifications(broken_filter) as broken,
            client.subscribe_notifications(lambda notification: notification.method == "tick") as healthy,
        ):
            client.notify("emit-first")
            with pytest.raises(RuntimeError, match="bad notification filter"):
                broken.next()
            assert healthy.next().payload == {"source": "emit-first"}
            assert client._notifications.qsize() == 0

            client.session_prompt("main", [{"type": "text", "text": "reader still works"}])
            client.notify("emit-second")
            assert healthy.next().payload == {"source": "emit-second"}


def test_full_subscription_filter_failure_keeps_rpc_and_other_subscriptions_live(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    if msg["method"] == "session/prompt":
        for index in (1, 2):
            print(json.dumps({"jsonrpc": "2.0", "method": "tick", "params": {"index": index}}), flush=True)
        result = {"messageId": "message-1"}
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
    if msg["method"] == "shutdown":
        break
""".strip()
    )
    calls = 0

    def broken_filter(_notification: Notification) -> bool:
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError("filter failed with a full queue")
        return True

    with HarnessClient(
        HarnessConfig(max_notification_queue=1, request_timeout_seconds=5),
        _launch_args=(sys.executable, str(script)),
    ) as client:
        with (
            client.subscribe_notifications(broken_filter) as broken,
            client.subscribe_notifications(lambda notification: notification.payload.get("index") == 2) as healthy,
        ):
            try:
                assert client.session_prompt("main", [{"type": "text", "text": "emit notifications"}]) == "message-1"
                with pytest.raises(RuntimeError, match="filter failed with a full queue"):
                    broken.next()
                assert healthy.next().payload == {"index": 2}
            finally:
                # A blocking reader regression still needs queue space during teardown.
                try:
                    broken._notifications.get_nowait()
                except queue.Empty:
                    pass


def test_client_rejects_unaccepted_session_prompt_response(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif method == "session/prompt":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"accepted": False}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with HarnessClient(HarnessConfig(), _launch_args=(sys.executable, str(script))) as client:
        client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
        with pytest.raises(ValueError):
            client.session_prompt("main", [{"type": "text", "text": "fix it"}])


def test_client_routes_bridge_requests_and_sends_responses(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": "bridge-req-1", "method": "llm.request", "params": {"requestId": "req-1", "sessionId": "main", "model": "dsagent", "messages": []}}), flush=True)
    elif "id" in msg and "method" not in msg:
        print(json.dumps({"jsonrpc": "2.0", "method": "response/seen", "params": {"result": msg.get("result")}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with HarnessClient(
        HarnessConfig()
    , _launch_args=(sys.executable, str(script))) as client:
        client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")

        request = client.next_request()
        assert request.id == "bridge-req-1"
        assert request.method == "llm.request"
        assert request.payload["requestId"] == "req-1"

        client.respond(request.id, {"content_blocks": [{"type": "text", "text": "done"}]})
        notification = client.next_notification()
        assert notification.method == "response/seen"
        assert notification.payload["result"]["content_blocks"][0]["text"] == "done"


def test_client_ignores_non_json_stdout_lines(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

print("node warning: experimental loader", flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with HarnessClient(
        HarnessConfig()
    , _launch_args=(sys.executable, str(script))) as client:
        init = client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
        assert init.serverInfo.name == "fake-dsh"


def test_client_accepts_highly_fragmented_stdout_without_rebuilding_the_line(tmp_path: Path) -> None:
    script = tmp_path / "fragmented_bridge.py"
    script.write_text(
        """
import json
import sys

def send(message):
    for character in json.dumps(message):
        sys.stdout.write(character)
        sys.stdout.flush()
    sys.stdout.write("\\n")
    sys.stdout.flush()

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fragmented-dsh"}}})
    elif msg.get("method") == "shutdown":
        send({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
        break
""".strip()
    )

    with HarnessClient(
        HarnessConfig()
    , _launch_args=(sys.executable, str(script))) as client:
        init = client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
        assert init.serverInfo.name == "fragmented-dsh"


def test_client_request_times_out_when_bridge_does_not_respond(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import sys
import time

print("bridge is still starting", file=sys.stderr, flush=True)
time.sleep(60)
""".strip()
    )

    with HarnessClient(
        HarnessConfig(

            initialize_timeout_seconds=0.1,
            request_timeout_seconds=0.1,
            shutdown_timeout_seconds=0.1,
        )
    , _launch_args=(sys.executable, str(script))) as client:
        start = time.monotonic()
        try:
            client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
        except TimeoutError as exc:
            assert time.monotonic() - start < 2
            assert "bridge is still starting" in str(exc)
        else:
            raise AssertionError("initialize should time out")


def test_client_close_times_out_when_shutdown_does_not_respond(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import signal
import sys
import time

signal.signal(signal.SIGTERM, signal.SIG_IGN)

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        time.sleep(60)
""".strip()
    )

    client = HarnessClient(
        HarnessConfig(

            shutdown_timeout_seconds=0.1,
        )
    , _launch_args=(sys.executable, str(script)))
    client.start()
    proc = client._proc
    assert proc is not None
    client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
    start = time.monotonic()
    client.close()
    assert time.monotonic() - start < 2
    assert proc.poll() is not None
    assert client._proc is None


def test_client_close_allows_eof_quiescence_after_shutdown_response(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    marker = tmp_path / "quiesced.txt"
    script.write_text(
        """
import json
import os
from pathlib import Path
import sys
import time

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)

time.sleep(0.05)
Path(os.environ["QUIESCED_MARKER"]).write_text("quiesced")
""".strip()
    )

    client = HarnessClient(
        HarnessConfig(
            env={"QUIESCED_MARKER": str(marker)},
            shutdown_timeout_seconds=1,
        ),
        _launch_args=(sys.executable, str(script)),
    )
    client.start()
    client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
    proc = client._proc
    assert proc is not None
    client.close()

    assert marker.read_text() == "quiesced"
    assert proc.returncode == 0


def test_initialize_failure_reaps_started_runtime(tmp_path: Path) -> None:
    script = tmp_path / "rejecting_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print("initialize diagnostic", file=sys.stderr, flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32000, "message": "bad initialize"}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    client = HarnessClient(HarnessConfig(), _launch_args=(sys.executable, str(script)))
    client.start()
    proc = client._proc
    assert proc is not None

    with pytest.raises(JsonRpcError, match="bad initialize") as excinfo:
        client.initialize(provider="deepseek-official", cwd=".", model="dsagent")

    assert excinfo.value.code == -32000
    assert proc.wait(timeout=1) is not None
    assert client._proc is None


def test_public_signatures_omit_unsupported_wire_parameters() -> None:
    from deepseek_harness import DeepSeekHarnessConfig, Session

    assert "session_root" not in inspect.signature(HarnessClient.initialize).parameters
    assert "system_prompt" not in inspect.signature(HarnessClient.initialize).parameters
    assert "profile" not in inspect.signature(HarnessClient.session_prompt).parameters
    assert "profile" not in inspect.signature(DeepSeekHarness.run).parameters
    assert "profile" not in inspect.signature(Session.run).parameters
    assert "system_prompt" not in DeepSeekHarnessConfig.__dataclass_fields__
    assert "max_tokens" in DeepSeekHarnessConfig.__dataclass_fields__
    assert "reasoning_effort" in DeepSeekHarnessConfig.__dataclass_fields__
    assert "max_tokens" in inspect.signature(HarnessClient.initialize).parameters
    assert "reasoning_effort" in inspect.signature(HarnessClient.initialize).parameters
    assert "client_name" not in HarnessConfig.__dataclass_fields__
    assert "client_version" not in HarnessConfig.__dataclass_fields__
    assert {"dsh_bin", "profile", "patches", "dsh_home"} <= set(
        DeepSeekHarnessConfig.__dataclass_fields__
    )
    assert {"dsh_bin", "profile", "patches", "dsh_home"} <= set(
        HarnessConfig.__dataclass_fields__
    )
    assert "initialize_timeout_seconds" in DeepSeekHarnessConfig.__dataclass_fields__
    assert "initialize_timeout_seconds" in HarnessConfig.__dataclass_fields__
    assert DeepSeekHarnessConfig().initialize_timeout_seconds == 30.0
    assert HarnessConfig().initialize_timeout_seconds == 30.0
    for removed in ("cordis", "session_root", "runtime_bin", "bridge_bin", "launch_args_override"):
        assert removed not in DeepSeekHarnessConfig.__dataclass_fields__
        assert removed not in HarnessConfig.__dataclass_fields__
    assert "_launch_args" not in HarnessConfig.__dataclass_fields__
    assert "session_root" not in RunResult.__dataclass_fields__


def test_client_close_is_idempotent_before_and_after_start(tmp_path: Path) -> None:
    HarnessClient().close()

    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    client = HarnessClient(HarnessConfig(), _launch_args=(sys.executable, str(script)))
    client.start()
    client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
    client.close()
    client.close()


def test_runtime_closed_error_includes_stderr_tail(tmp_path: Path) -> None:
    script = tmp_path / "crashing_runtime.py"
    script.write_text(
        """
import sys

print("fatal bridge exploded", file=sys.stderr, flush=True)
sys.exit(42)
""".strip()
    )

    with HarnessClient(
        HarnessConfig(

            request_timeout_seconds=2,
        )
    , _launch_args=(sys.executable, str(script))) as client:
        with pytest.raises(Exception, match="fatal bridge exploded"):
            client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")


def test_client_serializes_concurrent_writes(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    output = tmp_path / "seen.jsonl"
    script.write_text(
        """
import json
import os
import sys

with open(os.environ["SEEN"], "w") as seen:
    for line in sys.stdin:
        seen.write(line)
        seen.flush()
        msg = json.loads(line)
        if "id" in msg and msg.get("method") == "initialize":
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
        elif "id" in msg and msg.get("method") == "shutdown":
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
            break
""".strip()
    )

    with HarnessClient(
        HarnessConfig(

            env={"SEEN": str(output)},
        )
    , _launch_args=(sys.executable, str(script))) as client:
        client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
        threads = [
            threading.Thread(target=client.notify, args=(f"notice-{index}", {"index": index}))
            for index in range(50)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

    for line in output.read_text().splitlines():
        json.loads(line)


def _install_fake_bundled_dsh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Install a fake runtime package that records dsh argv and serves lifecycle calls."""
    runtime = tmp_path / "dsh.py"
    runtime.write_text(
        """
import json
import os
import sys

json.dump({
    "argv": sys.argv[1:],
    "DSH_HOME": os.environ.get("DSH_HOME"),
    "DSH_CORDIS_CONFIG": os.environ.get("DSH_CORDIS_CONFIG"),
    "DSH_MANAGED_DATA_MANIFEST": os.environ.get("DSH_MANAGED_DATA_MANIFEST"),
}, open(os.environ["ENV_DUMP"], "w"))
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "bundled-runtime"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    module_dir = tmp_path / "deepseek_harness_runtime"
    module_dir.mkdir()
    (module_dir / "__init__.py").write_text(
        f"""
def resolve_bundled_launch_args(mode=None):
    return ({sys.executable!r}, {str(runtime)!r})
""".strip()
    )

    monkeypatch.syspath_prepend(str(tmp_path))
    monkeypatch.delitem(sys.modules, "deepseek_harness_runtime", raising=False)


def test_runtime_mode_is_resolved_per_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _install_fake_bundled_dsh(tmp_path, monkeypatch)
    import deepseek_harness_runtime as runtime

    monkeypatch.setenv("DSH_RUNTIME_MODE", "exe")
    original = runtime.resolve_bundled_launch_args
    selected = []

    def resolve(mode: str | None = None) -> tuple[str, ...]:
        selected.append(mode)
        return original(mode)

    monkeypatch.setattr(runtime, "resolve_bundled_launch_args", resolve)
    for env in ({"DSH_RUNTIME_MODE": "node"}, {}):
        with HarnessClient(HarnessConfig(dsh_home=str(tmp_path), env={**env, "ENV_DUMP": str(tmp_path / "env.json")})):
            pass
    assert selected == ["node", "exe"]
    assert os.environ["DSH_RUNTIME_MODE"] == "exe"


def test_client_default_launch_uses_bundled_dsh_sdk_profile_and_explicit_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_dump = tmp_path / "env.json"
    home = tmp_path / "home"
    patch = tmp_path / "sdk.patch.yml"
    patch.write_text("[]\n")
    _install_fake_bundled_dsh(tmp_path, monkeypatch)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("DSH_HOME", str(tmp_path / "ambient-home"))
    monkeypatch.delenv("DSH_CORDIS_CONFIG", raising=False)

    with HarnessClient(HarnessConfig(
        profile="sdk",
        patches=("sdk.patch.yml",),
        dsh_home=str(home),
        env={"ENV_DUMP": str(env_dump), "DSH_HOME": str(tmp_path / "env-home")},
    )) as client:
        init = client.initialize(provider="deepseek-official", cwd="/workspace", model="deepseek-v4-pro")

    assert init.serverInfo.name == "bundled-runtime"
    assert json.loads(env_dump.read_text()) == {
        "argv": ["--profile", "sdk", "--patch", str(patch)],
        "DSH_HOME": str(home),
        "DSH_CORDIS_CONFIG": None,
        "DSH_MANAGED_DATA_MANIFEST": None,
    }


def test_client_accepts_explicit_environment_dsh_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_dump = tmp_path / "env.json"
    home = tmp_path / "environment-home"
    _install_fake_bundled_dsh(tmp_path, monkeypatch)

    with HarnessClient(
        HarnessConfig(profile="custom", env={"ENV_DUMP": str(env_dump), "DSH_HOME": str(home)})
    ) as client:
        client.initialize(provider="deepseek-official", cwd="/workspace", model="deepseek-v4-pro")

    assert json.loads(env_dump.read_text()) == {
        "argv": ["--profile", "custom"],
        "DSH_HOME": str(home),
        "DSH_CORDIS_CONFIG": None,
        "DSH_MANAGED_DATA_MANIFEST": None,
    }


def test_client_rejects_an_implicit_default_dsh_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _install_fake_bundled_dsh(tmp_path, monkeypatch)
    monkeypatch.delenv("DSH_HOME", raising=False)

    with pytest.raises(ValueError, match="explicit dsh_home or non-empty DSH_HOME"):
        HarnessClient(HarnessConfig(env={})).start()


@pytest.mark.parametrize("select_home", ["option", "environment"])
def test_sdk_independent_home_does_not_inherit_parent_managed_inventory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, select_home: str
) -> None:
    _install_fake_bundled_dsh(tmp_path, monkeypatch)
    parent = tmp_path / "parent"
    child = tmp_path / "child"
    manifest = parent / "managed-data.jsonl"
    monkeypatch.setenv("DSH_HOME", str(parent))
    monkeypatch.setenv("DSH_MANAGED_DATA_MANIFEST", str(manifest))
    env_dump = tmp_path / "env.json"
    env = {"ENV_DUMP": str(env_dump)}
    if select_home == "environment":
        env["DSH_HOME"] = str(child)
    with HarnessClient(HarnessConfig(
        dsh_home=str(child) if select_home == "option" else None, env=env
    )) as client:
        client.initialize(provider="deepseek-official", cwd="/workspace", model="deepseek-v4-pro")
    assert json.loads(env_dump.read_text())["DSH_MANAGED_DATA_MANIFEST"] is None
    assert os.environ["DSH_MANAGED_DATA_MANIFEST"] == str(manifest)


@pytest.mark.parametrize("explicit_inventory", [False, True])
def test_sdk_preserves_same_home_or_explicit_inventory_ownership(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, explicit_inventory: bool
) -> None:
    _install_fake_bundled_dsh(tmp_path, monkeypatch)
    parent = tmp_path / "parent"
    manifest = parent / "managed-data.jsonl"
    monkeypatch.setenv("DSH_HOME", str(parent))
    monkeypatch.setenv("DSH_MANAGED_DATA_MANIFEST", str(manifest))
    env_dump = tmp_path / "env.json"
    env = {"ENV_DUMP": str(env_dump)}
    if explicit_inventory:
        env["DSH_MANAGED_DATA_MANIFEST"] = str(tmp_path / "explicit-inventory.jsonl")
    with HarnessClient(HarnessConfig(
        dsh_home=str(tmp_path / "child") if explicit_inventory else str(parent), env=env
    )) as client:
        client.initialize(provider="deepseek-official", cwd="/workspace", model="deepseek-v4-pro")
    assert json.loads(env_dump.read_text())["DSH_MANAGED_DATA_MANIFEST"] == env.get(
        "DSH_MANAGED_DATA_MANIFEST", str(manifest)
    )


def test_client_reports_missing_bundled_runtime_dependency(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delitem(sys.modules, "deepseek_harness_runtime", raising=False)
    monkeypatch.setattr(sys, "path", [])

    with pytest.raises(FileNotFoundError, match="Install deepseek-harness-runtime-bin"):
        HarnessClient(HarnessConfig(dsh_home="/explicit/home")).start()


@pytest.mark.parametrize('raise_after_close', [False, True])
def test_filter_cannot_publish_after_closing_its_subscription(raise_after_close: bool) -> None:
    client = HarnessClient(HarnessConfig())

    def close_subscription(_notification: Notification) -> bool:
        subscription.close()
        if raise_after_close:
            raise RuntimeError('closed filter failure')
        return True

    subscription = client.subscribe_notifications(close_subscription)
    try:
        client._handle_message({'method': 'owned-frame', 'params': {}})
        received: list[Notification] = []
        subscription.drain(received.append)
        assert received == []
    finally:
        client.close()


def test_filter_does_not_run_for_a_subscription_closed_by_an_earlier_filter() -> None:
    client = HarnessClient(HarnessConfig())
    calls: list[Notification] = []

    def close_sibling(_notification: Notification) -> bool:
        sibling.close()
        return False

    first = client.subscribe_notifications(close_sibling)
    sibling = client.subscribe_notifications(lambda notification: not calls.append(notification))
    try:
        client._handle_message({'method': 'owned-frame', 'params': {}})
        assert calls == []
    finally:
        first.close()
        sibling.close()
        client.close()


def test_session_ancestry_is_independent_of_one_frame_notification_queue() -> None:
    client = HarnessClient(HarnessConfig(max_notification_queue=1))
    subscription = client.subscribe_session_notifications('root')
    try:
        client._handle_message({'method': 'subagent.started', 'params': {'parentSessionId': 'root', 'childSessionId': 'child'}})
        assert subscription.next().payload['childSessionId'] == 'child'
        client._handle_message({'method': 'subagent.started', 'params': {'parentSessionId': 'child', 'childSessionId': 'grandchild'}})
        received: list[Notification] = []
        subscription.drain(received.append)
        assert [item.payload['childSessionId'] for item in received] == ['grandchild']
    finally:
        subscription.close()
        client.close()


@pytest.mark.parametrize('limit', [0, -1, 1.5, True])
def test_rejects_invalid_session_relationship_capacity(limit: object) -> None:
    with pytest.raises(ValueError, match='max_session_relationships'):
        HarnessClient(HarnessConfig(max_session_relationships=limit))  # type: ignore[arg-type]


def test_session_relationship_overflow_fails_instead_of_silently_evicting_ancestry() -> None:
    client = HarnessClient(HarnessConfig(max_session_relationships=1))
    subscription = client.subscribe_session_notifications('root')
    try:
        client._handle_message({'method': 'subagent.started', 'params': {'parentSessionId': 'root', 'childSessionId': 'first'}})
        assert subscription.next().payload['childSessionId'] == 'first'
        client._handle_message({'method': 'subagent.started', 'params': {'parentSessionId': 'root', 'childSessionId': 'second'}})
        with pytest.raises(TransportClosedError, match='Session relationship limit exceeded'):
            subscription.next()
        assert client._session_parents == {}
        with pytest.raises(TransportClosedError, match='Session relationship limit exceeded'):
            client.subscribe_session_notifications('root').next()
        with pytest.raises(TransportClosedError, match='Session relationship limit exceeded'):
            client.start()
    finally:
        subscription.close()
        client.close()


def test_high_level_sdk_forwards_session_relationship_capacity() -> None:
    harness = DeepSeekHarness(max_session_relationships=7)
    try:
        assert harness.client.config.max_session_relationships == 7
    finally:
        harness.close()


def test_put_terminal_retries_after_full_then_empty_race() -> None:
    class RacingQueue(queue.Queue[object]):
        def __init__(self) -> None:
            super().__init__(maxsize=1)
            self._race_once = True

        def put_nowait(self, item: object) -> None:
            if self._race_once:
                self._race_once = False
                raise queue.Full
            super().put_nowait(item)

    target = RacingQueue()
    sentinel = TransportClosedError("runtime died")
    HarnessClient._put_terminal(target, sentinel)
    assert target.get_nowait() is sentinel


@pytest.mark.parametrize("reader", ["notification", "request", "subscription", "drain"])
def test_nonblocking_reader_relays_terminal_to_already_waiting_reader(reader: str) -> None:
    client = HarnessClient(HarnessConfig(max_notification_queue=1, max_incoming_requests=1))
    subscription = client.subscribe_notifications()
    terminal = TransportClosedError("fixture closed")
    # An earlier reader registered its wait but has not resumed from Queue.get yet.
    if reader == "request":
        target = client._requests
        client._request_waiters = 1
        read = client.next_request
    elif reader == "notification":
        target = client._notifications
        client._notification_waiters = 1
        read = client.next_notification
    else:
        target = subscription._notifications
        subscription._waiters = 1
        read = subscription.next if reader == "subscription" else lambda: subscription.drain(lambda _: None)
    target.put_nowait(terminal)
    try:
        read()
    except TransportClosedError as exc:
        assert exc is terminal
    else:
        raise AssertionError("reader did not report termination")
    assert target.get_nowait() is terminal


def test_notification_empty_after_response_is_not_a_waiter_timeout() -> None:
    from unittest.mock import patch

    client = HarnessClient(HarnessConfig())
    subscription = client.subscribe_notifications()
    failure = queue.Empty("notification reader")

    def respond(message: dict[str, object]) -> None:
        client._responses.pop(str(message["id"])).put_nowait(None)

    with patch.object(client, "_write_message", respond), patch.object(
        subscription, "drain", side_effect=[None, failure, AssertionError("response already consumed")]
    ):
        try:
            client._request_raw(
                "example", on_notification=lambda _notification: None, notification_subscription=subscription
            )
        except queue.Empty as error:
            assert error is failure
        else:
            raise AssertionError("notification error was lost")


def test_stderr_final_incomplete_character_obeys_byte_limit() -> None:
    client = HarnessClient()
    client._proc = SimpleNamespace(pid=302, stderr=io.BytesIO(b"x" * MAX_STDERR_LINE_BYTES + b"\xf0"))
    client._stderr_loop()
    assert list(client._stderr_lines) == ["x" * MAX_STDERR_LINE_BYTES]


def test_closing_a_single_slot_subscription_wakes_both_blocked_readers() -> None:
    client = HarnessClient(HarnessConfig(max_notification_queue=1))
    subscription = client.subscribe_notifications()
    errors: list[BaseException] = []

    def wait_for_close() -> None:
        try:
            subscription.next()
        except BaseException as exc:
            errors.append(exc)

    readers = [threading.Thread(target=wait_for_close, daemon=True) for _ in range(2)]
    try:
        for reader in readers:
            reader.start()
        deadline = time.monotonic() + 5
        while True:
            with subscription._state_lock:
                if subscription._waiters == 2:
                    break
            assert time.monotonic() < deadline, "readers did not both enter the subscription"
            time.sleep(0.001)
        subscription.close()
        for reader in readers:
            reader.join(timeout=5)
            assert not reader.is_alive()
        assert len(errors) == 2
        assert all(isinstance(error, TransportClosedError) for error in errors)
    finally:
        subscription.close()
        client.close()


def test_failed_runtime_wakes_all_concurrent_waiters_and_never_hangs_on_repeated_reads() -> None:
    client = HarnessClient(HarnessConfig(max_notification_queue=1, max_incoming_requests=1))
    subscription = client.subscribe_notifications()
    errors: list[BaseException] = []
    ready = threading.Barrier(7)

    def wait_notification() -> None:
        ready.wait()
        try:
            client.next_notification()
        except BaseException as exc:
            errors.append(exc)

    def wait_request() -> None:
        ready.wait()
        try:
            client.next_request()
        except BaseException as exc:
            errors.append(exc)

    def wait_subscription() -> None:
        ready.wait()
        try:
            subscription.next(timeout_seconds=5.0)
        except BaseException as exc:
            errors.append(exc)

    threads = [
        threading.Thread(target=wait_notification),
        threading.Thread(target=wait_notification),
        threading.Thread(target=wait_request),
        threading.Thread(target=wait_request),
        threading.Thread(target=wait_subscription),
        threading.Thread(target=wait_subscription),
    ]
    for thread in threads:
        thread.start()
    ready.wait()
    # Wait until all six worker threads have registered as active waiters.
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        with client._lock:
            n_waiters = client._notification_waiters
            r_waiters = client._request_waiters
        with subscription._state_lock:
            s_waiters = subscription._waiters
        if n_waiters == 2 and r_waiters == 2 and s_waiters == 2:
            break
        time.sleep(0.005)
    assert (n_waiters, r_waiters, s_waiters) == (2, 2, 2)

    client._fail_waiters(TransportClosedError("simulated runtime crash"))
    for thread in threads:
        thread.join(timeout=3.0)
        assert not thread.is_alive()

    assert len(errors) == 6
    assert all(isinstance(err, TransportClosedError) and "simulated runtime crash" in str(err) for err in errors)

    # Repeated reads after failure must immediately raise instead of blocking forever.
    with pytest.raises(TransportClosedError, match="simulated runtime crash"):
        client.next_notification()
    with pytest.raises(TransportClosedError, match="simulated runtime crash"):
        client.next_request()
    with pytest.raises(TransportClosedError, match="simulated runtime crash"):
        subscription.next(timeout_seconds=1.0)
    subscription.close()
    client.close()
