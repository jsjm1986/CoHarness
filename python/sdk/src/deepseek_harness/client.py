from __future__ import annotations

import codecs
import json
import math
import os
import queue
import subprocess
import threading
import time
import uuid
import logging
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO, Callable, TypeAlias, TypeVar

from pydantic import BaseModel, ValidationError

from .errors import JsonRpcError, SdkProtocolError, TransportClosedError
from .models import (
    CommandExecution, IncomingRequest, InitializeResponse, JsonObject, JsonValue, Notification, ResumeSessionOptions,
    UserQuestionAnswer, UserQuestionRequest,
)

ModelT = TypeVar("ModelT", bound=BaseModel)
NotificationFilter: TypeAlias = Callable[[Notification], bool]
UserQuestionHandler: TypeAlias = Callable[[UserQuestionRequest, threading.Event], UserQuestionAnswer | JsonObject]
MAX_TIMER_DELAY_SECONDS = 2_147_483_647.0
MAX_STDOUT_READ_CHARS = 4096
MAX_STDERR_LINE_BYTES = 64 * 1024


def _read_available(stream: BinaryIO) -> bytes:
    """Read currently available pipe bytes without waiting for a full buffer."""
    read1 = getattr(stream, "read1", None)
    if callable(read1):
        return read1(MAX_STDOUT_READ_CHARS)
    return stream.read(MAX_STDOUT_READ_CHARS)


_runtime_logger = logging.getLogger("deepseek_harness.runtime")


class _TextLineBuffer:
    """Collect decoded line fragments without rebuilding the retained prefix."""

    def __init__(self, max_bytes: int, *, truncate: bool = False) -> None:
        self._max_bytes = max_bytes
        self._truncate = truncate
        self._parts: list[str] = []
        self._bytes = 0

    def append(self, chunk: str) -> list[str]:
        lines: list[str] = []
        offset = 0
        while offset < len(chunk):
            newline = chunk.find("\n", offset)
            if newline < 0:
                self._append_fragment(chunk[offset:])
                break
            self._append_fragment(chunk[offset:newline])
            lines.append("".join(self._parts))
            self._parts.clear()
            self._bytes = 0
            offset = newline + 1
        return lines

    def remainder(self) -> str:
        return "".join(self._parts)

    def _append_fragment(self, fragment: str) -> None:
        if not fragment:
            return
        encoded = fragment.encode("utf-8")
        remaining = self._max_bytes - self._bytes
        if len(encoded) <= remaining:
            self._parts.append(fragment)
            self._bytes += len(encoded)
            return
        if not self._truncate:
            raise ValueError("line exceeds configured byte limit")
        if remaining > 0:
            # Only the last code point can be incomplete in this freshly encoded prefix.
            self._parts.append(encoded[:remaining].decode("utf-8", "ignore"))
            self._bytes = self._max_bytes


def _validate_timeout(value: float | None, name: str) -> None:
    if value is None:
        return
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        raise ValueError(f"{name} must be a positive finite number")
    if value > MAX_TIMER_DELAY_SECONDS:
        raise ValueError(f"{name} must be no greater than {MAX_TIMER_DELAY_SECONDS:g}")


@dataclass(slots=True)
class HarnessConfig:
    """Configuration for launching the local DeepSeek Harness SDK runtime."""

    dsh_bin: str | None = None
    profile: str = "sdk"
    patches: tuple[str, ...] = ()
    dsh_home: str | None = None
    initialize_timeout_seconds: float = 30.0
    cwd: str | None = None
    env: dict[str, str] | None = None
    request_timeout_seconds: float | None = None
    shutdown_timeout_seconds: float | None = 1.0
    max_line_bytes: int = 1 * 1024 * 1024
    max_pending_requests: int = 1_000
    max_notification_queue: int = 10_000
    max_session_relationships: int = 10_000
    max_incoming_requests: int = 100
    max_output_bytes: int = 8 * 1024 * 1024
    # Callbacks run outside the reader; observe the Event to release work on cancellation.
    on_user_question: UserQuestionHandler | None = None


