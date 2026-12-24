"""Dataset registry, freshness checks and payload delivery."""

from __future__ import annotations

import asyncio
import copy
import hashlib
import hmac
import inspect
import itertools
import json
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterable, Mapping
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass
from typing import Any, Generic, TypeVar, cast

from .errors import ContextMismatchError, ProtocolError, StaleReferenceError, SynclithError
from .hub import Connection, Hub, Reauthenticate, Send
from .metrics import EventHook, Metrics, logger
from .store import MemoryVersionStore, Snapshot, VersionStore, access_key, partition_key
from .version import Version

P = TypeVar("P")
F = TypeVar("F", bound=Callable[..., Any])

PayloadKey = tuple[str, int, str]

PROTOCOL_VERSION = 1
MAX_DATASETS_PER_REQUEST = 500


@dataclass(frozen=True, slots=True)
class View:
    """The audience a payload is produced for.

    Loaders receive a view and never the principal. Whatever the data depends on must
    therefore be declared through ``partition`` and ``scope``, which are part of the
    version. A loader cannot accidentally return user-specific data under a version that
    other users share.
    """

    dataset: str
    partition: str | None = None
    scope: Any = None


@dataclass(frozen=True, slots=True)
class Dataset(Generic[P]):
    name: str
    load: Callable[[View], Awaitable[Any]]
    schema: int = 1
    partition: Callable[[P], str] | None = None
    scope: Callable[[P], Any] | None = None
    access: Callable[[P], bool] | None = None
    #: Tells it from a dataset that had the same name before.
    registration: int = 0

    def view(self, principal: P) -> View:
        return View(
            self.name,
            None if self.partition is None else str(self.partition(principal)),
            # A copy, because the application may change the original before the loader gets to
            # see it. The data would no longer be what the version stands for.
            None if self.scope is None else copy.deepcopy(self.scope(principal)),
        )


@dataclass(frozen=True, slots=True)
class _Resolved(Generic[P]):
    dataset: Dataset[P]
    view: View
    scope_digest: str

    def version(self, snapshot: Snapshot) -> Version:
        return Version(
            snapshot.epoch,
            self.dataset.schema,
            self.scope_digest,
            snapshot.revision(self.dataset.name, self.view.partition),
        )


