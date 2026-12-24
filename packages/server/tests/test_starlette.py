from __future__ import annotations

import json
from collections.abc import Iterator

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.exceptions import HTTPException
from starlette.websockets import WebSocketDisconnect

from synclith import StaleReferenceError, Synclith
from synclith.starlette import _origin_allowed, create_app, stale_reference_handler

from .conftest import ALICE, BOB, User

USERS = {"alice": ALICE, "bob": BOB}


def current_user(connection) -> User | None:
    name = connection.cookies.get("user")
    if name == "banned":
        raise HTTPException(403)
    return USERS.get(name)


@pytest.fixture
def sync() -> Synclith[User]:
    sync: Synclith[User] = Synclith(
        identify=lambda user: user.id, poll_interval=0.02, heartbeat_interval=0.05
    )
    sync.register("countries", lambda: [{"name": "Côte d'Ivoire"}])
    sync.register("payroll", lambda: [], access=lambda user: user.role == "manager")
    return sync


@pytest.fixture
def client(sync: Synclith[User]) -> Iterator[TestClient]:
    app = FastAPI()
    app.mount("/ref", create_app(sync, current_user))
    app.add_exception_handler(StaleReferenceError, stale_reference_handler)

    @app.post("/invoices")
    def create_invoice(body: dict) -> dict:
        sync.require_current(ALICE, body["versions"], datasets=["countries"])
        return {"ok": True}

    with TestClient(app, cookies={"user": "alice"}) as client:
        yield client


def body(sync: Synclith[User], user: User = ALICE, **changes: object) -> dict:
    return {
        "protocol": 1,
        "context": sync.context_key(user),
        "known": {"countries": None},
        **changes,
    }


def test_sync_round_trip(client: TestClient, sync: Synclith[User]) -> None:
    first = client.post("/ref/sync", json=body(sync))
    assert first.status_code == 200
    assert first.headers["cache-control"] == "no-store"
    entry = first.json()["changed"]["countries"]
    assert entry["data"] == [{"name": "Côte d'Ivoire"}]
    second = client.post("/ref/sync", json=body(sync, known={"countries": entry["version"]}))
    assert second.json()["current"] == ["countries"]


def test_anonymous_and_banned_users_get_401(client: TestClient, sync: Synclith[User]) -> None:
    for cookie in ("", "banned"):
        client.cookies.set("user", cookie)
        for response in (
            client.post("/ref/sync", json=body(sync)),
            client.get("/ref/manifest"),
            client.get("/ref/datasets/countries"),
        ):
            assert response.status_code == 401
            assert response.json()["error"]["code"] == "unauthenticated"


def test_tab_of_a_previous_user_cannot_read_data(client: TestClient, sync: Synclith[User]) -> None:
    client.cookies.set("user", "bob")
    response = client.post("/ref/sync", json=body(sync, ALICE))
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "context_mismatch"
    assert "changed" not in response.json()


def test_bad_bodies(client: TestClient) -> None:
    assert client.post("/ref/sync", content=b"{").status_code == 400
    assert client.post("/ref/sync", content=b"[]").status_code == 400
    assert client.post("/ref/sync", content=b" " * 70_000).status_code == 413
    # The parser gives up on deep nesting with a RecursionError instead of a ValueError.
    assert client.post("/ref/sync", content=b"[" * 30_000).status_code == 400
    assert client.post("/ref/sync", content=b'{"known": NaN}').status_code == 400


def test_half_of_a_surrogate_pair_is_an_unknown_dataset(
    client: TestClient, sync: Synclith[User]
) -> None:
    text = json.dumps(body(sync, known={"\ud800": None}))
    response = client.post("/ref/sync", content=text.encode())
    assert response.status_code == 200
    assert json.loads(response.content)["unavailable"] == ["\ud800"]


async def test_client_that_disconnects_while_sending_is_not_an_error(
    sync: Synclith[User],
) -> None:
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/sync",
        "query_string": b"",
        "headers": [(b"cookie", b"user=alice")],
    }
    messages = iter(
        [{"type": "http.request", "body": b"{", "more_body": True}, {"type": "http.disconnect"}]
    )

    async def receive() -> dict:
        return next(messages)

    async def send(_message: dict) -> None:
        pass

    await create_app(sync, current_user)(scope, receive, send)


