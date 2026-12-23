from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any, ClassVar

from sqlalchemy import JSON, DateTime, ForeignKey, String, create_engine, event, func
from sqlalchemy.orm import (
    DeclarativeBase,
    Mapped,
    Session,
    declared_attr,
    mapped_column,
    sessionmaker,
)


class Base(DeclarativeBase):
    pass


class Workspace(Base):
    """An isolated copy of all demo data. Every browser gets its own."""

    __tablename__ = "workspaces"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    seen_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now(), index=True)


class InWorkspace:
    @declared_attr
    def workspace_id(cls) -> Mapped[str]:
        # First column of every primary key, so that queries by workspace use the index.
        return mapped_column(
            ForeignKey("workspaces.id", ondelete="CASCADE"), primary_key=True, sort_order=-1
        )


class User(InWorkspace, Base):
    __tablename__ = "users"
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    name: Mapped[str]
    org: Mapped[str]
    role: Mapped[str]


class Login(Base):
    __tablename__ = "logins"
    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(
        ForeignKey("workspaces.id", ondelete="CASCADE"), index=True
    )
    user_id: Mapped[str] = mapped_column(String(40))


class Invoice(InWorkspace, Base):
    __tablename__ = "invoices"
    number: Mapped[str] = mapped_column(String(20), primary_key=True)
    position: Mapped[int] = mapped_column(index=True)
    document_type: Mapped[str]
    customer: Mapped[str]
    category: Mapped[str]
    department: Mapped[str]
    cost_center: Mapped[str | None]
    payment_method: Mapped[str]
    payment_terms: Mapped[str]
    currency: Mapped[str]
    issued_on: Mapped[str]
    # Amounts are decimal strings. SQLite has no exact decimal type.
    net: Mapped[str]
    tax_code: Mapped[str]
    tax_percent: Mapped[str]
    total: Mapped[str]
    status: Mapped[str]
    created_by: Mapped[str]


class ReferenceRow(InWorkspace):
    """Columns shared by all reference tables. Each dataset has a table of its own."""

    code: Mapped[str] = mapped_column(String(40), primary_key=True)
    label: Mapped[str]
    active: Mapped[bool] = mapped_column(default=True)
    position: Mapped[int]
    attributes: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)

    dataset: ClassVar[str]


def _table(dataset: str) -> type[Any]:
    name = "ref_" + dataset.replace("-", "_")
    return type(
        "".join(part.title() for part in dataset.split("-")),
        (ReferenceRow, Base),
        {"__tablename__": name, "dataset": dataset, "__module__": __name__},
    )


REFERENCE_TABLES: dict[str, type[Any]] = {
    dataset: _table(dataset)
    for dataset in (
        "countries",
        "currencies",
        "customers",
        "customer-categories",
        "departments",
        "cost-centers",
        "document-types",
        "transaction-statuses",
        "payment-methods",
        "payment-terms",
        "tax-rates",
        "expense-categories",
        "account-types",
        "chart-of-accounts",
        "approval-limits",
    )
}


class Database:
    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.engine = create_engine(
            f"sqlite:///{path}", pool_size=20, max_overflow=20, connect_args={"timeout": 10}
        )

        @event.listens_for(self.engine, "connect")
        def configure(connection: Any, _record: Any) -> None:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("PRAGMA synchronous=NORMAL")
            connection.execute("PRAGMA foreign_keys=ON")

        self.session: sessionmaker[Session] = sessionmaker(self.engine, expire_on_commit=False)
        Base.metadata.create_all(self.engine)
