"""A client for the Hangar API, generated from its OpenAPI document. The standard library only.

    from hangar_sdk import Hangar

    hangar = Hangar("https://hangar.example.com", token=os.environ["HANGAR_TOKEN"])
    env = hangar.environments.create({"name": "ci-42", "template": "default"})
    hangar.environments.wait_for(env["envId"], "ready")
    result = hangar.environments.run(env["envId"], ["make", "test"])
    print(result.exit_code, result.stdout)

`AsyncHangar` has the same methods as coroutines. Every operation in the document is also `call(operation_id, ...)`.
"""

from __future__ import annotations

import asyncio
import base64
import http.client
import json
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, AsyncIterator, Iterable, Iterator, Mapping

from . import _generated as types
from ._generated import OPERATIONS
from .webhooks import SIGNATURE_HEADER, WebhookVerificationError, sign_webhook, verify_webhook

__all__ = [
    "AsyncHangar",
    "DEFAULT_RETRIES",
    "DEFAULT_TIMEOUT",
    "Hangar",
    "HangarError",
    "OPERATIONS",
    "RunResult",
    "SIGNATURE_HEADER",
    "WebhookVerificationError",
    "sign_webhook",
    "types",
    "verify_webhook",
]

__version__ = "0.1.0"

DEFAULT_TIMEOUT = 30.0
"""Seconds one attempt may take in all, from connecting to the last byte of the answer, however slowly it comes
(the TypeScript SDK and the Terraform client wait as long)."""
DEFAULT_RETRIES = 2
"""How many times a GET, HEAD, PUT or DELETE is tried again when the broker could not be reached or answered a
retryable error or a 5xx: after 0.25 s, then 0.5 s, or the Retry-After it sent. Never after a timeout or a 409
(a conflict that asking again does not settle), and not when Retry-After asks for more than 10 s: the error is
raised at once, with `retry_after` saying when to try."""
_IDEMPOTENT = frozenset({"GET", "HEAD", "PUT", "DELETE", "OPTIONS"})
_MAX_RETRY_AFTER = 10.0