def test_manifest(client: TestClient, sync: Synclith[User]) -> None:
    manifest = client.get("/ref/manifest").json()
    assert manifest["context"] == sync.context_key(ALICE)
    assert set(manifest["versions"]) == {"countries", "payroll"}


def test_single_dataset_with_etag(client: TestClient, sync: Synclith[User]) -> None:
    response = client.get("/ref/datasets/countries")
    etag = response.headers["etag"]
    assert response.json() == [{"name": "Côte d'Ivoire"}]
    cached = client.get("/ref/datasets/countries", headers={"If-None-Match": etag})
    assert (cached.status_code, cached.content) == (304, b"")
    sync.bump("countries")
    changed = client.get("/ref/datasets/countries", headers={"If-None-Match": etag})
    assert changed.status_code == 200
    assert changed.headers["etag"] != etag


def test_etag_is_recognized_after_a_proxy_changed_it(client: TestClient) -> None:
    """Compressing proxies make the validator weak, and clients may send several."""
    etag = client.get("/ref/datasets/countries").headers["etag"]
    for header in (f"W/{etag}", f'"other", {etag}', f'W/"other" , W/{etag}', "*"):
        cached = client.get("/ref/datasets/countries", headers={"If-None-Match": header})
        assert cached.status_code == 304, header
    for header in ('"other"', etag.strip('"'), f'W/"{etag}"', ""):
        fresh = client.get("/ref/datasets/countries", headers={"If-None-Match": header})
        assert fresh.status_code == 200, header
    # A validator that matches anything must not turn a missing dataset into "not modified".
    missing = client.get("/ref/datasets/does-not-exist", headers={"If-None-Match": "*"})
    assert missing.status_code == 404


def test_restricted_dataset_is_not_found(client: TestClient) -> None:
    client.cookies.set("user", "bob")
    assert client.get("/ref/datasets/payroll").status_code == 404
    assert client.get("/ref/datasets/does-not-exist").status_code == 404


def test_stale_operation_response(client: TestClient, sync: Synclith[User]) -> None:
    versions = client.get("/ref/manifest").json()["versions"]
    assert client.post("/invoices", json={"versions": versions}).status_code == 200
    sync.bump("countries")
    response = client.post("/invoices", json={"versions": versions})
    assert response.status_code == 409
    error = response.json()["error"]
    assert error["code"] == "stale_reference"
    current = client.get("/ref/manifest").json()["versions"]["countries"]
    assert error["datasets"] == {"countries": current}


# -- WebSocket -----------------------------------------------------------------------------


def hello(sync: Synclith[User], user: User = ALICE, **changes: object) -> dict:
    return {"type": "hello", "protocol": 1, "context": sync.context_key(user), **changes}


def test_socket_delivers_ready_changes_and_pings(client: TestClient, sync: Synclith[User]) -> None:
    with client.websocket_connect("/ref/events") as socket:
        socket.send_json(hello(sync))
        ready = socket.receive_json()
        assert ready["type"] == "ready"
        assert ready["heartbeat"] == 0.05
        assert set(ready["versions"]) == {"countries", "payroll"}
        sync.bump("countries")
        while (message := socket.receive_json())["type"] == "ping":
            pass
        assert message["type"] == "changed"
        assert socket.receive_json() == {"type": "ping"}


@pytest.mark.parametrize(
    ("first_message", "cookie", "origin", "code"),
    [
        ({"type": "hi"}, "alice", None, 4400),
        ({"protocol": 9}, "alice", None, 4400),
        ({}, "", None, 4401),
        ({}, "banned", None, 4401),
        ({}, "bob", None, 4409),
        ({}, "alice", "https://evil.example", 4403),
        ({}, "alice", "null", 4403),
    ],
)
def test_socket_refusals(
    client: TestClient,
    sync: Synclith[User],
    first_message: dict,
    cookie: str,
    origin: str | None,
    code: int,
) -> None:
    client.cookies.set("user", cookie)
    headers = {"Origin": origin} if origin else {}
    with client.websocket_connect("/ref/events", headers=headers) as socket:
        socket.send_text(json.dumps(hello(sync, ALICE, **first_message)))
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_json()
        assert closed.value.code == code