class HarnessClient:
    """Synchronous JSON-RPC client for the DeepSeek Harness SDK runtime over stdio."""

    def __init__(self, config: HarnessConfig | None = None, *, _launch_args: tuple[str, ...] | None = None) -> None:
        self.config = config or HarnessConfig()
        self._launch_args = _launch_args
        for name in (
            "max_line_bytes",
            "max_pending_requests",
            "max_notification_queue",
            "max_session_relationships",
            "max_incoming_requests",
            "max_output_bytes",
        ):
            value = getattr(self.config, name)
            if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                raise ValueError(f"{name} must be a positive integer")
        _validate_timeout(self.config.initialize_timeout_seconds, "initialize_timeout_seconds")
        _validate_timeout(self.config.request_timeout_seconds, "request_timeout_seconds")
        _validate_timeout(self.config.shutdown_timeout_seconds, "shutdown_timeout_seconds")
        self._proc: subprocess.Popen[bytes] | None = None
        self._lock = threading.Lock()
        self._close_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._output: queue.Queue[bytes | None] = queue.Queue()
        self._output_bytes = 0
        self._output_closing = False
        self._responses: dict[str, queue.Queue[JsonValue | BaseException]] = {}
        self._notifications: queue.Queue[Notification | BaseException] = queue.Queue(
            maxsize=self.config.max_notification_queue
        )
        self._notification_subscribers: dict[
            str, tuple[NotificationSubscription, NotificationFilter | None]
        ] = {}
        self._session_parents: dict[str, str] = {}
        self._requests: queue.Queue[IncomingRequest | BaseException] = queue.Queue(
            maxsize=self.config.max_incoming_requests
        )
        self._stderr_lines: deque[str] = deque(maxlen=400)
        self._reader_thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None
        self._writer_thread: threading.Thread | None = None
        self._question_tasks: dict[str, tuple[threading.Event, threading.Thread]] = {}
        self._closed = False
        self._runtime_dead = False
        self._terminal_exc: BaseException | None = None
        self._notification_waiters = 0
        self._request_waiters = 0
        self._notification_failure: TransportClosedError | None = None
        self._user_question_handler: UserQuestionHandler | None = None

    def __enter__(self) -> "HarnessClient":
        self.start()
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.close()

    def start(self) -> None:
        with self._lock:
            if self._notification_failure is not None:
                raise self._notification_failure
            if self._closed:
                raise TransportClosedError("DeepSeek Harness runtime client is closed")
            if self._proc is not None:
                return
            self._runtime_dead = False
            self._terminal_exc = None
            self._session_parents.clear()
            self._question_tasks.clear()
            self._user_question_handler = self.config.on_user_question
            env = os.environ.copy()
            if self.config.env:
                env.update(self.config.env)
            args = list(self._launch_args or self._default_launch_args(env))
            self._proc = subprocess.Popen(
                args,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=None if self.config.cwd is None else str(Path(self.config.cwd).resolve()),
                env=env,
            )
            self._start_writer_thread()
            self._start_reader_thread()
            self._start_stderr_thread()

    def close(self) -> None:
        """Stop new work and reap the runtime; retry its original owner after failed exit confirmation.

        Concurrent calls serialize teardown. Configured shutdown timeouts bound
        each acknowledgement, exit and input-writer wait, including forced termination.
        """
        with self._close_lock:
            self._close_owned_runtime()

    def _close_owned_runtime(self) -> None:
        with self._lock:
            self._closed = True
            proc = self._proc
            for cancelled, _thread in self._question_tasks.values():
                cancelled.set()
        if proc is None:
            self._fail_waiters(self._runtime_closed_error("DeepSeek Harness runtime closed"))
            return
        try:
            if not self._runtime_dead:
                self._request_raw("shutdown", timeout_seconds=self.config.shutdown_timeout_seconds)
        except Exception as exc:
            self._stderr_lines.append(f"shutdown request failed: {exc}")
        self._finish_output()
        try:
            proc.wait(timeout=self.config.shutdown_timeout_seconds)
        except subprocess.TimeoutExpired:
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=self.config.shutdown_timeout_seconds)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                proc.wait(timeout=self.config.shutdown_timeout_seconds)
        self._fail_waiters(self._runtime_closed_error("DeepSeek Harness runtime closed"))
        if self._writer_thread and self._writer_thread.is_alive():
            self._writer_thread.join(timeout=self.config.shutdown_timeout_seconds)
            if self._writer_thread.is_alive():
                raise TransportClosedError("DeepSeek Harness runtime input writer has not settled after process exit")
        with self._lock:
            self._proc = None
            self._runtime_dead = True
            self._session_parents.clear()
        if self._reader_thread and self._reader_thread is not threading.current_thread() and self._reader_thread.is_alive():
            self._reader_thread.join(timeout=0.5)
        if self._stderr_thread and self._stderr_thread is not threading.current_thread() and self._stderr_thread.is_alive():
            self._stderr_thread.join(timeout=0.5)

    def initialize(
        self,
        *,
        cwd: str,
        provider: str,
        model: str,
        max_tokens: int | None = None,
        reasoning_effort: str | None = None,
        approval_requests: bool = False,
    ) -> InitializeResponse:
        """Initialize the runtime; approval_requests enables approval/request reception.

        When enabled, drain next_request() concurrently with blocking waits and
        return one-operation decisions through respond(). Omission preserves the
        runtime's composed approval answerers.
        """
        payload: JsonObject = {
            "cwd": str(Path(cwd).resolve()),
            "provider": provider,
            "model": model,
        }
        if approval_requests:
            payload["approvalRequests"] = True
        if reasoning_effort is not None:
            payload["reasoningEffort"] = reasoning_effort
        if max_tokens is not None:
            payload["maxTokens"] = max_tokens
        if self._user_question_handler is not None:
            payload["capabilities"] = {"userQuestions": True}
        try:
            return self.request("initialize", payload, response_model=InitializeResponse, timeout_seconds=self.config.initialize_timeout_seconds)
        except BaseException:
            self.close()
            raise

    def session_prompt(
        self,
        session_id: str,
        content_blocks: list[JsonObject],
        *,
        on_notification: Callable[[Notification], None] | None = None,
        notification_subscription: "NotificationSubscription | None" = None,
        time_zone: str | None = None,
    ) -> str:
        """Queue a prompt with an optional UTC or IANA Area/Location zone and return its message id."""
        payload: JsonObject = {"sessionId": session_id, "contentBlocks": content_blocks}
        if time_zone is not None:
            payload["timeZone"] = time_zone
        response = self.request(
            "session/prompt",
            payload,
            response_model=_SessionPromptResponse,
            on_notification=on_notification,
            notification_filter=self._notification_belongs_to_session_tree(session_id),
            notification_subscription=notification_subscription,
        )
        return response.messageId

    def _query(
        self, session_id: str, input: str | list[JsonObject], time_zone: str | None = None,
    ) -> str | CommandExecution:
        """Return a validated prompt receipt or command result for high-level run callers."""
        blocks = [{"type": "text", "text": input}] if isinstance(input, str) else input
        params: JsonObject = {"sessionId": session_id, "contentBlocks": blocks}
        if time_zone is not None:
            params["timeZone"] = time_zone
        result = self._request_raw("session/query", params)
        if isinstance(result, dict):
            if result.get("kind") == "prompt" and isinstance(result.get("messageId"), str) and result["messageId"]:
                return result["messageId"]
            if result.get("kind") == "command":
                return _command_execution(result.get("execution"))
        raise SdkProtocolError("session/query requires a prompt messageId or command execution result")

    def resume_session(self, session_id: str, options: ResumeSessionOptions | None = None) -> None:
        """Restore history; an explicit permission preset replaces saved permissions before execution."""
        params: JsonObject = {"sessionId": session_id}
        if options is not None:
            if not isinstance(options, dict):
                raise TypeError("resume_session options must be a dict or None")
            for key in options:
                if key != "permission_mode":
                    raise TypeError(f"unknown resume_session option {key!r}; expected 'permission_mode'")
            if "permission_mode" in options:
                params["permissionMode"] = options["permission_mode"]
        self.request(
            "session/resume",
            params,
            response_model=_EmptyResponse,
        )

    def get_working_directory(self, session_id: str) -> str:
        """Read the effective directory, recovering a missing directory to the Session origin."""
        response = self.request(
            "session/working-directory/get",
            {"sessionId": session_id},
            response_model=_WorkingDirectoryResponse,
        )
        return response.cwd

    def set_working_directory(self, session_id: str, path: str) -> str:
        """Enter an absolute or Session-relative directory without changing origin or permissions."""
        response = self.request(
            "session/working-directory/set",
            {"sessionId": session_id, "path": path},
            response_model=_WorkingDirectoryResponse,
        )
        return response.cwd

    def request(
        self,
        method: str,
        params: JsonObject | None,
        *,
        response_model: type[ModelT],
        timeout_seconds: float | None = None,
        on_notification: Callable[[Notification], None] | None = None,
        notification_filter: NotificationFilter | None = None,
        notification_subscription: "NotificationSubscription | None" = None,
    ) -> ModelT:
        """Validate the deadline before queuing an RPC request and await its matching response."""
        with self._lock:
            if self._closed:
                raise TransportClosedError("DeepSeek Harness runtime client is closed")
        result = self._request_raw(
            method,
            params,
            timeout_seconds=timeout_seconds,
            on_notification=on_notification,
            notification_filter=notification_filter,
            notification_subscription=notification_subscription,
        )
        if not isinstance(result, dict):
            raise TypeError(f"{method} response must be a JSON object")
        return response_model.model_validate(result)

    def notify(self, method: str, params: JsonObject | None = None) -> None:
        """Queue a notification; asynchronous write failures terminate pending transport consumers."""
        with self._lock:
            if self._closed:
                raise TransportClosedError("DeepSeek Harness runtime client is closed")
        message: JsonObject = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        self._write_message(message)

    def next_notification(self) -> Notification:
        with self._lock:
            remaining = self._notification_waiters
            try:
                item: Notification | BaseException | None = self._notifications.get_nowait()
            except queue.Empty:
                if self._closed or self._runtime_dead:
                    raise self._terminal_error_locked()
                self._notification_waiters += 1
                item = None
        if item is None:
            try:
                item = self._notifications.get()
            finally:
                with self._lock:
                    self._notification_waiters = max(0, self._notification_waiters - 1)
                    remaining = self._notification_waiters
        if isinstance(item, BaseException):
            if remaining > 0:
                self._put_terminal(self._notifications, item)
            raise item
        return item

    def subscribe_notifications(
        self,
        notification_filter: NotificationFilter | None = None,
    ) -> "NotificationSubscription":
        subscription_id = str(uuid.uuid4())
        notifications: queue.Queue[Notification | BaseException] = queue.Queue(
            maxsize=self.config.max_notification_queue
        )
        subscription = NotificationSubscription(self, subscription_id, notifications)
        with self._lock:
            if self._closed or self._runtime_dead:
                terminal = self._terminal_error_locked()
            else:
                self._notification_subscribers[subscription_id] = (subscription, notification_filter)
                return subscription
        subscription._fail(terminal)
        return subscription

    def subscribe_session_notifications(self, session_id: str) -> "NotificationSubscription":
        """Subscribe to a session and descendants discovered from subagent lifecycle edges."""
        return self.subscribe_notifications(self._notification_belongs_to_session_tree(session_id))

    def next_request(self) -> IncomingRequest:
        with self._lock:
            remaining = self._request_waiters
            try:
                item: IncomingRequest | BaseException | None = self._requests.get_nowait()
            except queue.Empty:
                if self._closed or self._runtime_dead:
                    raise self._terminal_error_locked()
                self._request_waiters += 1
                item = None
        if item is None:
            try:
                item = self._requests.get()
            finally:
                with self._lock:
                    self._request_waiters = max(0, self._request_waiters - 1)
                    remaining = self._request_waiters
        if isinstance(item, BaseException):
            if remaining > 0:
                self._put_terminal(self._requests, item)
            raise item
        return item

    def respond(self, request_id: str | int, result: JsonValue) -> None:
        self._write_message({"jsonrpc": "2.0", "id": request_id, "result": result})

    def respond_error(
        self,
        request_id: str | int,
        *,
        code: int,
        message: str,
        data: JsonValue | None = None,
    ) -> None:
        error: JsonObject = {"code": code, "message": message}
        if data is not None:
            error["data"] = data
        self._write_message({"jsonrpc": "2.0", "id": request_id, "error": error})

    def _request_raw(
        self,
        method: str,
        params: JsonObject | None = None,
        *,
        timeout_seconds: float | None = None,
        on_notification: Callable[[Notification], None] | None = None,
        notification_filter: NotificationFilter | None = None,
        notification_subscription: "NotificationSubscription | None" = None,
    ) -> JsonValue:
        timeout = self.config.request_timeout_seconds if timeout_seconds is None else timeout_seconds
        _validate_timeout(timeout, "timeout_seconds")
        deadline = None if timeout is None else time.monotonic() + timeout
        request_id = str(uuid.uuid4())
        waiter: queue.Queue[JsonValue | BaseException] = queue.Queue(maxsize=1)
        temp_subscription: NotificationSubscription | None = None
        subscription = notification_subscription
        with self._lock:
            if len(self._responses) >= self.config.max_pending_requests:
                raise TransportClosedError("JSON-RPC pending request limit exceeded")
            self._responses[request_id] = waiter
        if on_notification is not None and subscription is None:
            temp_subscription = self.subscribe_notifications(notification_filter)
            subscription = temp_subscription
        try:
            message: JsonObject = {"jsonrpc": "2.0", "id": request_id, "method": method}
            if params is not None:
                message["params"] = params
            self._write_message(message)
        except BaseException:
            with self._lock:
                self._responses.pop(request_id, None)
            if temp_subscription is not None:
                temp_subscription.close()
            raise
        try:
            while True:
                if on_notification is not None and subscription is not None:
                    subscription.drain(on_notification)
                wait_timeout = None
                if on_notification is not None:
                    wait_timeout = 0.05
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        with self._lock:
                            self._responses.pop(request_id, None)
                        raise self._timeout_error(f"{method} timed out waiting for DeepSeek Harness runtime")
                    wait_timeout = remaining if wait_timeout is None else min(wait_timeout, remaining)
                try:
                    item = waiter.get(timeout=wait_timeout)
                except queue.Empty:
                    continue
                if on_notification is not None and subscription is not None:
                    subscription.drain(on_notification)
                break
        except BaseException:
            with self._lock:
                self._responses.pop(request_id, None)
            if temp_subscription is not None:
                temp_subscription.close()
            raise
        finally:
            if temp_subscription is not None:
                temp_subscription.close()
        if isinstance(item, BaseException):
            raise item
        return item

    def _write_message(self, message: JsonObject) -> None:
        """Admit one ordered output frame without blocking on the runtime's native pipe."""
        proc = self._proc
        if proc is None or proc.stdin is None:
            raise TransportClosedError("DeepSeek Harness runtime is not running")
        try:
            payload = json.dumps(message, separators=(",", ":")) + "\n"
            encoded = payload.encode("utf-8")
        except Exception as exc:
            raise self._runtime_closed_error("Failed to write to DeepSeek Harness runtime") from exc
        with self._write_lock:
            if self._output_closing:
                raise self._runtime_closed_error("DeepSeek Harness runtime input is closed")
            if len(encoded) > self.config.max_output_bytes:
                raise TransportClosedError("JSON-RPC output frame exceeds configured limit")
            if self._output_bytes + len(encoded) > self.config.max_output_bytes:
                raise TransportClosedError("JSON-RPC output queue exceeds configured limit")
            self._output_bytes += len(encoded)
            self._output.put_nowait(encoded)

    def _finish_output(self) -> None:
        """Queue stdin EOF without waiting for a blocked native pipe write."""
        with self._write_lock:
            if self._output_closing:
                return
            self._output_closing = True
            self._output.put_nowait(None)

    def _start_writer_thread(self) -> None:
        self._writer_thread = threading.Thread(target=self._writer_loop, name="dsh-runtime-writer", daemon=True)
        self._writer_thread.start()

    def _writer_loop(self) -> None:
        """Own native stdin writes; queued and active bytes share the configured output limit."""
        proc = self._proc
        if proc is None or proc.stdin is None:
            return
        try:
            while True:
                encoded = self._output.get()
                if encoded is None:
                    return
                try:
                    proc.stdin.write(encoded)
                    proc.stdin.flush()
                finally:
                    with self._write_lock:
                        self._output_bytes -= len(encoded)
        except Exception as exc:
            self._stderr_lines.append(f"stdin write failed: {exc}")
            self._fail_waiters(self._runtime_closed_error("Failed to write to DeepSeek Harness runtime"))
        finally:
            with self._write_lock:
                self._output_closing = True
                while True:
                    try:
                        pending = self._output.get_nowait()
                    except queue.Empty:
                        break
                    if pending is not None:
                        self._output_bytes -= len(pending)
            try:
                proc.stdin.close()
            except Exception as exc:
                self._stderr_lines.append(f"stdin close failed: {exc}")

    def _start_reader_thread(self) -> None:
        self._reader_thread = threading.Thread(target=self._reader_loop, name="dsh-runtime-reader", daemon=True)
        self._reader_thread.start()

    def _start_stderr_thread(self) -> None:
        self._stderr_thread = threading.Thread(target=self._stderr_loop, name="dsh-runtime-stderr", daemon=True)
        self._stderr_thread.start()

    def _reader_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        buffer = _TextLineBuffer(self.config.max_line_bytes)
        decoder = codecs.getincrementaldecoder("utf-8")()
        try:
            while True:
                chunk = _read_available(proc.stdout)
                if chunk == b"":
                    break
                decoded = decoder.decode(chunk)
                try:
                    lines = buffer.append(decoded)
                except ValueError:
                    self._fail_waiters(
                        TransportClosedError("JSON-RPC input line exceeds configured limit")
                    )
                    return
                for line in lines:
                    self._handle_line(line)
                    if self._runtime_dead:
                        return
            # Preserve a final unterminated frame while keeping retained bytes
            # bounded by the same line buffer used for newline-terminated frames.
            remainder = buffer.remainder() + decoder.decode(b"", final=True)
            if remainder != "":
                self._handle_line(remainder)
        except BaseException as exc:
            self._fail_waiters(exc)
        finally:
            self._fail_waiters(self._runtime_closed_error("DeepSeek Harness runtime stdout closed"))

    def _handle_line(self, line: str) -> None:
        if len(line.encode("utf-8")) > self.config.max_line_bytes:
            self._fail_waiters(TransportClosedError("JSON-RPC input line exceeds configured limit"))
            return
        if not line.strip():
            return
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            return
        self._handle_message(message)

    def _stderr_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        buffer = _TextLineBuffer(MAX_STDERR_LINE_BYTES, truncate=True)
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        while True:
            chunk = _read_available(proc.stderr)
            if chunk == b"":
                break
            for line in buffer.append(decoder.decode(chunk)):
                self._stderr_lines.append(line)
                _runtime_logger.info("dsh runtime[%d] stderr: %s", proc.pid, line)
        buffer.append(decoder.decode(b"", final=True))
        remainder = buffer.remainder()
        if remainder:
            self._stderr_lines.append(remainder)
            _runtime_logger.info("dsh runtime[%d] stderr: %s", proc.pid, remainder)

    def _handle_message(self, message: object) -> None:
        if self._runtime_dead:
            return
        if not isinstance(message, dict):
            return
        msg_id = message.get("id")
        method = message.get("method")
        if isinstance(msg_id, (str, int)) and isinstance(method, str):
            params = message.get("params")
            request = IncomingRequest(id=msg_id, method=method, payload=params if isinstance(params, dict) else {})
            if method == "user-question/ask" and self._user_question_handler is not None:
                self._start_user_question(request)
            else:
                try:
                    self._requests.put_nowait(request)
                except queue.Full:
                    self._fail_waiters(TransportClosedError("JSON-RPC incoming request queue limit exceeded"))
            return
        if isinstance(msg_id, (str, int)):
            with self._lock:
                waiter = self._responses.pop(str(msg_id), None)
            if waiter is None:
                return
            if isinstance(message.get("error"), dict):
                err = message["error"]
                waiter.put(JsonRpcError(_int_or_none(err.get("code")), str(err.get("message", "JSON-RPC error")), err.get("data")))
            else:
                waiter.put(message.get("result"))
            return
        if isinstance(method, str):
            params = message.get("params")
            notification = Notification(method=method, payload=params if isinstance(params, dict) else {})
            try:
                with self._lock:
                    if self._runtime_dead:
                        return
                    if method == "user-question.cancelled":
                        task = self._question_tasks.get(str(notification.payload.get("requestId")))
                        if task is not None:
                            task[0].set()
                    self._record_session_relationship_locked(notification)
                    subscribers = list(self._notification_subscribers.items())
            except TransportClosedError as exc:
                self._notification_failure = exc
                self._fail_waiters(exc)
                return
            delivered = False
            for subscription_id, (subscription, predicate) in subscribers:
                with self._lock:
                    current = self._notification_subscribers.get(subscription_id)
                    if current is None or current[0] is not subscription:
                        continue
                try:
                    matches = predicate is None or predicate(notification)
                except BaseException as exc:
                    with self._lock:
                        current = self._notification_subscribers.get(subscription_id)
                        if current is None or current[0] is not subscription:
                            continue
                        self._notification_subscribers.pop(subscription_id, None)
                    subscription._fail(exc)
                    continue
                if matches:
                    overflow = False
                    with self._lock:
                        current = self._notification_subscribers.get(subscription_id)
                        if current is None or current[0] is not subscription:
                            continue
                        try:
                            subscription._notifications.put_nowait(notification)
                        except queue.Full:
                            self._notification_subscribers.pop(subscription_id, None)
                            overflow = True
                    if overflow:
                        subscription._fail(TransportClosedError("notification subscription queue limit exceeded"))
                        continue
                    delivered = True
            with self._lock:
                self._forget_session_relationship_locked(notification)
            if not delivered:
                try:
                    self._notifications.put_nowait(notification)
                except queue.Full:
                    self._fail_waiters(TransportClosedError("notification queue limit exceeded"))

    def _terminal_error_locked(self) -> BaseException:
        return self._terminal_exc or self._notification_failure or self._runtime_closed_error(
            "DeepSeek Harness runtime closed"
        )

    def _fail_waiters(self, exc: BaseException) -> None:
        self._finish_output()
        with self._lock:
            self._runtime_dead = True
            if self._terminal_exc is None:
                self._terminal_exc = exc
            terminal = self._terminal_exc
            for cancelled, _thread in self._question_tasks.values():
                cancelled.set()
            waiters = list(self._responses.values())
            self._responses.clear()
            subscribers = list(self._notification_subscribers.values())
            self._notification_subscribers.clear()
        for waiter in waiters:
            self._put_terminal(waiter, terminal)
        for subscription, _predicate in subscribers:
            subscription._fail(terminal)
        self._put_terminal(self._notifications, terminal)
        self._put_terminal(self._requests, terminal)

    @staticmethod
    def _put_terminal(target: queue.Queue[object], value: object) -> None:
        while True:
            try:
                target.put_nowait(value)
                return
            except queue.Full:
                try:
                    target.get_nowait()
                except queue.Empty:
                    continue

    def _start_user_question(self, incoming: IncomingRequest) -> None:
        """Keep the reader free to receive cancellation, other responses, and shutdown."""
        handler = self._user_question_handler
        proc = self._proc
        try:
            request = UserQuestionRequest.model_validate(incoming.payload)
            if any(not isinstance(item.get("id"), str) or not isinstance(item.get("question"), str) for item in request.questions):
                raise ValueError("questions require id and question strings")
        except ValueError:
            self.respond_error(incoming.id, code=-32602, message="invalid user-question/ask parameters")
            return
        cancelled = threading.Event()

        def answer() -> None:
            try:
                if cancelled.is_set() or handler is None:
                    return
                result = handler(request, cancelled)
                wire_result = result.model_dump(exclude_none=True) if isinstance(result, UserQuestionAnswer) else result
                with self._lock:
                    if not cancelled.is_set() and self._proc is proc:
                        self.respond(incoming.id, wire_result)
            except Exception as exc:
                with self._lock:
                    if not cancelled.is_set() and self._proc is proc:
                        try:
                            self.respond_error(incoming.id, code=-32603, message=str(exc))
                        except TransportClosedError:
                            cancelled.set()
            finally:
                with self._lock:
                    current = self._question_tasks.get(request.request_id)
                    if current is not None and current[0] is cancelled:
                        self._question_tasks.pop(request.request_id, None)

        thread = threading.Thread(target=answer, name="dsh-user-question", daemon=True)
        with self._lock:
            if self._closed:
                return
            if request.request_id in self._question_tasks:
                self.respond_error(incoming.id, code=-32602, message="duplicate user-question requestId")
                return
            if len(self._question_tasks) >= self.config.max_incoming_requests:
                self.respond_error(incoming.id, code=-32603, message="user-question task limit reached")
                return
            self._question_tasks[request.request_id] = (cancelled, thread)
            try:
                thread.start()
            except BaseException:
                self._question_tasks.pop(request.request_id, None)
                cancelled.set()
                raise

    def _runtime_closed_error(self, reason: str) -> TransportClosedError:
        diagnostics = self._runtime_diagnostics()
        return TransportClosedError(f"{reason}\n{diagnostics}" if diagnostics else reason)

    def _timeout_error(self, reason: str) -> TimeoutError:
        diagnostics = self._runtime_diagnostics()
        return TimeoutError(f"{reason}\n{diagnostics}" if diagnostics else reason)

    def _runtime_diagnostics(self) -> str:
        """Return available subprocess state for transport failures and timeouts."""
        proc = self._proc
        if (
            proc is not None
            and proc.poll() is not None
            and self._stderr_thread is not None
            and self._stderr_thread.is_alive()
            and threading.current_thread() is not self._stderr_thread
        ):
            self._stderr_thread.join(timeout=0.1)

        parts: list[str] = []
        if proc is not None:
            exit_code = proc.poll()
            if exit_code is not None:
                parts.append(f"exit code: {exit_code}")
        if self._stderr_lines:
            parts.append("stderr tail:\n" + "\n".join(self._stderr_lines))
        return "\n".join(parts)

    def _default_launch_args(self, env: dict[str, str]) -> tuple[str, ...]:
        if self.config.dsh_bin is None:
            try:
                from deepseek_harness_runtime import resolve_bundled_launch_args
            except ImportError as exc:
                raise FileNotFoundError(
                    "Unable to locate the bundled DeepSeek Harness dsh runtime. "
                    "Install deepseek-harness-runtime-bin."
                ) from exc
            base = resolve_bundled_launch_args(env.get("DSH_RUNTIME_MODE"))
        else:
            base = (str(Path(self.config.dsh_bin).expanduser().resolve()),)

        if self.config.dsh_home is not None:
            if not self.config.dsh_home.strip():
                raise ValueError("HarnessConfig requires a non-empty dsh_home")
            env["DSH_HOME"] = str(Path(self.config.dsh_home).expanduser().resolve())
        elif not env.get("DSH_HOME", "").strip():
            raise ValueError(
                "HarnessConfig requires an explicit dsh_home or non-empty DSH_HOME; "
                "the Python SDK never uses ~/.dsh implicitly"
            )

        if "DSH_MANAGED_DATA_MANIFEST" not in (self.config.env or {}):
            inherited_home = os.environ.get("DSH_HOME", "").strip()
            if not inherited_home or Path(inherited_home).expanduser().resolve() != Path(
                env["DSH_HOME"]
            ).expanduser().resolve():
                env.pop("DSH_MANAGED_DATA_MANIFEST", None)

        patches = tuple(
            argument
            for patch in self.config.patches
            for argument in ("--patch", str(Path(patch).expanduser().resolve()))
        )
        return (*base, "--profile", self.config.profile, *patches)

    def _unsubscribe_notifications(self, subscription_id: str) -> None:
        with self._lock:
            self._notification_subscribers.pop(subscription_id, None)

    def _record_session_relationship_locked(self, notification: Notification) -> None:
        if notification.method != "subagent.started":
            return
        parent_id = notification.payload.get("parentSessionId")
        child_id = notification.payload.get("childSessionId")
        if (
            isinstance(parent_id, str)
            and parent_id
            and isinstance(child_id, str)
            and child_id
            and parent_id != child_id
        ):
            if child_id not in self._session_parents and len(self._session_parents) >= self.config.max_session_relationships:
                self._session_parents.clear()
                raise TransportClosedError("Session relationship limit exceeded")
            self._session_parents[child_id] = parent_id

    def _forget_session_relationship_locked(self, notification: Notification) -> None:
        if notification.method != "subagent.finished":
            return
        child_id = notification.payload.get("childSessionId")
        parent_id = notification.payload.get("parentSessionId")
        if (
            isinstance(child_id, str)
            and child_id
            and isinstance(parent_id, str)
            and parent_id
            and self._session_parents.get(child_id) == parent_id
        ):
            self._session_parents.pop(child_id, None)

    def _notification_belongs_to_session_tree(self, session_id: str) -> NotificationFilter:
        def belongs(notification: Notification) -> bool:
            payload = notification.payload
            if notification.method in {"subagent.started", "subagent.finished"}:
                parent_id = payload.get("parentSessionId")
                if (
                    isinstance(parent_id, str)
                    and self._session_is_descendant_of(parent_id, session_id)
                ):
                    return True
                return payload.get("childSessionId") == session_id
            related_id = payload.get("sessionId")
            return (
                isinstance(related_id, str)
                and self._session_is_descendant_of(related_id, session_id)
            )

        return belongs

    def _session_is_descendant_of(self, session_id: str, root_session_id: str) -> bool:
        with self._lock:
            current = session_id
            visited: set[str] = set()
            while current not in visited:
                if current == root_session_id:
                    return True
                visited.add(current)
                parent = self._session_parents.get(current)
                if parent is None:
                    return False
                current = parent
            return False


