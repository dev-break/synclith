"""Halden without Synclith: one endpoint per dataset, loaded again whenever needed."""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI
from halden.config import Settings
from halden.domain import Domain, Hooks, compare_shown_values
from halden.models import Database
from halden.web import CurrentUser, create_app

settings = Settings()
domain = Domain(
    Database(settings.database_path),
    settings,
    Hooks(verify_references=compare_shown_values),
)


def add_reference_endpoints(app: FastAPI) -> None:
    @app.get("/api/reference/{dataset}")
    def read_reference(user: CurrentUser, dataset: str) -> list[dict[str, Any]]:
        return domain.read_reference(user, dataset)


app = create_app(domain, "baseline", add_reference_endpoints)