def test_socket_accepts_its_own_origin(client: TestClient, sync: Synclith[User]) -> None:
    with client.websocket_connect("/ref/events", headers={"Origin": "http://testserver"}) as socket:
        socket.send_json(hello(sync))
        assert socket.receive_json()["type"] == "ready"


@pytest.mark.parametrize(
    ("origin", "accepted"),
    [
        ("https://app.example.com", True),
        # Both are substrings of the allowed origin, and the first is a registrable domain.
        ("https://app.example.co", False),
        ("https", False),
    ],
)
def test_one_allowed_origin_given_as_text_is_not_matched_by_its_parts(
    sync: Synclith[User], origin: str, accepted: bool
) -> None:
    app = create_app(sync, current_user, allowed_origins="https://app.example.com")
    client = TestClient(app, cookies={"user": "alice"})
    with client.websocket_connect("/events", headers={"Origin": origin}) as socket:
        socket.send_json(hello(sync))
        if accepted:
            assert socket.receive_json()["type"] == "ready"
        else:
            with pytest.raises(WebSocketDisconnect) as closed:
                socket.receive_json()
            assert closed.value.code == 4403


def test_origin_without_a_host_matches_nothing() -> None:
    """A sandboxed frame sends "null". A request without Host must not make that equal."""

    class Handshake:
        def __init__(self, **headers: str) -> None:
            self.headers = headers

    assert not _origin_allowed(Handshake(origin="null"), None)  # type: ignore[arg-type]
    assert not _origin_allowed(Handshake(origin="null", host=""), None)  # type: ignore[arg-type]
    assert _origin_allowed(Handshake(origin="https://App.example", host="app.example"), None)  # type: ignore[arg-type]
    assert _origin_allowed(Handshake(host="app.example"), None)  # type: ignore[arg-type]


def test_socket_hello_timeout_and_garbage(sync: Synclith[User]) -> None:
    app = create_app(sync, current_user, hello_timeout=0.05)
    client = TestClient(app, cookies={"user": "alice"})
    with client.websocket_connect("/events") as socket:
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_json()
        assert closed.value.code == 4400
    nested = "[" * 10_000
    for garbage in ("not json", "[]", nested, json.dumps({"type": "hello", "x": "y" * 20_000})):
        with client.websocket_connect("/events") as socket:
            socket.send_text(garbage)
            with pytest.raises(WebSocketDisconnect) as closed:
                socket.receive_json()
            assert closed.value.code == 4400


def test_socket_token_authentication(sync: Synclith[User]) -> None:
    async def by_token(_socket, token: str | None) -> User | None:
        return USERS.get(token or "")

    client = TestClient(create_app(sync, current_user, authenticate_socket=by_token))
    with client.websocket_connect("/events") as socket:
        socket.send_json(hello(sync, token="alice"))
        assert socket.receive_json()["type"] == "ready"
    with client.websocket_connect("/events") as socket:
        socket.send_json(hello(sync, token="wrong"))
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_json()
        assert closed.value.code == 4401
    # Anything but text never reaches the application's callback, which would fail on it.
    for token in ({"alice": 1}, ["alice"], 1):
        with client.websocket_connect("/events") as socket:
            socket.send_json(hello(sync, token=token))
            with pytest.raises(WebSocketDisconnect) as closed:
                socket.receive_json()
            assert closed.value.code == 4400


def test_signing_out_ends_open_sockets(client: TestClient, sync: Synclith[User]) -> None:
    with client.websocket_connect("/ref/events") as socket:
        socket.send_json(hello(sync))
        assert socket.receive_json()["type"] == "ready"
        USERS.pop("alice")
        try:
            sync.access_changed("alice")
            with pytest.raises(WebSocketDisconnect) as closed:
                [socket.receive_json() for _ in range(1000)]
            assert closed.value.code == 4401
        finally:
            USERS["alice"] = ALICE
