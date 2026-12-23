"""Business logic shared by both applications."""

from __future__ import annotations

import hashlib
import secrets
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Annotated, Any

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints
from pydantic.alias_generators import to_camel
from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from . import seed
from .config import Settings
from .models import REFERENCE_TABLES, Database, Invoice, Login, User, Workspace

ROLES = ("manager", "accountant", "auditor")
RESTRICTED: dict[str, frozenset[str]] = {
    "cost-centers": frozenset({"manager", "accountant"}),
    "chart-of-accounts": frozenset({"manager", "accountant"}),
}
#: Datasets whose content differs between users, and the attribute it depends on.
AUDIENCE = {"departments": "org", "approval-limits": "role"}

MAX_INVOICES = 500
#: Sessions per workspace. A browser needs one; signing in again replaces it.
MAX_LOGINS = 20


@dataclass(frozen=True)
class Principal:
    workspace_id: str
    user_id: str
    name: str
    org: str
    role: str

    def may_read(self, dataset: str) -> bool:
        return self.role in RESTRICTED.get(dataset, ROLES)

    @property
    def may_write(self) -> bool:
        return self.role != "auditor"


class DomainError(Exception):
    def __init__(self, status: int, code: str, message: str, **details: Any) -> None:
        super().__init__(message)
        self.status = status
        self.body = {"error": {"code": code, "message": message, **details}}


class ReferenceChanged(DomainError):
    def __init__(self) -> None:
        super().__init__(
            409,
            "reference_changed",
            "Reference data changed while the document was being prepared.",
        )


class CamelModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


Code = Annotated[str, StringConstraints(min_length=1, max_length=40)]


def _calendar_date(value: str) -> str:
    date.fromisoformat(value)  # Raises ValueError for the 31st of February.
    return value


