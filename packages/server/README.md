# Synclith

**Synclith caches reference data in the browser and keeps it in sync with the server.** Reference data means the lists that
almost every screen needs: countries, currencies, tax rates, statuses, categories.

This is the package for the server. It gives every list a version, tells browsers which of their copies are outdated, and
notifies them about committed changes.

The core needs only the standard library. Modules for SQLAlchemy, Starlette and FastAPI are included. In the browser, use
the [npm package](https://www.npmjs.com/package/synclith) or anything else that speaks the
[protocol](https://github.com/dev-break/synclith/blob/main/docs/protocol.md).

```bash
pip install "synclith[fastapi,sqlalchemy]"
```

```python
from synclith import Synclith
from synclith.sqlalchemy import SQLAlchemyVersionStore, track
from synclith.starlette import create_app

store = SQLAlchemyVersionStore(engine)
store.create_tables()
sync = Synclith(store, identify=lambda user: f"{user.org_id}:{user.id}", secret=SECRET)


@sync.dataset("countries")
def countries():
    with SessionLocal() as session:
        return [{"code": c.code, "name": c.name} for c in session.scalars(select(Country))]


track(sync, SessionLocal, {Country: "countries"})  # every commit creates a version
app.mount("/api/synclith", create_app(sync, authenticate=current_user))
```

- Versions and data are committed together. Rolled back changes are never announced.
- Several server processes need no message broker.
- `sync.require_current()` protects operations from outdated data.

Documentation:

- [Website and live demonstration](https://synclith.devbreak.dev)
- [Getting started](https://github.com/dev-break/synclith/blob/main/docs/getting-started.md)
- [Server guide](https://github.com/dev-break/synclith/blob/main/docs/server.md)
- [How consistency is guaranteed](https://github.com/dev-break/synclith/blob/main/docs/consistency.md)

MIT license © 2026 DevBreak
