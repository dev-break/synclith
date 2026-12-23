"""HTTP layer shared by both applications."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, FastAPI, Response
from fastapi.exceptions import RequestValidationError
from pydantic import Field
from sqlalchemy import text
from starlette.middleware.gzip import GZipMiddleware
from starlette.requests import HTTPConnection, Request
from starlette.responses import FileResponse, JSONResponse
from starlette.staticfiles import StaticFiles
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .domain import (
    CamelModel,
    Domain,
    DomainError,
    InvoiceInput,
    Principal,
    ReferenceEdit,
)
from .models import REFERENCE_TABLES
from .seed import ORGANIZATIONS, USERS

SESSION_COOKIE = "halden_session"
WORKSPACE_COOKIE = "halden_workspace"
LATENCY_COOKIE = "halden_latency"
MAX_LATENCY_MS = 2000

CONTENT_SECURITY_POLICY = "; ".join(
    (
        "default-src 'self'",
        # Cloudflare Web Analytics, which the public demos are behind. It reports to our own domain.
        "script-src 'self' https://static.cloudflareinsights.com",
        "img-src 'self' data:",
        "style-src 'self' 'unsafe-inline'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    )
)


class SignIn(CamelModel):
    user_id: Annotated[str, Field(max_length=40)]


class ChangeRequest(CamelModel):
    datasets: Annotated[list[str], Field(min_length=1, max_length=20)]


class RoleRequest(CamelModel):
    role: Literal["manager", "accountant", "auditor"]


class LatencyRequest(CamelModel):
    milliseconds: Annotated[int, Field(ge=0, le=MAX_LATENCY_MS)]


def principal_of(connection: HTTPConnection) -> Principal | None:
    domain: Domain = connection.app.state.domain
    return domain.principal(connection.cookies.get(SESSION_COOKIE))


def signed_in(request: Request) -> Principal:
    principal = principal_of(request)
    if principal is None:
        raise DomainError(401, "unauthenticated", "Sign in first.")
    return principal


CurrentUser = Annotated[Principal, Depends(signed_in)]


def create_app(
    domain: Domain, mode: Literal["baseline", "optimized"], extend: Callable[[FastAPI], None]
) -> FastAPI:
    app = FastAPI(title=f"Halden ({mode})", docs_url=None, redoc_url=None, openapi_url=None)
    router = APIRouter(prefix="/api")
    settings = domain.settings

    def describe(principal: Principal) -> dict[str, Any]:
        return {
            "mode": mode,
            "user": {
                "id": principal.user_id,
                "name": principal.name,
                "role": principal.role,
                "organization": ORGANIZATIONS[principal.org],
            },
            "datasets": [name for name in REFERENCE_TABLES if principal.may_read(name)],
            **domain.hooks.describe_session(principal),
        }

    @router.get("/users")
    def list_users() -> list[dict[str, str]]:
        return [
            {"id": u["id"], "name": u["name"], "organization": ORGANIZATIONS[u["org"]]}
            for u in USERS
        ]

    @router.get("/session")
    def read_session(user: CurrentUser) -> dict[str, Any]:
        return describe(user)

    @router.post("/session")
    def create_session(body: SignIn, request: Request, response: Response) -> dict[str, Any]:
        previous = request.cookies.get(SESSION_COOKIE)
        if previous:
            domain.sign_out(previous)
        workspace_id, token = domain.sign_in(request.cookies.get(WORKSPACE_COOKIE), body.user_id)
        secure = request.url.scheme == "https"
        for name, value in ((SESSION_COOKIE, token), (WORKSPACE_COOKIE, workspace_id)):
            response.set_cookie(
                name,
                value,
                max_age=settings.workspace_ttl_hours * 3600,
                httponly=True,
                samesite="lax",
                secure=secure,
            )
        principal = domain.principal(token)
        assert principal is not None
        return describe(principal)

    @router.delete("/session", status_code=204)
    def delete_session(request: Request, response: Response) -> None:
        domain.sign_out(request.cookies.get(SESSION_COOKIE, ""))
        response.delete_cookie(SESSION_COOKIE)

    @router.get("/invoices")
    def list_invoices(user: CurrentUser) -> list[dict[str, Any]]:
        return domain.invoices(user)

    @router.post("/invoices", status_code=201)
    def create_invoice(user: CurrentUser, body: InvoiceInput) -> dict[str, Any]:
        return domain.create_invoice(user, body)

    @router.put("/reference-admin/{dataset}/{code}", status_code=204)
    def edit_reference(user: CurrentUser, dataset: str, code: str, body: ReferenceEdit) -> None:
        domain.edit_reference(user, dataset, code, body)

    # -- Controls of the Performance Lab ------------------------------------------------------

    @router.post("/lab/changes", status_code=204)
    def change_reference(user: CurrentUser, body: ChangeRequest) -> None:
        domain.change_as_somebody_else(user.workspace_id, body.datasets)

    @router.put("/lab/role", status_code=204)
    def change_role(user: CurrentUser, body: RoleRequest) -> None:
        domain.change_role(user, body.role)

    @router.post("/lab/reset", status_code=204)
    def reset(user: CurrentUser) -> None:
        domain.reset(user.workspace_id)

    @router.get("/config")
    async def read_config(request: Request) -> dict[str, Any]:
        return {
            "mode": mode,
            "counterpartUrl": settings.counterpart_url,
            "latencyMs": latency_of(request, settings.default_latency_ms),
        }

    @router.put("/lab/latency", status_code=204)
    def set_latency(body: LatencyRequest, response: Response) -> None:
        response.set_cookie(
            LATENCY_COOKIE, str(body.milliseconds), max_age=24 * 3600, samesite="lax", httponly=True
        )

    app.include_router(router)
    app.state.domain = domain
    extend(app)

    @app.get("/healthz", include_in_schema=False)
    def health() -> dict[str, str]:
        with domain.database.session() as session:
            session.execute(text("SELECT 1"))
        return {"status": "ok", "mode": mode}

    @app.api_route("/api/{path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH"])
    def unknown_endpoint(path: str) -> None:
        raise DomainError(404, "not_found", "No such endpoint.")

    if settings.static_dir is not None:
        serve_frontend(app, settings.static_dir)

    @app.exception_handler(DomainError)
    async def on_domain_error(_request: Request, error: DomainError) -> JSONResponse:
        return JSONResponse(error.body, status_code=error.status)

    @app.exception_handler(RequestValidationError)
    async def on_invalid_request(_request: Request, error: RequestValidationError) -> JSONResponse:
        # FastAPI's own answer repeats the input. Python's parser accepts NaN, which cannot be
        # written back as JSON, so {"userId": NaN} would end as a server error.
        fields = {
            ".".join(str(part) for part in item["loc"][1:]): str(item["msg"])
            for item in error.errors()
        }
        invalid = DomainError(422, "validation", "Check the marked fields.", fields=fields)
        return JSONResponse(invalid.body, status_code=invalid.status)

    app.add_middleware(LabMiddleware, default_latency_ms=settings.default_latency_ms)
    app.add_middleware(SecurityMiddleware)
    app.add_middleware(GZipMiddleware, minimum_size=500, compresslevel=5)
    return app


def serve_frontend(app: FastAPI, directory: Path) -> None:
    app.mount("/assets", StaticFiles(directory=directory / "assets"), name="assets")
    files = {path.name for path in directory.iterdir() if path.is_file()}

    @app.get("/{path:path}", include_in_schema=False)
    def page(path: str) -> FileResponse:
        if path in files and path != "index.html":
            return FileResponse(directory / path, headers={"Cache-Control": "max-age=3600"})
        # Client-side routes are all served by the same document.
        return FileResponse(directory / "index.html", headers={"Cache-Control": "no-cache"})


def latency_of(connection: HTTPConnection, default: int) -> int:
    raw = connection.cookies.get(LATENCY_COOKIE, "")
    # Cookies are input like any other. int() refuses numbers of several thousand digits
    # with an exception, which would fail every request of that browser.
    if not (raw.isascii() and raw.isdecimal() and len(raw) <= 6):
        return default
    return min(int(raw), MAX_LATENCY_MS)


class LabMiddleware:
    """Simulated latency and server timing, identical for every API request of both demos."""

    def __init__(self, app: ASGIApp, default_latency_ms: int) -> None:
        self.app = app
        self.default = default_latency_ms

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket") or not scope["path"].startswith("/api/"):
            await self.app(scope, receive, send)
            return
        latency = latency_of(HTTPConnection(scope), self.default)
        if latency:
            await asyncio.sleep(latency / 1000)
        started = time.perf_counter()

        async def timed_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                duration = (time.perf_counter() - started) * 1000
                timing = f"app;dur={duration:.2f}, simulated;dur={latency}"
                message["headers"] = [*message["headers"], (b"server-timing", timing.encode())]
            await send(message)

        await self.app(scope, receive, timed_send)


class SecurityMiddleware:
    HEADERS = (
        (b"content-security-policy", CONTENT_SECURITY_POLICY.encode()),
        (b"x-content-type-options", b"nosniff"),
        (b"referrer-policy", b"same-origin"),
    )

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def secured_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                message["headers"] = [*message["headers"], *self.HEADERS]
            await send(message)

        request = Request(scope)
        origin = request.headers.get("origin")
        if (
            request.method not in ("GET", "HEAD", "OPTIONS")
            and origin is not None
            and urlsplit(origin).netloc != request.headers.get("host")
        ):
            error = DomainError(403, "forbidden_origin", "Cross-site requests are not accepted.")
            await JSONResponse(error.body, status_code=403)(scope, receive, secured_send)
            return
        await self.app(scope, receive, secured_send)
