"""The reference application in Python. README.md in this folder's parent describes it.

DATABASE_URL=sqlite:///test.db uvicorn --app-dir conformance/servers/python app:app
"""

from __future__ import annotations

import json
import os
import threading
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from sqlalchemy import Connection, create_engine, event, text
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.requests import HTTPConnection, Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.websockets import WebSocket
from synclith import StaleReferenceError, Synclith, View
from synclith.sqlalchemy import SQLAlchemyVersionStore
from synclith.starlette import create_app, stale_reference_handler

engine = create_engine(os.environ["DATABASE_URL"])
if engine.dialect.name == "sqlite":

    @event.listens_for(engine, "connect")
    def configure(connection: Any, _record: Any) -> None:
        connection.execute("PRAGMA busy_timeout=5000")
        connection.execute("PRAGMA journal_mode=WAL")


FACTS = {
    ("countries", ""): ["KZ", "DE"],
    ("departments", "acme"): ["Finance"],
    ("departments", "globex"): ["Research"],
    ("limits", ""): 100,
    ("payroll", ""): ["secret salary"],
    ("labels", ""): "Затраты",
    ("currencies", ""): ["KZT"],
}
USERS = {
    "alice": ("acme", "manager", ["write", "read"]),
    "bob": ("acme", "clerk", ["read"]),
    "eve": ("globex", "clerk", ["read", "write"]),
}


@dataclass(frozen=True)
class User:
    name: str
    org: str
    role: str
    grants: frozenset[str]


# With signals, polls are so rare that only a signal can bring the news.
SIGNALS = os.environ.get("SIGNALS") == "1"
store = SQLAlchemyVersionStore(engine, notify=SIGNALS)
sync: Synclith[User] = Synclith(
    store,
    identify=lambda user: f"{user.org}:{user.name}",
    secret="conformance",
    poll_interval=60 if SIGNALS else 0.05,
    heartbeat_interval=0.25,
)


#: Loaders that keep what they have read until they are released.
held: dict[str, threading.Event] = {}
waiting = 0


def fact(dataset: str, org: str = "") -> Any:
    global waiting
    value = read_fact(dataset, org)
    if dataset in held:
        waiting += 1
        held[dataset].wait(10)
        waiting -= 1
    return value


def read_fact(dataset: str, org: str) -> Any:
    with engine.connect() as connection:
        failing = text("SELECT 1 FROM failures WHERE dataset = :dataset")
        if connection.execute(failing, {"dataset": dataset}).first():
            raise RuntimeError(f"{dataset} is broken, and the password is hunter2")
        found = text("SELECT value FROM facts WHERE dataset = :dataset AND org = :org")
        return json.loads(connection.execute(found, {"dataset": dataset, "org": org}).scalar_one())


sync.register("countries", lambda: fact("countries"))
sync.register(
    "departments",
    lambda view: fact("departments", view.partition),
    partition=lambda user: user.org,
)
sync.register(
    "limits",
    lambda view: {"role": view.scope, "limit": fact("limits")},
    scope=lambda user: user.role,
    access=lambda user: user.role != "guest",
)
sync.register(
    "payroll", lambda: fact("payroll"), schema=3, access=lambda user: user.role == "manager"
)


def labels(view: View) -> Any:
    return {"text": fact("labels"), "grants": sorted(view.scope["права"])}


sync.register(
    "labels",
    labels,
    partition=lambda user: user.org,
    scope=lambda user: {"язык": "қазақша", "права": user.grants, "n": [1, None, True]},
)


def find_user(name: str | None) -> User | None:
    if name == "banned":
        raise HTTPException(403)
    query = text("SELECT org, role, grants FROM users WHERE name = :name AND active = 1")
    with engine.connect() as connection:
        row = connection.execute(query, {"name": name or ""}).first()
    return row and User(name or "", row[0], row[1], frozenset(json.loads(row[2])))


def from_request(connection: HTTPConnection) -> User | None:
    header = connection.headers.get("authorization", "")
    return find_user(header.removeprefix("Bearer ") or connection.cookies.get("user"))


def from_socket(socket: WebSocket, token: str | None) -> User | None:
    return find_user(token or socket.cookies.get("user"))


def put(connection: Connection, dataset: str, org: str, value: Any) -> None:
    statement = text(
        "INSERT INTO facts VALUES (:dataset, :org, :value) "
        "ON CONFLICT (dataset, org) DO UPDATE SET value = excluded.value"
    )
    connection.execute(statement, {"dataset": dataset, "org": org, "value": json.dumps(value)})


def put_user(connection: Connection, name: str, org: str, role: str, grants: list[str]) -> None:
    statement = text(
        "INSERT INTO users VALUES (:name, :org, :role, :grants, 1) ON CONFLICT (name) DO UPDATE "
        "SET role = excluded.role, grants = excluded.grants, active = 1"
    )
    values = {"name": name, "org": org, "role": role, "grants": json.dumps(grants)}
    connection.execute(statement, values)


