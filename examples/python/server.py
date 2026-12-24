import os
from typing import Annotated, Any, Literal

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker
from starlette.requests import HTTPConnection
from synclith import StaleReferenceError, Synclith
from synclith.sqlalchemy import SQLAlchemyVersionStore, track
from synclith.starlette import create_app, stale_reference_handler

# -- Data --------------------------------------------------------------------------------------

engine = create_engine(f"sqlite:///{os.environ.get('DATABASE_PATH', 'example.db')}")
SessionLocal = sessionmaker(engine)


@event.listens_for(engine, "connect")
def configure(connection: Any, _record: Any) -> None:
    connection.execute("PRAGMA busy_timeout=5000")
    connection.execute("PRAGMA journal_mode=WAL")


class Base(DeclarativeBase):
    pass


class Country(Base):
    __tablename__ = "countries"
    code: Mapped[str] = mapped_column(primary_key=True)
    name: Mapped[str]


class TaxRate(Base):
    __tablename__ = "tax_rates"
    code: Mapped[str] = mapped_column(primary_key=True)
    name: Mapped[str]
    percent: Mapped[float]


class Discount(Base):
    __tablename__ = "discounts"
    name: Mapped[str] = mapped_column(primary_key=True)
    percent: Mapped[float]


Base.metadata.create_all(engine)
with SessionLocal.begin() as session:
    if session.scalar(select(Country)) is None:
        session.add_all(
            [
                Country(code="DE", name="Germany"),
                Country(code="FR", name="France"),
                Country(code="KZ", name="Kazakhstan"),
                TaxRate(code="reduced", name="Reduced", percent=7),
                TaxRate(code="standard", name="Standard", percent=12),
                Discount(name="Wholesale", percent=15),
            ]
        )


class User(BaseModel):
    name: str
    role: Literal["manager", "clerk"]


USERS = {
    "alice": User(name="alice", role="manager"),
    "bob": User(name="bob", role="clerk"),
}

# -- Reference data ----------------------------------------------------------------------------

store = SQLAlchemyVersionStore(engine)
store.create_tables()
sync: Synclith[User] = Synclith(
    store,
    identify=lambda user: user.name,
    secret=os.environ.get("SYNCLITH_SECRET", "only for this example"),
)


@sync.dataset("countries")
def countries() -> list[dict]:
    with SessionLocal() as session:
        rows = session.scalars(select(Country).order_by(Country.name))
        return [{"code": row.code, "name": row.name} for row in rows]


@sync.dataset("tax-rates")
def tax_rates() -> list[dict]:
    with SessionLocal() as session:
        rows = session.scalars(select(TaxRate).order_by(TaxRate.code))
        return [{"code": row.code, "name": row.name, "percent": row.percent} for row in rows]


@sync.dataset("discounts", access=lambda user: user.role == "manager")
def discounts() -> list[dict]:
    with SessionLocal() as session:
        rows = session.scalars(select(Discount).order_by(Discount.name))
        return [{"name": row.name, "percent": row.percent} for row in rows]


# From now on, every commit that touches one of these creates a new version.
track(sync, SessionLocal, {Country: "countries", TaxRate: "tax-rates", Discount: "discounts"})


def find_user(connection: HTTPConnection) -> User | None:
    """A real application would look up a session."""
    return USERS.get(connection.cookies.get("user", ""))


# -- Application -------------------------------------------------------------------------------

app = FastAPI()
app.mount("/api/synclith", create_app(sync, authenticate=find_user))
app.add_exception_handler(StaleReferenceError, stale_reference_handler)


def current_user(connection: HTTPConnection) -> User:
    user = find_user(connection)
    if user is None:
        raise HTTPException(401)
    return user


CurrentUser = Annotated[User, Depends(current_user)]


def describe(user: User) -> dict:
    return {**user.model_dump(), "context": sync.context_key(user)}


class Credentials(BaseModel):
    name: str


@app.post("/api/session")
def sign_in(body: Credentials, request: Request, response: Response) -> dict:
    user = USERS.get(body.name)
    if user is None:
        raise HTTPException(400)
    is_secure = request.url.scheme == "https"
    response.set_cookie("user", user.name, httponly=True, samesite="lax", secure=is_secure)
    return describe(user)


@app.get("/api/session")
def session_of(user: CurrentUser) -> dict:
    return describe(user)


@app.delete("/api/session", status_code=204)
def sign_out(response: Response) -> None:
    response.delete_cookie("user")


class RateChange(BaseModel):
    percent: float = Field(ge=0, le=100)


@app.put("/api/tax-rates/{code}", status_code=204)
def change_tax_rate(code: str, body: RateChange, user: CurrentUser) -> None:
    if user.role != "manager":
        raise HTTPException(403)
    with SessionLocal.begin() as session:
        rate = session.get(TaxRate, code)
        if rate is None:
            raise HTTPException(404)
        rate.percent = body.percent


class Order(BaseModel):
    country: str
    net: float = Field(gt=0)
    taxCode: str
    versions: dict[str, str | None]


@app.post("/api/orders")
def place_order(body: Order, user: CurrentUser) -> dict:
    with SessionLocal.begin() as session:
        # Refuses to go on if the user has seen another rate. It cannot change until the end.
        sync.require_current(user, body.versions, datasets=["tax-rates"], tx=session)
        rate = session.get(TaxRate, body.taxCode)
        if rate is None:
            raise HTTPException(400)
        return {"total": body.net * (1 + rate.percent / 100)}


if "STATIC_DIR" in os.environ:
    app.mount("/", StaticFiles(directory=os.environ["STATIC_DIR"], html=True))
