"""Runs the Python examples of the documentation."""

from __future__ import annotations

import re
import sys
import types
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

DOCS = Path(__file__).parents[3] / "docs"
pytestmark = pytest.mark.skipif(not DOCS.exists(), reason="Only in the repository")


def blocks(name: str) -> list[str]:
    return re.findall(r"^```python\n(.*?)^```", (DOCS / name).read_text(), re.M | re.S)


@pytest.mark.parametrize("path", sorted(DOCS.glob("*.md")), ids=lambda path: path.name)
def test_examples_are_valid_python(path: Path) -> None:
    for block in blocks(path.name):
        # Some examples show the inside of a function or an "async with" on its own.
        compile("async def example():\n" + re.sub("^", "    ", block, flags=re.M), "docs", "exec")


def test_getting_started_works(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    engine = create_engine(f"sqlite:///{tmp_path / 'docs.db'}")

    class Base(DeclarativeBase):
        pass

    class Country(Base):
        __tablename__ = "countries"
        code: Mapped[str] = mapped_column(primary_key=True)
        name: Mapped[str]

    class Department(Base):
        __tablename__ = "departments"
        id: Mapped[int] = mapped_column(primary_key=True)
        org_id: Mapped[int]
        name: Mapped[str]

    class TaxRate(Base):
        __tablename__ = "tax_rates"
        code: Mapped[str] = mapped_column(primary_key=True)
        percent: Mapped[float]

    class User:
        id, org_id, can_create_invoices = 1, 7, True

    Base.metadata.create_all(engine)
    session_local = sessionmaker(engine, class_=type("DocsSession", (Session,), {}))
    modules = {
        "database": {"engine": engine, "SessionLocal": session_local},
        "models": {
            "Country": Country,
            "Department": Department,
            "TaxRate": TaxRate,
            "User": User,
        },
        "sessions": {"user_from_cookie": lambda value: User() if value == "valid" else None},
    }
    package = types.ModuleType("docs_app")
    package.__path__ = []
    monkeypatch.setitem(sys.modules, "docs_app", package)
    for name, content in modules.items():
        module = types.ModuleType(f"docs_app.{name}")
        module.__dict__.update(content)
        monkeypatch.setitem(sys.modules, module.__name__, module)
    monkeypatch.setenv("SYNCLITH_SECRET", "docs")

    example = next(block for block in blocks("getting-started.md") if "# reference.py" in block)
    namespace: dict = {"__name__": "docs_app.reference", "__package__": "docs_app"}
    exec(compile(example, "getting-started.md", "exec"), namespace)

    app = FastAPI()
    namespace["install"](app)
    with session_local.begin() as session:
        session.add_all(
            [
                Country(code="KZ", name="Kazakhstan"),
                Department(id=1, org_id=7, name="Finance"),
                Department(id=2, org_id=8, name="Somebody else's"),
                TaxRate(code="STD", percent=12),
            ]
        )
    client = TestClient(app)
    assert client.get("/api/synclith/manifest").status_code == 401
    client.cookies.set("session", "valid")
    manifest = client.get("/api/synclith/manifest").json()
    assert all(version.endswith(".1") for version in manifest["versions"].values())
    body = {
        "protocol": 1,
        "context": manifest["context"],
        "known": dict.fromkeys(["countries", "departments", "tax-rates"]),
    }
    changed = client.post("/api/synclith/sync", json=body).json()["changed"]
    assert changed["countries"]["data"] == [{"code": "KZ", "name": "Kazakhstan"}]
    assert changed["departments"]["data"] == [{"id": 1, "name": "Finance"}]
    assert changed["tax-rates"]["data"] == [{"code": "STD", "percent": 12.0}]