def prepare() -> None:
    store.create_tables()
    with engine.begin() as connection:
        for statement in (
            "CREATE TABLE IF NOT EXISTS facts (dataset TEXT, org TEXT, value TEXT NOT NULL, "
            "PRIMARY KEY (dataset, org))",
            "CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, org TEXT, role TEXT, "
            "grants TEXT, active INTEGER)",
            "CREATE TABLE IF NOT EXISTS failures (dataset TEXT PRIMARY KEY)",
        ):
            connection.execute(text(statement))
        if connection.execute(text("SELECT count(*) FROM facts")).scalar_one() == 0:
            seed(connection)


def seed(connection: Connection) -> None:
    connection.execute(text("DELETE FROM failures"))
    for (dataset, org), value in FACTS.items():
        put(connection, dataset, org, value)
    for name, (org, role, grants) in USERS.items():
        put_user(connection, name, org, role, grants)


def reset(_body: dict[str, Any]) -> None:
    with engine.begin() as connection:
        seed(connection)
        sync.bump(*sync.datasets, tx=connection)
        for name, (org, _role, _grants) in USERS.items():
            sync.access_changed(f"{org}:{name}", tx=connection)


def change(body: dict[str, Any]) -> None:
    dataset, org = body["dataset"], body.get("org")
    with engine.connect() as connection:
        put(connection, dataset, org or "", body["value"])
        sync.bump(dataset, partition=org, tx=connection)
        if body.get("commit", True):
            connection.commit()
        else:
            connection.rollback()
    sync.nudge()


def change_user(body: dict[str, Any]) -> None:
    name = body["name"]
    org, role, grants = USERS[name]
    with engine.begin() as connection:
        put_user(connection, name, org, body.get("role", role), body.get("grants", grants))
        if not body.get("active", True):
            statement = text("UPDATE users SET active = 0 WHERE name = :name")
            connection.execute(statement, {"name": name})
        sync.access_changed(f"{org}:{name}", tx=connection)


def fail(body: dict[str, Any]) -> None:
    statement = (
        "INSERT INTO failures VALUES (:dataset) ON CONFLICT DO NOTHING"
        if body["failing"]
        else "DELETE FROM failures WHERE dataset = :dataset"
    )
    with engine.begin() as connection:
        connection.execute(text(statement), {"dataset": body["dataset"]})


def hold(body: dict[str, Any]) -> None:
    if body["held"]:
        held[body["dataset"]] = threading.Event()
    else:
        held.pop(body["dataset"]).set()


def touch(body: dict[str, Any]) -> None:
    with engine.begin() as connection:
        sync.bump(*body["datasets"], tx=connection)


async def rotate(_body: dict[str, Any]) -> None:
    await sync.rotate_epoch()


async def offer_currencies(body: dict[str, Any]) -> None:
    # On the event loop, where the connections are.
    if body["offered"] and "currencies" not in sync.datasets:
        sync.register("currencies", lambda: fact("currencies"))
    elif not body["offered"] and "currencies" in sync.datasets:
        sync.unregister("currencies")


def control(action: Callable[[dict[str, Any]], Awaitable[None] | None]) -> Any:
    async def endpoint(request: Request) -> Response:
        body = await request.json()
        result = (
            await action(body)  # type: ignore[misc]
            if action in (rotate, offer_currencies)
            else await run_in_threadpool(action, body)
        )
        assert result is None
        return Response(status_code=204)

    return endpoint


async def order(request: Request) -> Response:
    """A critical operation that depends on the datasets named in the request."""
    body = await request.json()

    def work() -> None:
        user = from_request(request)
        assert user is not None
        with engine.begin() as connection:
            sync.require_current(user, body["versions"], datasets=body["datasets"], tx=connection)

    await run_in_threadpool(work)
    return JSONResponse({"ok": True})


async def stats(_request: Request) -> Response:
    counters = {"connections": len(sync.connections), "waiting": waiting}
    return JSONResponse({**sync.metrics.snapshot(), **counters})


prepare()
app = Starlette(
    routes=[
        Mount(
            "/ref",
            create_app(
                sync,
                from_request,
                authenticate_socket=from_socket,
                hello_timeout=0.5,
                allowed_origins=json.loads(os.environ.get("ALLOWED_ORIGINS", "null")),
            ),
        ),
        *(
            Route(f"/control/{name}", control(action), methods=["POST"])
            for name, action in {
                "reset": reset,
                "change": change,
                "user": change_user,
                "fail": fail,
                "hold": hold,
                "touch": touch,
                "rotate": rotate,
                "currencies": offer_currencies,
            }.items()
        ),
        Route("/orders", order, methods=["POST"]),
        Route("/stats", stats),
    ],
    exception_handlers={StaleReferenceError: stale_reference_handler},
)