class Synclith(Generic[P]):
    """Entry point of the server library.

    ``P`` is the application's own principal type: a user object, a dataclass, a dict of
    token claims. Synclith never inspects it, it only passes it to your callables.

    Args:
        store: Where revisions live. Defaults to process memory.
        identify: Returns a stable identity for a principal, for example
            ``f"{user.org_id}:{user.id}"``. Browser caches are isolated by it.
        secret: Key for the digests exposed to browsers. Set it whenever identities or
            scopes are guessable (sequential ids, e-mail addresses, role names).
        payload_cache_size: How many serialized payloads to keep in memory. Payloads are
            keyed by version, so they never need invalidation. ``0`` disables the cache.
        max_concurrent_loads: Upper bound for loaders running at the same time.
        poll_interval: Seconds between looks at the version store while clients are
            connected. Bounds notification latency for changes committed by other processes.
        heartbeat_interval: Seconds between keep-alive messages on idle connections.
        reauthenticate_interval: Seconds after which a connection's credentials are
            checked again.
        on_event: Called as ``on_event(name, details)`` for every recorded metric.
    """

    def __init__(
        self,
        store: VersionStore | None = None,
        *,
        identify: Callable[[P], str],
        secret: str | bytes | None = None,
        payload_cache_size: int = 256,
        max_concurrent_loads: int = 8,
        poll_interval: float = 1.0,
        heartbeat_interval: float = 20.0,
        reauthenticate_interval: float = 60.0,
        on_event: EventHook | None = None,
    ) -> None:
        self.store: VersionStore = store if store is not None else MemoryVersionStore()
        self.metrics = Metrics(on_event)
        self._identify = identify
        self._secret = secret.encode() if isinstance(secret, str) else (secret or b"")
        self._datasets: dict[str, Dataset[P]] = {}
        self._registrations = itertools.count(1)
        self._payloads: OrderedDict[PayloadKey, bytes] = OrderedDict()
        self._payload_cache_size = payload_cache_size
        self._loading: dict[PayloadKey, asyncio.Task[bytes]] = {}
        self._load_slots = asyncio.Semaphore(max_concurrent_loads)
        self._hub: Hub[P] = Hub(
            self,
            poll_interval=poll_interval,
            heartbeat_interval=heartbeat_interval,
            reauthenticate_interval=reauthenticate_interval,
        )

    # -- Registration -----------------------------------------------------------------

    def register(
        self,
        name: str,
        load: Callable[..., Any],
        *,
        schema: int = 1,
        partition: Callable[[P], str] | None = None,
        scope: Callable[[P], Any] | None = None,
        access: Callable[[P], bool] | None = None,
    ) -> None:
        """Register a dataset.

        Args:
            name: Identifier used by clients.
            load: Sync or async function returning JSON-serializable data. It takes a
                :class:`View`, or nothing when the data is the same for everyone.
            schema: Increase it when the *structure* of the data changes.
            partition: Splits the dataset into independently versioned parts, typically by
                tenant. A change in one partition is invisible to the others.
            scope: What else the data depends on: a role, a set of permissions, a user id.
                Must be JSON-serializable. A different scope means a different version.
            access: Returns ``False`` when the principal must not see the dataset at all.
        """
        if not name or name in self._datasets:
            raise ValueError(f"Dataset {name!r} is empty or already registered")
        takes_view = len(inspect.signature(load).parameters) > 0
        if not takes_view and (partition is not None or scope is not None):
            raise ValueError(
                f"Dataset {name!r} declares a partition or scope, so its loader must accept a View"
            )

        async def loader(view: View) -> Any:
            return await (_call(load, view) if takes_view else _call(load))

        self._datasets[name] = Dataset(
            name, loader, schema, partition, scope, access, next(self._registrations)
        )
        self._hub.registry_changed()

    def dataset(self, name: str, **options: Any) -> Callable[[F], F]:
        """Decorator form of :meth:`register`."""

        def decorate(load: F) -> F:
            self.register(name, load, **options)
            return load

        return decorate

    def unregister(self, name: str) -> None:
        """Withdraw a dataset at runtime. Connected clients drop their copies."""
        del self._datasets[name]
        for key in [key for key in self._payloads if key[0] == name]:
            del self._payloads[key]
        self._hub.registry_changed()

    @property
    def datasets(self) -> tuple[str, ...]:
        return tuple(self._datasets)

    # -- Changes ----------------------------------------------------------------------

    def bump(self, *names: str, partition: str | None = None, tx: Any = None) -> None:
        """Record that datasets changed, as part of the transaction that changed them.

        Pass the SQLAlchemy session or connection holding the data change as ``tx``. The
        new revision then becomes visible if and only if the data does.

        For a partitioned dataset, omitting ``partition`` marks every partition as changed.
        """
        keys = []
        for name in names:
            dataset = self._datasets.get(name)
            if dataset is None:
                raise KeyError(f"Unknown dataset {name!r}")
            if partition is not None and dataset.partition is None:
                raise ValueError(f"Dataset {name!r} is not partitioned")
            keys.append((partition_key(partition), name))
        self.store.bump(keys, tx)
        self._after_commit(tx)

    def access_changed(self, identity: str, *, tx: Any = None) -> None:
        """Record that the permissions of one identity changed.

        Its open connections are re-authenticated and receive a fresh manifest. Clients
        without a connection find out on their next freshness check, because scopes and
        access rules are evaluated on every request.
        """
        self.store.bump([(access_key(identity), "")], tx)
        self._after_commit(tx)

    def nudge(self) -> None:
        """Look for committed changes now instead of at the next poll. Thread-safe."""
        self._hub.wake()

    def _after_commit(self, tx: Any) -> None:
        defer = getattr(self.store, "call_after_commit", None)
        if defer is None or not defer(tx, self.nudge):
            self.nudge()

    # -- Contexts and versions ----------------------------------------------------------

    def identity(self, principal: P) -> str:
        return str(self._identify(principal))

    def context_key(self, principal: P) -> str:
        """Opaque key under which the browser stores this principal's data.

        Return it from your session endpoint and pass it to ``client.activate()``.
        """
        return self._digest("context", self.identity(principal))[:32]

    def _digest(self, *parts: Any) -> str:
        message = json.dumps(_canonical(parts), sort_keys=True, separators=(",", ":"))
        return hmac.new(self._secret, message.encode(), hashlib.sha256).hexdigest()

    def _resolve(self, principal: P) -> dict[str, _Resolved[P]]:
        """Datasets the principal may see, with the view each one resolves to."""
        resolved = {}
        for name, dataset in list(self._datasets.items()):
            if dataset.access is not None and not dataset.access(principal):
                continue
            view = dataset.view(principal)
            digest = (
                "0"
                if view.partition is None and view.scope is None
                else self._digest("scope", name, view.partition, view.scope)[:16]
            )
            resolved[name] = _Resolved(dataset, view, digest)
        return resolved

    async def _read_for(self, resolved: Iterable[_Resolved[P]]) -> Snapshot:
        partitions = {partition_key(None)}
        partitions.update(partition_key(item.view.partition) for item in resolved)
        return await self.store.read(partitions)

    async def versions(self, principal: P) -> dict[str, str]:
        """Current version of every dataset available to the principal."""
        resolved = self._resolve(principal)
        snapshot = await self._read_for(resolved.values())
        return {name: str(item.version(snapshot)) for name, item in resolved.items()}

    # -- Delivery -----------------------------------------------------------------------

    async def fetch(self, principal: P, name: str) -> tuple[str, bytes] | None:
        """Return ``(version, serialized JSON)``, or ``None`` when unavailable."""
        item = self._resolve(principal).get(name)
        if item is None:
            return None
        # The version is read before the data. If a change lands in between, the client
        # ends up with newer data under an older version and simply refreshes once more.
        # The opposite order would label old data as current, and nothing would repair it.
        version = item.version(await self._read_for([item]))
        return str(version), await self._payload(item, version)

    async def sync(
        self,
        principal: P,
        known: Mapping[str, str | None],
        *,
        include_data: bool = True,
    ) -> bytes:
        """Compare the client's versions with the current ones and serialize the answer.

        The response groups dataset names by outcome, so an all-current answer for 15
        datasets is a few hundred bytes:

        * ``current``: the client's copy is up to date.
        * ``changed``: a different version is current, with its data if requested.
        * ``ahead``: the client has a newer revision than this server can see, for example
          because it reads from a lagging replica. The client keeps its copy unconfirmed.
        * ``unavailable``: unknown, withdrawn or forbidden. These are deliberately not
          distinguished, so the response does not reveal which restricted datasets exist.
        * ``failed``: the loader raised. The other datasets are unaffected.
        """
        resolved = self._resolve(principal)
        requested = {name: resolved[name] for name in known if name in resolved}
        snapshot = await self._read_for(requested.values())

        current: list[str] = []
        ahead: list[str] = []
        changed: dict[str, Version] = {}
        for name, item in requested.items():
            version = item.version(snapshot)
            theirs = Version.parse(known[name])
            relation = "incomparable" if theirs is None else theirs.relation_to(version)
            if relation == "same":
                current.append(name)
            elif relation == "newer":
                ahead.append(name)
            else:
                changed[name] = version

        payloads: dict[str, bytes | BaseException] = {}
        if include_data and changed:
            results = await asyncio.gather(
                *(self._payload(requested[name], version) for name, version in changed.items()),
                return_exceptions=True,
            )
            payloads = dict(zip(changed, results, strict=True))

        failed = [name for name, result in payloads.items() if isinstance(result, BaseException)]
        entries = []
        for name, version in changed.items():
            if name in failed:
                continue
            entry = b'"version":' + _dumps(str(version))
            if include_data:
                entry += b',"data":' + cast(bytes, payloads[name])
            entries.append(_dumps(name) + b":{" + entry + b"}")

        unavailable = [name for name in known if name not in resolved]
        self.metrics.record("sync_requests", datasets=len(known))
        for metric, amount in (
            ("datasets_current", len(current)),
            ("datasets_changed", len(entries)),
            ("datasets_ahead", len(ahead)),
            ("datasets_unavailable", len(unavailable)),
        ):
            if amount:
                self.metrics.record(metric, amount)
        return b"".join(
            (
                b'{"protocol":%d,"current":' % PROTOCOL_VERSION,
                _dumps(current),
                b',"changed":{',
                b",".join(entries),
                b'},"ahead":',
                _dumps(ahead),
                b',"unavailable":',
                _dumps(unavailable),
                b',"failed":',
                _dumps(failed),
                b"}",
            )
        )

    async def handle_sync(self, principal: P, payload: Any) -> bytes:
        """Validate a raw request body and answer it. Used by the HTTP integrations."""
        if not isinstance(payload, dict):
            raise ProtocolError("bad_request", "Expected a JSON object.")
        self.check_client(principal, payload)
        known = payload.get("known")
        if (
            not isinstance(known, dict)
            or len(known) > MAX_DATASETS_PER_REQUEST
            or not all(value is None or isinstance(value, str) for value in known.values())
        ):
            raise ProtocolError("bad_request", "'known' must map dataset names to versions.")
        include_data = payload.get("data", True) is not False
        return await self.sync(principal, known, include_data=include_data)

    def check_client(self, principal: P, payload: Mapping[str, Any]) -> None:
        """Reject other protocol versions and requests made for a different principal."""
        protocol = payload.get("protocol")
        # True == 1, but it is no version.
        if protocol is True or protocol != PROTOCOL_VERSION:
            raise ProtocolError(
                "unsupported_protocol", f"This server speaks protocol {PROTOCOL_VERSION}."
            )
        context = payload.get("context")
        if not isinstance(context, str) or not hmac.compare_digest(
            context.encode(errors="replace"), self.context_key(principal).encode()
        ):
            self.metrics.record("context_mismatches")
            raise ContextMismatchError

    async def _payload(self, item: _Resolved[P], version: Version) -> bytes:
        key = (item.dataset.name, item.dataset.registration, str(version))
        cached = self._payloads.get(key)
        if cached is not None:
            self._payloads.move_to_end(key)
            self.metrics.record("payload_cache_hits", dataset=item.dataset.name)
            return cached
        # Many clients ask for the same new version right after a notification. They all
        # wait for one loader call.
        task = self._loading.get(key)
        if task is None:
            task = asyncio.create_task(self._load(item, key))
            self._loading[key] = task
            task.add_done_callback(lambda done: self._finish_load(key, done))
        return await asyncio.shield(task)

    def _finish_load(self, key: PayloadKey, task: asyncio.Task[bytes]) -> None:
        self._loading.pop(key, None)
        if not task.cancelled():
            task.exception()  # Mark as retrieved even if every waiting client went away.

    async def _load(self, item: _Resolved[P], key: PayloadKey) -> bytes:
        name = item.dataset.name
        async with self._load_slots:
            started = asyncio.get_running_loop().time()
            try:
                # NaN and Infinity are not JSON. Browsers would reject the whole response.
                data = _dumps(await item.dataset.load(item.view), allow_nan=False)
            except Exception as error:
                self.metrics.record("load_failures", dataset=name)
                logger.exception("Loading reference dataset %r failed", name)
                raise SynclithError(f"Loading {name!r} failed") from error
        elapsed = asyncio.get_running_loop().time() - started
        self.metrics.record("loads", dataset=name)
        self.metrics.record("load_seconds", elapsed, dataset=name)
        # Not if the dataset was withdrawn in the meantime.
        if self._payload_cache_size > 0 and self._datasets.get(name) is item.dataset:
            self._payloads[key] = data
            while len(self._payloads) > self._payload_cache_size:
                self._payloads.popitem(last=False)
        return data

    # -- Critical operations --------------------------------------------------------------

    def require_current(
        self,
        principal: P,
        claimed: Mapping[str, str | None],
        *,
        datasets: Iterable[str],
        tx: Any = None,
    ) -> None:
        """Refuse to continue unless the client decided on current reference data.

        Call it inside the transaction of the business operation, before reading the
        reference rows. The version rows stay locked until that transaction ends, so the
        data cannot change between this check and your commit.

        Args:
            claimed: Versions the client based its decision on.
            datasets: Everything the operation depends on. A dataset the client did not
                mention counts as stale.
            tx: SQLAlchemy session or connection of the operation.

        Raises:
            StaleReferenceError: With the current version of each outdated dataset.
        """
        names = list(dict.fromkeys(datasets))
        resolved = self._resolve(principal)
        partitions = {partition_key(None)}
        for name in names:
            if name not in self._datasets:
                raise KeyError(f"Unknown dataset {name!r}")
            if name in resolved:
                partitions.add(partition_key(resolved[name].view.partition))
        snapshot = self.store.read_locked(partitions, names, tx)
        stale: dict[str, str | None] = {}
        for name in names:
            if name not in resolved:
                stale[name] = None
                continue
            current = str(resolved[name].version(snapshot))
            if claimed.get(name) != current:
                stale[name] = current
        if stale:
            self.metrics.record("stale_operations_rejected", datasets=sorted(stale))
            raise StaleReferenceError(stale)

    # -- Notifications ---------------------------------------------------------------------

    def connect(
        self, principal: P, send: Send, *, reauthenticate: Reauthenticate[P] | None = None
    ) -> AbstractAsyncContextManager[Connection[P]]:
        """Attach a client to the notification stream.

        Use it to add Synclith to a WebSocket endpoint you already have::

            async with sync.connect(user, send=lambda m: ws.send_json({"synclith": m})):
                ...  # your existing receive loop

        Args:
            send: Async callable delivering one JSON-serializable message.
            reauthenticate: Returns the up-to-date principal, or ``None`` once the
                credentials are no longer valid.
        """
        return self._hub.connect(principal, send, reauthenticate)

    @property
    def connections(self) -> tuple[Connection[P], ...]:
        """Clients attached to this process."""
        return tuple(self._hub.connections)

    async def rotate_epoch(self) -> str:
        """Invalidate all versions. Call it after restoring the database from a backup."""
        epoch = await self.store.rotate_epoch()
        self.nudge()
        return epoch