class HangarError(Exception):
    """An error the broker answered: its code (`not_found`, `forbidden`, ...), status and whether retrying may help.

    With status 0 the broker did not answer: code `unreachable` (no connection; the cause is `__cause__`) or `timeout`.
    """

    def __init__(self, status: int, code: str, message: str, retryable: bool, request_id: str | None = None, path: str | None = None, retry_after: float | None = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.retryable = retryable
        self.request_id = request_id
        self.path = path
        self.retry_after = retry_after

    def __repr__(self) -> str:
        return f"HangarError({self.status}, {self.code!r}, {self.message!r})"


@dataclass
class RunResult:
    """What a command printed and how it ended."""

    exit_code: int
    stdout: str
    stderr: str
    signal: str | None = None
    timed_out: bool = False


Query = Mapping[str, "str | int | bool | Iterable[str] | None"]


class Hangar:
    def __init__(self, url: str, token: str | None = None, *, timeout: float = DEFAULT_TIMEOUT, retries: int = DEFAULT_RETRIES, headers: Mapping[str, str] | None = None):
        self.base_url = url.rstrip("/")
        self.timeout = timeout
        self.retries = retries
        self._headers = {"user-agent": f"hangar-sdk-python/{__version__}", "accept": "application/json"}
        if token:
            self._headers["authorization"] = f"Bearer {token}"
        self._headers.update(headers or {})
        self.environments = _Environments(self)
        self.webhooks = _Webhooks(self)
        self.zones = _Zones(self)

    def url(self, operation_id: str, params: Mapping[str, Any] | None = None, query: Query | None = None) -> str:
        """The URL an operation is called at."""
        method, path, names, _query, _status, _content, _scope = OPERATIONS[operation_id]
        params = params or {}
        for name in names:
            if name not in params:
                raise TypeError(f"{operation_id} needs {name}")
            path = path.replace("{" + name + "}", urllib.parse.quote(str(params[name]), safe=""))
        pairs: list[tuple[str, str]] = []
        for key, value in (query or {}).items():
            if value is None:
                continue
            values = value if isinstance(value, (list, tuple)) else [value]
            pairs.extend((key, _text(each)) for each in values)
        return self.base_url + path + (f"?{urllib.parse.urlencode(pairs)}" if pairs else "")

    def _open(self, operation_id: str, params: Mapping[str, Any] | None, query: Query | None, body: Any):
        """The broker's answer, tried again as `retries` says; HangarError when it refuses or cannot be reached."""
        method = OPERATIONS[operation_id][0]
        retries = self.retries if method in _IDEMPOTENT else 0
        attempt = 0
        while True:
            try:
                return self._attempt(method, self.url(operation_id, params, query), body)
            except HangarError as error:
                if attempt >= retries or not _worth_retrying(error):
                    raise
                time.sleep(error.retry_after if error.retry_after is not None else 0.25 * 2**attempt)
                attempt += 1

    def _attempt(self, method: str, url: str, body: Any):
        """One attempt: the answer once its headers are in, with its deadline (`_deadline`) still running."""
        data = None
        headers = dict(self._headers)
        if body is not None or method in ("POST", "PUT", "PATCH"):
            data = json.dumps(body if body is not None else {}).encode()
            headers["content-type"] = "application/json"
        request = urllib.request.Request(url, data=data, method=method, headers=headers)
        deadline = _Deadline(self.timeout)
        try:
            response = deadline.opener().open(request, timeout=self.timeout)
            response._deadline = deadline
            return response
        except urllib.error.HTTPError as error:
            deadline.cancel()
            raw = error.read().decode("utf8", "replace")
            try:
                detail = json.loads(raw).get("error") or {}
            except ValueError:
                detail = {"message": raw[:500]}
            after = error.headers.get("retry-after")
            raise HangarError(
                error.code,
                detail.get("code", "internal"),
                detail.get("message") or f"the broker answered {error.code}",
                bool(detail.get("retryable", error.code >= 500)),
                error.headers.get("x-request-id"),
                detail.get("path"),
                float(after) if after and after.isdigit() else None,
            ) from None
        except Exception as error:
            deadline.cancel()
            if deadline.expired or isinstance(error, (TimeoutError, socket.timeout)) or isinstance(getattr(error, "reason", None), (TimeoutError, socket.timeout)):
                raise HangarError(0, "timeout", f"{method} {url} had no answer within {self.timeout} s", True) from error
            if isinstance(error, (urllib.error.URLError, OSError, http.client.HTTPException)):
                raise HangarError(0, "unreachable", f"could not reach {url}: {getattr(error, 'reason', error)}", True) from error
            raise

    def call(self, operation_id: str, params: Mapping[str, Any] | None = None, query: Query | None = None, body: Any = None) -> Any:
        """Calls any operation in the API by its operation id and answers its JSON, within the client's timeout."""
        with self._open(operation_id, params, query, body) as response:
            deadline: _Deadline = response._deadline
            try:
                if OPERATIONS[operation_id][5] != "json":
                    return None
                raw = response.read()
                if deadline.expired:
                    raise TimeoutError
            except Exception as error:
                if deadline.expired or isinstance(error, (TimeoutError, socket.timeout)):
                    raise HangarError(0, "timeout", f"{operation_id} had no answer within {self.timeout} s", True) from error
                raise
            finally:
                deadline.cancel()
            return json.loads(raw or b"null")

    def stream(self, operation_id: str, params: Mapping[str, Any] | None = None, body: Any = None, timeout: float | None = None) -> Iterator[Any]:
        """An operation answering newline-delimited JSON (runCommand), one value per line as it comes.

        `timeout` (seconds) limits each wait for the next line once the stream has started; None waits as long as the
        command runs. Until the answer starts, the client's own timeout applies.
        """
        with self._open(operation_id, params, None, body) as response:
            response._deadline.cancel()
            _set_read_timeout(response, timeout)
            for line in response:
                if line.strip():
                    yield json.loads(line)

    def me(self) -> types.Me:
        return self.call("me")


def _worth_retrying(error: HangarError) -> bool:
    """Whether asking again may help: not after a timeout or a 409, nor when the broker asks to wait too long."""
    if error.code == "timeout" or error.status == 409:
        return False
    if error.retry_after is not None and error.retry_after > _MAX_RETRY_AFTER:
        return False
    return error.retryable or error.status >= 500


class _Deadline:
    """One attempt's deadline over its connection, as a whole: at `seconds` its socket is shut, whatever it waits for.

    A socket timeout alone bounds each wait, so an answer trickling a byte at a time would never time out.
    """

    def __init__(self, seconds: float):
        self.expired = False
        self._sockets: list[socket.socket] = []
        self._lock = threading.Lock()
        self._timer = threading.Timer(seconds, self._expire)
        self._timer.daemon = True
        self._timer.start()

    def _expire(self) -> None:
        with self._lock:
            self.expired = True
            for sock in self._sockets:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def _track(self, sock: socket.socket) -> None:
        with self._lock:
            self._sockets.append(sock)
            expired = self.expired
        if expired:
            self._expire()

    def cancel(self) -> None:
        self._timer.cancel()

    def opener(self) -> urllib.request.OpenerDirector:
        deadline = self

        class Connection(http.client.HTTPConnection):
            def connect(self) -> None:
                super().connect()
                deadline._track(self.sock)

        class SecureConnection(http.client.HTTPSConnection):
            def connect(self) -> None:
                super().connect()
                deadline._track(self.sock)

        class Handler(urllib.request.HTTPHandler):
            def http_open(self, req: urllib.request.Request) -> Any:
                return self.do_open(Connection, req)

        class SecureHandler(urllib.request.HTTPSHandler):
            def https_open(self, req: urllib.request.Request) -> Any:
                return self.do_open(SecureConnection, req, context=self._context)

        return urllib.request.build_opener(Handler, SecureHandler)


def _set_read_timeout(response: Any, timeout: float | None) -> None:
    """Sets the socket timeout of an answer that has started (http.client keeps its socket on `fp.raw`)."""
    sock = getattr(getattr(getattr(response, "fp", None), "raw", None), "_sock", None)
    if sock is not None:
        sock.settimeout(timeout)


def _text(value: Any) -> str:
    return ("true" if value else "false") if isinstance(value, bool) else str(value)


class _Environments:
    def __init__(self, client: Hangar):
        self._c = client

    def list(self, **query: Any) -> types.EnvironmentPage:
        """One page; pass the answer's nextCursor as `cursor` for the next."""
        return self._c.call("listEnvironments", query=query)

    def all(self, **query: Any) -> Iterator[types.Environment]:
        """Every environment the query matches, page after page."""
        cursor = None
        while True:
            page = self._c.call("listEnvironments", query={**query, **({"cursor": cursor} if cursor else {})})
            yield from page["items"]
            cursor = page.get("nextCursor")
            if not cursor:
                return

    def create(self, body: types.CreateEnvironmentRequest) -> types.Environment:
        return self._c.call("createEnvironment", body=body)

    def get(self, env: str) -> types.Environment:
        return self._c.call("getEnvironment", {"env": env})

    def rename(self, env: str, name: str) -> types.Environment:
        return self._c.call("renameEnvironment", {"env": env}, body={"name": name})

    def delete(self, env: str, *, keep_disk: bool = False, keep_snapshots: bool = False) -> types.Environment:
        return self._c.call("deleteEnvironment", {"env": env}, {"keepDisk": keep_disk or None, "keepSnapshots": keep_snapshots or None})

    def pause(self, env: str, level: str | None = None) -> types.Environment:
        return self._c.call("pauseEnvironment", {"env": env}, body={"level": level} if level else {})

    def resume(self, env: str) -> types.Environment:
        return self._c.call("resumeEnvironment", {"env": env}, body={})

    def fork(self, env: str, body: types.ForkRequest) -> types.ForkResponse:
        return self._c.call("forkEnvironment", {"env": env}, body=body)

    def snapshot(self, env: str, body: types.SaveSnapshotRequest) -> types.Snapshot:
        return self._c.call("saveSnapshot", {"env": env}, body=body)

    def snapshots(self, env: str) -> list[types.Snapshot]:
        return self._c.call("listSnapshots", {"env": env})["items"]

    def restore(self, env: str, body: types.RestoreSnapshotRequest) -> types.Environment:
        return self._c.call("restoreSnapshot", {"env": env}, body=body)

    def share(self, env: str, body: types.ShareRequest) -> types.ShareList:
        return self._c.call("share", {"env": env}, body=body)

    def unshare(self, env: str, subject: str) -> types.ShareList:
        return self._c.call("unshare", {"env": env, "subject": subject})

    def run_stream(self, env: str, command: list[str] | types.RunRequest, *, timeout: float | None = None) -> Iterator[types.RunEvent]:
        """A command's output as it comes (stdout and stderr base64 in `data`), then its exit."""
        body = {"argv": list(command)} if isinstance(command, (list, tuple)) else command
        return self._c.stream("runCommand", {"env": env}, body, timeout)

    def run(self, env: str, command: list[str] | types.RunRequest, *, timeout: float | None = None) -> RunResult:
        """Runs a command to its end and answers its output and exit."""
        out: dict[str, list[bytes]] = {"stdout": [], "stderr": []}
        result = RunResult(-1, "", "")
        for event in self.run_stream(env, command, timeout=timeout):
            channel = event["channel"]
            if channel in out:
                out[channel].append(base64.b64decode(event["data"]))
            elif channel == "exit":
                result.exit_code = event["code"]
                result.signal = event.get("signal")
                result.timed_out = bool(event.get("timedOut"))
            elif channel == "error":
                raise HangarError(500, event["code"], event["message"], False)
        result.stdout = b"".join(out["stdout"]).decode("utf8", "replace")
        result.stderr = b"".join(out["stderr"]).decode("utf8", "replace")
        return result

    def wait_for(self, env: str, states: str | Iterable[str], *, timeout: float = 600, interval: float = 1.0) -> types.Environment:
        """Polls until the environment is in one of `states`; a failed one raises, unless asked for."""
        wanted = {states} if isinstance(states, str) else set(states)
        deadline = time.monotonic() + timeout
        while True:
            current = self.get(env)
            if current["state"] in wanted:
                return current
            if current["state"] == "failed":
                raise HangarError(409, "conflict", f"{env} failed: {current.get('message', 'no message')}", False)
            if time.monotonic() > deadline:
                raise HangarError(0, "timeout", f"{env} is still {current['state']}", True)
            time.sleep(interval)

    def preview(self, env: str, port: int, visibility: str | None = None) -> types.ExposedPort:
        """Exposes a port for previews (privately unless `visibility` says otherwise)."""
        return self._c.call("exposePort", {"env": env}, body={"port": port, **({"visibility": visibility} if visibility else {})})

    def ports(self, env: str) -> list[types.ExposedPort]:
        return self._c.call("listPorts", {"env": env})["items"]

    def close_port(self, env: str, port: int) -> None:
        self._c.call("closePort", {"env": env, "port": port})

    def share_link(self, env: str, port: int, expires_in: str | None = None) -> types.PreviewLink:
        """A share link to a port exposed to links; its URL carries its secret and is shown only now."""
        return self._c.call("createPreviewLink", {"env": env, "port": port}, body={"expiresIn": expires_in} if expires_in else {})


class _Webhooks:
    def __init__(self, client: Hangar):
        self._c = client

    def list(self) -> list[types.Webhook]:
        return self._c.call("listWebhooks")["items"]

    def create(self, body: types.WebhookRequest) -> types.WebhookCreated:
        """The answer's `secret` signs every delivery; it is shown only now."""
        return self._c.call("createWebhook", body=body)

    def get(self, webhook: str) -> types.Webhook:
        return self._c.call("getWebhook", {"webhook": webhook})

    def update(self, webhook: str, body: types.WebhookUpdate) -> types.Webhook:
        return self._c.call("updateWebhook", {"webhook": webhook}, body=body)

    def delete(self, webhook: str) -> None:
        self._c.call("deleteWebhook", {"webhook": webhook})

    def test(self, webhook: str) -> types.WebhookDelivery:
        return self._c.call("testWebhook", {"webhook": webhook})

    def rotate(self, webhook: str) -> types.WebhookCreated:
        return self._c.call("rotateWebhookSecret", {"webhook": webhook})

    def deliveries(self, webhook: str) -> list[types.WebhookDelivery]:
        return self._c.call("listWebhookDeliveries", {"webhook": webhook})["items"]

    def redeliver(self, webhook: str, delivery: str) -> types.WebhookDelivery:
        return self._c.call("redeliverWebhook", {"webhook": webhook, "delivery": delivery})


class _Zones:
    def __init__(self, client: Hangar):
        self._c = client

    def list(self, env: str) -> list[types.Zone]:
        return self._c.call("listZones", {"env": env})["items"]

    def release(self, env: str, zone: str) -> types.Zone:
        return self._c.call("releaseZone", {"env": env, "zone": zone})

    def requests(self) -> list[types.ZoneApproval]:
        return self._c.call("listZoneRequests")["items"]


class _Async:
    """Each method of the object it wraps as a coroutine, run in a worker thread; generators become async iterators."""

    def __init__(self, inner: Any):
        self._inner = inner

    def __getattr__(self, name: str) -> Any:
        target = getattr(self._inner, name)
        if isinstance(target, (_Environments, _Webhooks, _Zones)):
            return _Async(target)
        if not callable(target):
            return target
        if name in ("all", "run_stream", "stream"):
            return lambda *args, **kwargs: _iterate(target, *args, **kwargs)

        async def method(*args: Any, **kwargs: Any) -> Any:
            return await asyncio.to_thread(target, *args, **kwargs)

        return method


async def _iterate(target: Any, *args: Any, **kwargs: Any) -> AsyncIterator[Any]:
    iterator = await asyncio.to_thread(lambda: iter(target(*args, **kwargs)))
    done = object()
    while True:
        item = await asyncio.to_thread(next, iterator, done)
        if item is done:
            return
        yield item


class AsyncHangar(_Async):
    """`Hangar`, with every call a coroutine: `await hangar.environments.get("web")`, `async for env in hangar.environments.all()`."""

    def __init__(self, url: str, token: str | None = None, **options: Any):
        super().__init__(Hangar(url, token, **options))