# The pattern alone would accept 9999-99-99, and "\d" digits of any script.
IsoDate = Annotated[
    str,
    StringConstraints(pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"),
    AfterValidator(_calendar_date),
]


class InvoiceInput(CamelModel):
    document_type: Code
    customer: Code
    category: Code
    department: Code
    cost_center: Code | None = None
    payment_method: Code
    payment_terms: Code
    currency: Code
    issued_on: IsoDate
    net: Annotated[str, StringConstraints(max_length=20)]
    tax_code: Code
    #: The rate the user saw when they pressed the button.
    shown_tax_percent: float
    #: Versions of the reference data the form was built from. Used by the Synclith demo.
    versions: dict[str, str | None] = Field(default_factory=dict, max_length=50)


class ReferenceEdit(CamelModel):
    label: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
    active: bool
    percent: Annotated[float, Field(ge=0, le=100)] | None = None
    limit: Annotated[int, Field(ge=0, le=10_000_000)] | None = None


def _nothing(*_args: Any) -> None:
    return None


@dataclass(frozen=True)
class Hooks:
    """Where the two applications differ on the server."""

    #: Rejects an operation that was prepared with outdated reference data.
    verify_references: Callable[[Session, Principal, InvoiceInput], None]
    #: Extra fields for the session endpoint.
    describe_session: Callable[[Principal], dict[str, Any]] = field(default=lambda _p: {})
    #: All reference data of a workspace was replaced with a bulk operation.
    references_replaced: Callable[[Session, str], None] = field(default=_nothing)
    access_changed: Callable[[Session, Principal], None] = field(default=_nothing)
    workspaces_deleted: Callable[[Session, list[str]], None] = field(default=_nothing)


def load_reference(
    session: Session, dataset: str, workspace_id: str, audience: str | None
) -> list[dict[str, Any]]:
    table = REFERENCE_TABLES[dataset]
    rows = session.scalars(
        select(table).where(table.workspace_id == workspace_id).order_by(table.position)
    )
    items = [
        {"code": row.code, "label": row.label, "active": row.active, **row.attributes}
        for row in rows
    ]
    return [item for item in items if in_audience(dataset, item, audience)]


def in_audience(dataset: str, item: Mapping[str, Any], audience: str | None) -> bool:
    """Whether an entry belongs to what this audience gets to see of a dataset."""
    attribute = AUDIENCE.get(dataset)
    if attribute is None:
        return True
    return item["code" if attribute == "role" else attribute] == audience


def audience_of(dataset: str, principal: Principal) -> str | None:
    attribute = AUDIENCE.get(dataset)
    return None if attribute is None else getattr(principal, attribute)


class Domain:
    def __init__(self, database: Database, settings: Settings, hooks: Hooks) -> None:
        self.database = database
        self.settings = settings
        self.hooks = hooks

    # -- Workspaces and sessions ------------------------------------------------------------

    def sign_in(self, workspace_id: str | None, user_id: str) -> tuple[str, str]:
        """Return ``(workspace id, session token)``, creating the workspace if necessary."""
        if user_id not in {user["id"] for user in seed.USERS}:
            raise DomainError(404, "unknown_user", "There is no such demo user.")
        with self.database.session.begin() as session:
            if workspace_id is None or session.get(Workspace, workspace_id) is None:
                self._delete_expired(session)
                workspace_id = secrets.token_hex(12)
                session.add(Workspace(id=workspace_id))
                session.flush()
                seed.insert_users(session, workspace_id)
                seed.insert_reference_data(session, workspace_id)
                seed.insert_invoices(session, workspace_id)
            else:
                # Signing in needs no session, so nothing else keeps this table from growing
                # with every request that arrives without the session cookie.
                logins = session.scalar(
                    select(func.count())
                    .select_from(Login)
                    .where(Login.workspace_id == workspace_id)
                )
                if (logins or 0) >= MAX_LOGINS:
                    session.execute(delete(Login).where(Login.workspace_id == workspace_id))
            token = secrets.token_urlsafe(32)
            session.add(Login(token_hash=_hash(token), workspace_id=workspace_id, user_id=user_id))
        return workspace_id, token

    def sign_out(self, token: str) -> None:
        with self.database.session.begin() as session:
            session.execute(delete(Login).where(Login.token_hash == _hash(token)))

    def principal(self, token: str | None) -> Principal | None:
        if not token:
            return None
        with self.database.session() as session:
            row = session.execute(
                select(User, Workspace)
                .join(Login, (Login.workspace_id == User.workspace_id) & (Login.user_id == User.id))
                .join(Workspace, Workspace.id == User.workspace_id)
                .where(Login.token_hash == _hash(token))
            ).first()
            if row is None:
                return None
            user, workspace = row
            now = datetime.now(UTC).replace(tzinfo=None)
            if now - workspace.seen_at > timedelta(minutes=5):
                session.execute(
                    update(Workspace).where(Workspace.id == workspace.id).values(seen_at=now)
                )
                session.commit()
            return Principal(user.workspace_id, user.id, user.name, user.org, user.role)

    def _delete_expired(self, session: Session) -> None:
        """Drop idle workspaces, and the longest idle ones once there are too many."""
        limit = datetime.now(UTC).replace(tzinfo=None) - timedelta(
            hours=self.settings.workspace_ttl_hours
        )
        expired = set(session.scalars(select(Workspace.id).where(Workspace.seen_at < limit)))
        surplus = select(Workspace.id).order_by(Workspace.seen_at.desc())
        expired.update(session.scalars(surplus.offset(self.settings.max_workspaces - 1)))
        if expired:
            session.connection().execute(
                Workspace.__table__.delete().where(Workspace.id.in_(expired))
            )
            self.hooks.workspaces_deleted(session, sorted(expired))

    # -- Reference data -----------------------------------------------------------------------

    def read_reference(self, principal: Principal, dataset: str) -> list[dict[str, Any]]:
        if dataset not in REFERENCE_TABLES or not principal.may_read(dataset):
            raise DomainError(404, "not_found", "No such dataset.")
        with self.database.session() as session:
            return load_reference(
                session, dataset, principal.workspace_id, audience_of(dataset, principal)
            )

    def edit_reference(
        self, principal: Principal, dataset: str, code: str, edit: ReferenceEdit
    ) -> None:
        if not principal.may_write:
            raise DomainError(403, "forbidden", "Your role cannot edit reference data.")
        if dataset not in REFERENCE_TABLES or not principal.may_read(dataset):
            raise DomainError(404, "not_found", "No such dataset.")
        with self.database.session.begin() as session:
            row = session.get(REFERENCE_TABLES[dataset], (principal.workspace_id, code))
            # Entries of another organization or role are not shown to this user, so they
            # are not theirs to change either. The answer does not reveal that they exist.
            if row is None or not in_audience(
                dataset, {"code": row.code, **row.attributes}, audience_of(dataset, principal)
            ):
                raise DomainError(404, "not_found", "No such entry.")
            row.label = edit.label
            row.active = edit.active
            for name in ("percent", "limit"):
                value = getattr(edit, name)
                if value is not None and name in row.attributes:
                    row.attributes = {**row.attributes, name: _tidy(value)}

    def change_as_somebody_else(self, workspace_id: str, datasets: list[str]) -> None:
        """Commit a small, visible change to each dataset in one transaction."""
        with self.database.session.begin() as session:
            for dataset in dict.fromkeys(datasets):
                if dataset not in seed.ALTERNATIVES:
                    raise DomainError(404, "not_found", f"No such dataset: {dataset}")
                code, original, changed = seed.ALTERNATIVES[dataset]
                row = session.get_one(REFERENCE_TABLES[dataset], (workspace_id, code))
                now = {"label": row.label, "active": row.active, **row.attributes}
                is_changed = all(now[key] == value for key, value in changed.items())
                for key, value in (original if is_changed else changed).items():
                    if key in ("label", "active"):
                        setattr(row, key, value)
                    else:
                        row.attributes = {**row.attributes, key: value}

    def reset(self, workspace_id: str) -> None:
        with self.database.session.begin() as session:
            connection = session.connection()
            for table in (*REFERENCE_TABLES.values(), Invoice):
                connection.execute(
                    table.__table__.delete().where(table.workspace_id == workspace_id)
                )
            seed.insert_reference_data(session, workspace_id)
            seed.insert_invoices(session, workspace_id)
            # Statements on tables bypass change tracking, so say explicitly what happened.
            self.hooks.references_replaced(session, workspace_id)
            for user in seed.USERS:
                self._set_role(session, workspace_id, user["id"], user["role"])

    def change_role(self, principal: Principal, role: str) -> None:
        if role not in ROLES:
            raise DomainError(422, "validation", "Unknown role.")
        with self.database.session.begin() as session:
            self._set_role(session, principal.workspace_id, principal.user_id, role)

    def _set_role(self, session: Session, workspace_id: str, user_id: str, role: str) -> None:
        user = session.get_one(User, (workspace_id, user_id))
        if user.role == role:
            return
        user.role = role
        self.hooks.access_changed(
            session, Principal(workspace_id, user.id, user.name, user.org, user.role)
        )

    # -- Invoices -------------------------------------------------------------------------------

    def invoices(self, principal: Principal) -> list[dict[str, Any]]:
        with self.database.session() as session:
            rows = session.scalars(
                select(Invoice)
                .where(Invoice.workspace_id == principal.workspace_id)
                .order_by(Invoice.position.desc())
            )
            return [_describe(row) for row in rows]

    def create_invoice(self, principal: Principal, data: InvoiceInput) -> dict[str, Any]:
        """The critical operation. Nothing the browser says about rates or limits is trusted."""
        if not principal.may_write:
            raise DomainError(403, "forbidden", "Your role cannot create documents.")
        workspace_id = principal.workspace_id
        with self.database.session.begin() as session:
            # Documents are numbered consecutively. Writing before anything is read makes
            # concurrent requests wait for each other instead of taking the same number,
            # and everything below sees one consistent state of the database.
            session.execute(
                update(Workspace)
                .where(Workspace.id == workspace_id)
                .values(seen_at=datetime.now(UTC).replace(tzinfo=None))
            )
            # Keeps the reference data from changing until we commit.
            self.hooks.verify_references(session, principal, data)

            fields: dict[str, str] = {}

            def entry(dataset: str, code: str, name: str) -> dict[str, Any]:
                audience = audience_of(dataset, principal)
                items = (
                    load_reference(session, dataset, workspace_id, audience)
                    if principal.may_read(dataset)
                    else []
                )
                found = next((item for item in items if item["code"] == code), None)
                if found is None:
                    fields[name] = "Choose a value from the list."
                elif not found["active"]:
                    fields[name] = f"{found['label']} is no longer available."
                return found or {}

            entry("document-types", data.document_type, "documentType")
            entry("customers", data.customer, "customer")
            entry("expense-categories", data.category, "category")
            entry("departments", data.department, "department")
            entry("payment-methods", data.payment_method, "paymentMethod")
            entry("payment-terms", data.payment_terms, "paymentTerms")
            currency = entry("currencies", data.currency, "currency")
            tax = entry("tax-rates", data.tax_code, "taxCode")
            if data.cost_center is not None:
                entry("cost-centers", data.cost_center, "costCenter")
            limits = load_reference(session, "approval-limits", workspace_id, principal.role)
            net = _amount(data.net)
            if net is not None and currency:
                # Half a cent is no amount: check what is going to be written down.
                net = net.quantize(Decimal(1).scaleb(-currency["decimals"]), ROUND_HALF_UP)
            if net is None or net <= 0:
                fields["net"] = "Enter an amount greater than zero."
            elif limits and net > limits[0]["limit"]:
                fields["net"] = f"Your approval limit is {limits[0]['limit']:,}."
            if fields:
                raise DomainError(422, "validation", "Check the marked fields.", fields=fields)
            assert net is not None

            percent = Decimal(str(tax["percent"]))
            unit = Decimal(1).scaleb(-currency["decimals"])
            total = (net * (100 + percent) / 100).quantize(unit, ROUND_HALF_UP)
            last = session.scalar(
                select(func.max(Invoice.position)).where(Invoice.workspace_id == workspace_id)
            )
            position = (last or 0) + 1
            if position > MAX_INVOICES:
                raise DomainError(422, "limit", "This workspace is full. Reset the demo data.")
            invoice = Invoice(
                workspace_id=workspace_id,
                number=f"HN-2026-{position:04d}",
                position=position,
                document_type=data.document_type,
                customer=data.customer,
                category=data.category,
                department=data.department,
                cost_center=data.cost_center,
                payment_method=data.payment_method,
                payment_terms=data.payment_terms,
                currency=data.currency,
                issued_on=data.issued_on,
                net=str(net.quantize(unit, ROUND_HALF_UP)),
                tax_code=data.tax_code,
                tax_percent=str(_tidy(float(percent))),
                total=str(total),
                status="SUBMITTED",
                created_by=principal.user_id,
            )
            session.add(invoice)
            session.flush()
            return _describe(invoice)


def compare_shown_values(session: Session, principal: Principal, data: InvoiceInput) -> None:
    """Freshness check for an application without versions: compare what the user saw."""
    rates = load_reference(session, "tax-rates", principal.workspace_id, None)
    categories = load_reference(session, "expense-categories", principal.workspace_id, None)
    rate = next((item for item in rates if item["code"] == data.tax_code), None)
    category = next((item for item in categories if item["code"] == data.category), None)
    if (rate and rate["percent"] != data.shown_tax_percent) or (
        category and not category["active"]
    ):
        raise ReferenceChanged


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _tidy(value: float) -> float | int:
    return int(value) if float(value).is_integer() else value


def _amount(raw: str) -> Decimal | None:
    try:
        value = Decimal(raw)
    except InvalidOperation:
        return None
    return value if value.is_finite() and 0 < value < 10**12 else None


def _describe(row: Invoice) -> dict[str, Any]:
    return {
        to_camel(column.key): getattr(row, column.key)
        for column in Invoice.__table__.columns
        if column.key not in ("workspace_id", "position")
    }
