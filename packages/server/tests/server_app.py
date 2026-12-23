"""Application used by test_processes.py. Run with uvicorn."""

from __future__ import annotations

import os

from fastapi import FastAPI
from sqlalchemy import String, create_engine, select
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

from synclith import Synclith
from synclith.sqlalchemy import SQLAlchemyVersionStore, track
from synclith.starlette import create_app

engine = create_engine(os.environ["DATABASE_URL"])


class Base(DeclarativeBase):
    pass


class Rate(Base):
    __tablename__ = "rates"
    code: Mapped[str] = mapped_column(String(10), primary_key=True)
    percent: Mapped[int]


SessionLocal = sessionmaker(engine)
store = SQLAlchemyVersionStore(engine)
sync: Synclith[str] = Synclith(store, identify=str, poll_interval=0.05)


@sync.dataset("rates")
def rates() -> dict[str, int]:
    with SessionLocal() as session:
        return {rate.code: rate.percent for rate in session.scalars(select(Rate))}


track(sync, SessionLocal, {Rate: "rates"})
app = FastAPI()
app.mount("/ref", create_app(sync, lambda _connection: "user"))


@app.put("/rates/{code}/{percent}")
def set_rate(code: str, percent: int) -> None:
    with SessionLocal.begin() as session:
        session.merge(Rate(code=code, percent=percent))