def _canonical(value: Any) -> Any:
    """Turn sets into sorted lists and all keys into text, as other languages see them.

    ``json.dumps()`` sorts keys before it turns them into text. Numbers would then be in
    another order than in a language where they are text from the start.
    """
    if isinstance(value, dict):
        members = {
            key if isinstance(key, str) else json.dumps(key): _canonical(member)
            for key, member in value.items()
        }
        if len(members) != len(value):
            raise TypeError("A scope has keys that are the same as text")
        return members
    if isinstance(value, (list, tuple)):
        return [_canonical(member) for member in value]
    if isinstance(value, (set, frozenset)):
        return [_canonical(member) for member in sorted(value)]
    return value


def _dumps(value: Any, *, allow_nan: bool = True) -> bytes:
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=allow_nan)
    try:
        return text.encode()
    except UnicodeEncodeError:
        # Half of a surrogate pair. It exists in JSON, but only escaped.
        return json.dumps(value, separators=(",", ":"), allow_nan=allow_nan).encode()


async def _call(function: Callable[..., Any], *args: Any) -> Any:
    """Call a sync function in a worker thread or await an async one."""
    if inspect.iscoroutinefunction(function):
        return await function(*args)
    result = await asyncio.to_thread(function, *args)
    if inspect.isawaitable(result):
        return await result
    return result