class NotificationSubscription:
    def __init__(
        self,
        client: HarnessClient,
        subscription_id: str,
        notifications: queue.Queue[Notification | BaseException],
    ) -> None:
        self._client = client
        self._subscription_id = subscription_id
        self._notifications = notifications
        self._closed = False
        self._terminal_exc: BaseException | None = None
        self._state_lock = threading.Lock()
        self._waiters = 0

    def __enter__(self) -> "NotificationSubscription":
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.close()

    def _fail(self, exc: BaseException) -> None:
        with self._state_lock:
            if self._terminal_exc is None:
                self._terminal_exc = exc
            terminal = self._terminal_exc
        self._client._put_terminal(self._notifications, terminal)

    def close(self) -> None:
        with self._state_lock:
            if self._closed:
                return
            self._closed = True
            waiters = self._waiters
        self._client._unsubscribe_notifications(self._subscription_id)
        # Wake blocked callers; a single sentinel relays through remaining waiters
        # even when max_notification_queue == 1.
        if waiters > 0:
            self._client._put_terminal(self._notifications, TransportClosedError("notification subscription closed"))

    def next(self, timeout_seconds: float | None = None) -> Notification:
        """Read one notification; an optional timeout stops only this local wait."""
        with self._state_lock:
            if self._closed:
                raise TransportClosedError("notification subscription closed")
            remaining = self._waiters
            try:
                item: Notification | BaseException | None = self._notifications.get_nowait()
            except queue.Empty:
                if self._terminal_exc is not None:
                    raise self._terminal_exc
                self._waiters += 1
                item = None
        if item is None:
            try:
                item = self._notifications.get(timeout=timeout_seconds)
            except queue.Empty as exc:
                raise TimeoutError("timed out waiting for an SDK notification") from exc
            finally:
                with self._state_lock:
                    self._waiters = max(0, self._waiters - 1)
                    remaining = self._waiters
        if isinstance(item, BaseException):
            if remaining > 0:
                self._client._put_terminal(self._notifications, item)
            raise item
        return item

    def drain(self, on_notification: Callable[[Notification], None]) -> None:
        while True:
            try:
                item = self._notifications.get_nowait()
            except queue.Empty:
                return
            if isinstance(item, BaseException):
                with self._state_lock:
                    if self._waiters > 0:
                        self._client._put_terminal(self._notifications, item)
                raise item
            on_notification(item)


class _SessionPromptResponse(BaseModel):
    messageId: str


class _WorkingDirectoryResponse(BaseModel):
    cwd: str


class _EmptyResponse(BaseModel):
    pass


def _int_or_none(value: object) -> int | None:
    return value if isinstance(value, int) else None


def _command_execution(value: JsonValue) -> CommandExecution:
    """Decode native command results and report malformed data as a protocol error."""
    try:
        return CommandExecution.model_validate(value)
    except ValidationError as error:
        raise SdkProtocolError("session/query returned an invalid command result") from error
