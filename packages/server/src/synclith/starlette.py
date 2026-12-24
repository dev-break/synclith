"""HTTP and WebSocket endpoints for Starlette and FastAPI."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
from collections.abc import Awaitable, Callable, Collection
from typing import Any, TypeVar
from urllib.parse import urlsplit

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.requests import ClientDisconnect, HTTPConnection, Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route, WebSocketRoute
from starlette.websockets import WebSocket, WebSocketDisconnect

from .core import PROTOCOL_VERSION, Synclith
from .errors import ContextMismatchError, ProtocolError, StaleReferenceError

P = TypeVar("P")

Authenticate = Callable[[HTTPConnection], P | Awaitable[P | None] | None]
AuthenticateSocket = Callable[[WebSocket, str | None], P | Awaitable[P | None] | None]

MAX_BODY_BYTES = 64 * 1024
MAX_HELLO_CHARS = 16 * 1024

# Application-defined WebSocket close codes (RFC 6455 reserves 4000-4999 for this).
CLOSE_BAD_REQUEST = 4400
CLOSE_UNAUTHENTICATED = 4401
CLOSE_FORBIDDEN_ORIGIN = 4403
CLOSE_CONTEXT_MISMATCH = 4409


def create_app(
    sync: Synclith[P],
    authenticate: Authenticate[P],
    *,
    authenticate_socket: AuthenticateSocket[P] | None = None,
    allowed_origins: Collection[str] | None = None,
    hello_timeout: float = 10.0,
) -> Starlette:
    """Build an ASGI application serving the Synclith protocol.

    Mount it wherever it fits::

        app.mount("/api/synclith", create_app(sync, authenticate=current_user))

    Args:
        authenticate: Turns a request into your principal. ``None``, or an
            ``HTTPException`` with status 401 or 403, means "not signed in". Sync functions
            run in a worker thread.
        authenticate_socket: Same for WebSockets, plus the token from the client's first
            message. Needed only when you authenticate with headers, which browsers cannot
            set on WebSockets. By default ``authenticate`` is used, which suits cookies.
        allowed_origins: Origins that may open the WebSocket. Defaults to the origin the
            application is served from. Browsers do not apply CORS to WebSockets, so
            without this check any website could connect with your user's cookies.
    """
    if isinstance(allowed_origins, str):
        # A string is a collection of its substrings. "https://app.example.com" would let
        # "https://app.example.co" in, a domain somebody else can register.
        allowed_origins = (allowed_origins,)

    async def resolve(function: Callable[..., Any], *args: Any) -> P | None:
        try:
            if inspect.iscoroutinefunction(function):
                return await function(*args)  # type: ignore[no-any-return]
            principal = await run_in_threadpool(function, *args)
            if inspect.isawaitable(principal):
                principal = await principal
            return principal  # type: ignore[no-any-return]
        except HTTPException as error:
            # FastAPI-style dependencies raise instead of returning None.
            if error.status_code in (401, 403):
                return None
            raise

    async def require(request: Request) -> P:
        principal = await resolve(authenticate, request)
        if principal is None:
            sync.metrics.record("unauthenticated_requests")
            raise ProtocolError("unauthenticated", "Sign in first.", status=401)
        return principal

    async def sync_endpoint(request: Request) -> Response:
        principal = await require(request)
        body = b""
        try:
            async for chunk in request.stream():
                body += chunk
                if len(body) > MAX_BODY_BYTES:
                    raise ProtocolError(
                        "payload_too_large", "Request body is too large.", status=413
                    )
        except ClientDisconnect:
            # Normal: the tab was closed or the user signed out. Nobody reads the answer.
            return Response(status_code=400)
        try:
            payload = _loads(body)
        except (ValueError, RecursionError) as error:
            # RecursionError: a body of nothing but opening brackets is valid JSON so far,
            # and the parser gives up on it differently.
            raise ProtocolError("bad_request", "Request body is not valid JSON.") from error
        return Response(
            await sync.handle_sync(principal, payload),
            media_type="application/json",
            headers={"Cache-Control": "no-store"},
        )

    async def manifest_endpoint(request: Request) -> Response:
        principal = await require(request)
        return JSONResponse(
            {
                "protocol": PROTOCOL_VERSION,
                "context": sync.context_key(principal),
                "versions": await sync.versions(principal),
            },
            headers={"Cache-Control": "no-store"},
        )

    async def dataset_endpoint(request: Request) -> Response:
        """One dataset with a standard ETag, for clients that do not use the library."""
        principal = await require(request)
        name = request.path_params["name"]
        headers = {"Cache-Control": "private, no-cache", "Vary": "Cookie, Authorization"}
        version = (await sync.versions(principal)).get(name)
        if version is not None and _etag_matches(request.headers.get("if-none-match"), version):
            return Response(status_code=304, headers={**headers, "ETag": f'"{version}"'})
        result = await sync.fetch(principal, name)
        if result is None:
            raise ProtocolError("unavailable", "No such dataset.", status=404)
        version, data = result
        return Response(
            data, media_type="application/json", headers={**headers, "ETag": f'"{version}"'}
        )

    async def socket_endpoint(socket: WebSocket) -> None:
        await socket.accept()
        if not _origin_allowed(socket, allowed_origins):
            sync.metrics.record("rejected_origins")
            await _close(socket, CLOSE_FORBIDDEN_ORIGIN, "Origin not allowed")
            return
        try:
            hello = await _receive_hello(socket, hello_timeout)
        except ProtocolError as error:
            await _close(socket, CLOSE_BAD_REQUEST, error.message)
            return
        except WebSocketDisconnect:
            return

        async def authenticate_again() -> P | None:
            if authenticate_socket is not None:
                return await resolve(authenticate_socket, socket, hello.get("token"))
            return await resolve(authenticate, socket)

        principal = await authenticate_again()
        if principal is None:
            sync.metrics.record("unauthenticated_connections")
            await _close(socket, CLOSE_UNAUTHENTICATED, "Sign in first")
            return
        try:
            sync.check_client(principal, hello)
        except ContextMismatchError as error:
            await _close(socket, CLOSE_CONTEXT_MISMATCH, error.message)
            return
        except ProtocolError as error:
            await _close(socket, CLOSE_BAD_REQUEST, error.message)
            return

        async with sync.connect(
            principal, socket.send_json, reauthenticate=authenticate_again
        ) as connection:
            reader = asyncio.create_task(_drain(socket))
            closed = asyncio.create_task(connection.closed.wait())
            try:
                await asyncio.wait({reader, closed}, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in (reader, closed):
                    task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await task
        if connection.revoked:
            await _close(socket, CLOSE_UNAUTHENTICATED, "Session ended")
        elif connection.closed.is_set():
            await _close(socket, 1011, "Delivery failed")

    async def on_protocol_error(_request: Request, error: Exception) -> Response:
        assert isinstance(error, ProtocolError)  # noqa: S101
        return JSONResponse(
            error.to_dict(), status_code=error.status, headers={"Cache-Control": "no-store"}
        )

    return Starlette(
        routes=[
            Route("/sync", sync_endpoint, methods=["POST"]),
            Route("/manifest", manifest_endpoint, methods=["GET"]),
            Route("/datasets/{name}", dataset_endpoint, methods=["GET"]),
            WebSocketRoute("/events", socket_endpoint),
        ],
        exception_handlers={ProtocolError: on_protocol_error},
    )


def stale_reference_handler(_request: Request, error: Exception) -> Response:
    """Exception handler: ``app.add_exception_handler(StaleReferenceError, ...)``."""
    assert isinstance(error, StaleReferenceError)  # noqa: S101
    return JSONResponse(
        error.to_dict(), status_code=error.status, headers={"Cache-Control": "no-store"}
    )


def _etag_matches(header: str | None, version: str) -> bool:
    """Whether ``If-None-Match`` names the current version.

    The comparison is weak, as RFC 9110 asks for: a proxy that compresses the response turns
    ``"v"`` into ``W/"v"``, and the client sends that back. Versions contain no commas.
    """
    if header is None:
        return False
    for candidate in header.split(","):
        tag = candidate.strip().removeprefix("W/")
        if tag in ("*", f'"{version}"'):
            return True
    return False


def _origin_allowed(socket: WebSocket, allowed: Collection[str] | None) -> bool:
    origin = socket.headers.get("origin")
    if origin is None:
        return True  # Not a browser, so there are no ambient credentials to abuse.
    if allowed is not None:
        return origin in allowed
    # An opaque origin ("null") has no host. It must not match a request without Host.
    host = urlsplit(origin).netloc.lower()
    return bool(host) and host == socket.headers.get("host", "").lower()


def _loads(text: str | bytes) -> Any:
    """Parse JSON, without the ``NaN`` and ``Infinity`` that only Python considers part of it."""

    def refuse(constant: str) -> None:
        raise ValueError(f"{constant} is not JSON")

    return json.loads(text, parse_constant=refuse)


async def _receive_hello(socket: WebSocket, timeout: float) -> dict[str, Any]:  # noqa: ASYNC109
    try:
        async with asyncio.timeout(timeout):
            text = await socket.receive_text()
        hello = _loads(text) if len(text) <= MAX_HELLO_CHARS else None
    except (TimeoutError, ValueError, KeyError, RecursionError) as error:
        raise ProtocolError("bad_request", "Expected a hello message") from error
    if not isinstance(hello, dict) or hello.get("type") != "hello":
        raise ProtocolError("bad_request", "Expected a hello message")
    # The token goes to the application's own code, which expects text or nothing.
    if not isinstance(hello.get("token"), str | None):
        raise ProtocolError("bad_request", "Expected a hello message")
    return hello


async def _drain(socket: WebSocket) -> None:
    """Clients have nothing to say after the hello. Reading only detects disconnects."""
    with contextlib.suppress(WebSocketDisconnect, RuntimeError):
        while (await socket.receive())["type"] != "websocket.disconnect":
            pass


async def _close(socket: WebSocket, code: int, reason: str) -> None:
    with contextlib.suppress(RuntimeError, WebSocketDisconnect):
        await socket.close(code, reason)
