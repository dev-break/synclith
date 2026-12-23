"""Halden with Synclith. Everything the integration needs on the server is in this file."""

from __future__ import annotations

import contextlib

from fastapi import FastAPI
from halden.config import Settings
from halden.domain import (
    AUDIENCE,
    Domain,
    Hooks,
    InvoiceInput,
    Principal,
    audience_of,
    load_reference,
)
from halden.models import REFERENCE_TABLES, Database
from halden.seed import USERS
from halden.web import SESSION_COOKIE, CurrentUser, create_app
from sqlalchemy.orm import Session
from starlette.requests import HTTPConnection
from synclith import StaleReferenceError, Synclith, View
from synclith.sqlalchemy import SQLAlchemyVersionStore, track
from synclith.starlette import create_app as create_synclith_app
from synclith.starlette import stale_reference_handler
from synclith.store import access_key, partition_key

settings = Settings()
database = Database(settings.database_path)

store = SQLAlchemyVersionStore(database.engine)
store.create_tables()

sync: Synclith[Principal] = Synclith(
    store,
    identify=lambda user: f"{user.workspace_id}:{user.user_id}",
    secret=settings.secret,
    payload_cache_size=settings.payload_cache_size,
)


# 1. Describe the datasets. The loader is the query the application had before.
def load(view: View) -> list[dict]:
    assert view.partition is not None
    with database.session() as session:
        return load_reference(session, view.dataset, view.partition, view.scope)


for name in REFERENCE_TABLES:
    sync.register(
        name,
        load,
        partition=lambda user: user.workspace_id,
        scope=(lambda user, name=name: audience_of(name, user)) if name in AUDIENCE else None,
        access=lambda user, name=name: user.may_read(name),
    )

# 2. Let SQLAlchemy report changes. Business code does not mention Synclith anywhere.
track(
    sync,
    database.session,
    {table: (name, "workspace_id") for name, table in REFERENCE_TABLES.items()},
)


# 3. Protect the critical operation.
def verify_references(session: Session, user: Principal, data: InvoiceInput) -> None:
    sync.require_current(
        user,
        data.versions,
        datasets=["tax-rates", "expense-categories", "approval-limits"],
        tx=session,
    )


def workspaces_deleted(session: Session, workspace_ids: list[str]) -> None:
    keys = [partition_key(workspace_id) for workspace_id in workspace_ids]
    # Role changes leave a counter per user behind as well.
    keys += [
        access_key(f"{workspace_id}:{user['id']}")
        for workspace_id in workspace_ids
        for user in USERS
    ]
    session.execute(store.versions.delete().where(store.versions.c.partition.in_(keys)))


domain = Domain(
    database,
    settings,
    Hooks(
        verify_references=verify_references,
        describe_session=lambda user: {"context": sync.context_key(user)},
        references_replaced=lambda session, workspace_id: sync.bump(
            *REFERENCE_TABLES, partition=workspace_id, tx=session
        ),
        access_changed=lambda session, user: sync.access_changed(sync.identity(user), tx=session),
        workspaces_deleted=workspaces_deleted,
    ),
)


# 4. Serve the protocol.
def authenticate(connection: HTTPConnection) -> Principal | None:
    return domain.principal(connection.cookies.get(SESSION_COOKIE))


def add_synclith(app: FastAPI) -> None:
    app.mount("/api/synclith", create_synclith_app(sync, authenticate))
    app.add_exception_handler(StaleReferenceError, stale_reference_handler)

    @app.post("/api/lab/repeat-notifications", status_code=204)
    async def repeat_notifications(user: CurrentUser) -> None:
        """Send the last versions again, as a misbehaving network or broker might."""
        for connection in sync.connections:
            if connection.principal.workspace_id != user.workspace_id:
                continue
            # The users of a workspace differ in role and organization. Each connection is
            # told its own versions again, never the ones of whoever pressed the button.
            versions = await sync.versions(connection.principal)
            # A connection that is just going away is no reason to skip the others.
            with contextlib.suppress(Exception):
                for _ in range(5):
                    await connection.send({"type": "changed", "versions": versions})


app = create_app(domain, "optimized", add_synclith)
