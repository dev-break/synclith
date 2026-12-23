from __future__ import annotations

import asyncio
import os
import uuid
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import Engine, ForeignKey, String, create_engine, event, text
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

POSTGRES_URL = os.environ.get("SYNCLITH_TEST_POSTGRES_URL")


@dataclass(frozen=True)
class User:
    id: str
    org: str = "acme"
    role: str = "clerk"
    grants: frozenset[str] = field(default_factory=frozenset)


ALICE = User("alice", role="manager")
BOB = User("bob")
EVE = User("eve", org="globex")


class Base(DeclarativeBase):
    pass


class Country(Base):
    __tablename__ = "countries"
    code: Mapped[str] = mapped_column(String(2), primary_key=True)
    name: Mapped[str]


class Region(Country):
    __tablename__ = "regions"
    code: Mapped[str] = mapped_column(ForeignKey("countries.code"), primary_key=True)
    members: Mapped[int]


class Department(Base):
    __tablename__ = "departments"
    id: Mapped[int] = mapped_column(primary_key=True)
    org_id: Mapped[str | None]
    name: Mapped[str]


@pytest.fixture(params=["sqlite", pytest.param("postgres", marks=pytest.mark.postgres)])
def engine(request: pytest.FixtureRequest, tmp_path: Path) -> Iterator[Engine]:
    if request.param == "sqlite":
        engine = create_engine(f"sqlite:///{tmp_path / 'test.db'}")

        @event.listens_for(engine, "connect")
        def configure(connection: Any, _record: Any) -> None:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("PRAGMA busy_timeout=5000")

        Base.metadata.create_all(engine)
        yield engine
        engine.dispose()
        return

    if POSTGRES_URL is None:
        pytest.skip("SYNCLITH_TEST_POSTGRES_URL is not set")
    schema = f"test_{uuid.uuid4().hex[:12]}"
    admin = create_engine(POSTGRES_URL)
    with admin.begin() as connection:
        connection.execute(text(f"CREATE SCHEMA {schema}"))
    engine = create_engine(
        POSTGRES_URL, connect_args={"options": f"-csearch_path={schema} -clock_timeout=5000"}
    )
    Base.metadata.create_all(engine)
    yield engine
    engine.dispose()
    with admin.begin() as connection:
        connection.execute(text(f"DROP SCHEMA {schema} CASCADE"))
    admin.dispose()


@pytest.fixture
def sessions(engine: Engine) -> sessionmaker[Session]:
    # A subclass keeps event listeners from leaking into other tests.
    return sessionmaker(engine, class_=type("TestSession", (Session,), {}))


class Inbox:
    """Collects what a connection sends."""

    def __init__(self) -> None:
        self.messages: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def send(self, message: dict[str, Any]) -> None:
        await self.messages.put(message)

    async def next(
        self,
        *kinds: str,
        timeout: float = 3.0,  # noqa: ASYNC109
    ) -> dict[str, Any]:
        async with asyncio.timeout(timeout):
            while True:
                message = await self.messages.get()
                if not kinds or message["type"] in kinds:
                    return message

    async def silence(self, seconds: float = 0.25) -> list[dict[str, Any]]:
        """Messages other than keep-alives received within the given time."""
        await asyncio.sleep(seconds)
        received = []
        while not self.messages.empty():
            received.append(self.messages.get_nowait())
        return [message for message in received if message["type"] != "ping"]


@pytest.fixture
def inbox() -> Callable[[], Inbox]:
    return Inbox
