"""Demo data. Companies, people and rates are invented."""

from __future__ import annotations

import json
from functools import cache
from pathlib import Path
from typing import Any

from sqlalchemy import insert
from sqlalchemy.orm import Session

from ..models import REFERENCE_TABLES, Invoice, User

Row = dict[str, Any]

USERS = [
    {"id": "ines", "name": "Ines Duarte", "org": "nordic", "role": "manager"},
    {"id": "tomas", "name": "Tomas Berg", "org": "nordic", "role": "accountant"},
    {"id": "mira", "name": "Mira Osei", "org": "iberia", "role": "auditor"},
]

ORGANIZATIONS = {"nordic": "Halden Nordic", "iberia": "Halden Iberia"}


def _rows(text: str, *fields: str) -> list[Row]:
    rows = []
    for line in text.strip().splitlines():
        code, label, *values = (part.strip() for part in line.split("|"))
        attributes: Row = {}
        for field, value in zip(fields, values, strict=True):
            attributes[field] = int(value) if value.lstrip("-").isdigit() else value
        rows.append({"code": code, "label": label, **attributes})
    return rows


def _file(name: str) -> list[Row]:
    rows: list[Row] = json.loads((Path(__file__).parent / f"{name}.json").read_text("utf-8"))
    return rows


CUSTOMER_NAMES = """
Aldermoor Shipping|Norwick Instruments|Fjordline Timber|Brightwater Foods|Castellan Print
Dunmore Textiles|Eastgate Logistics|Ferrum Castings|Granite & Pine|Harbour Optics
Iverson Marine|Juniper Clinics|Kestrel Avionics|Lindqvist Papir|Marlowe Ceramics
Nettlebed Dairy|Oakhurst Rail|Pembroke Glass|Quarry Lane Media|Ravensworth Seeds
Solvang Energi|Tideway Rentals|Underhill Coffee|Vantage Surveying|Westbrook Labs
Yarrow Pharma|Zennor Fisheries|Ashdown Bearings|Birchfield Audio|Copperline Signs
Drayton Mills|Elmsworth Tools|Foxglove Hotels|Glenmore Spirits|Hallam Precision
Inkwell Archives|Kirkwall Boats|Larkspur Travel|Mistral Cooling|Northgate Security
Orchard Row Bakery|Pinefold Joinery|Redcar Coatings|Saltmarsh Salvage|Thornbury Vets
Upland Wool|Verdant Roofing|Whitcombe Legal|Amberley Lighting|Blackwood Forestry
Crestfall Batteries|Dovetail Fittings|Eskdale Quarries|Farrow Packaging|Greyfriars Books
Holloway Diving|Ivywell Cosmetics|Kingsley Freight|Lowther Plastics|Merrow Desalination
"""


def _customers() -> list[Row]:
    names = [name for line in CUSTOMER_NAMES.strip().splitlines() for name in line.split("|")]
    places = [("NO", "NOK"), ("SE", "SEK"), ("DE", "EUR"), ("ES", "EUR"), ("GB", "GBP")]
    places += [("PT", "EUR"), ("DK", "DKK"), ("FR", "EUR"), ("NL", "EUR"), ("PL", "PLN")]
    categories = ["KEY", "MID", "SMB", "PUB", "INT", "NEW"]
    return [
        {
            "code": f"C{1001 + index}",
            "label": name,
            "country": places[index % len(places)][0],
            "currency": places[index % len(places)][1],
            "category": categories[(index * 5) % len(categories)],
        }
        for index, name in enumerate(names)
    ]


ACCOUNT_GROUPS = {
    "ASSET": (1000, "Cash at bank|Petty cash|Trade receivables|Doubtful receivables|Accrued income"
              "|Prepaid insurance|Prepaid rent|Raw materials|Work in progress|Finished goods"
              "|Machinery|Vehicles|Office equipment|Computer hardware|Capitalized software"
              "|Leasehold improvements|Accumulated depreciation|Input tax recoverable"),
    "LIAB": (2000, "Trade payables|Accrued expenses|Payroll payable|Social security payable"
             "|Output tax payable|Corporate tax payable|Deferred revenue|Customer deposits"
             "|Short-term loans|Long-term loans|Lease liabilities|Warranty provision"),
    "EQUITY": (3000, "Share capital|Share premium|Retained earnings|Result for the year"
               "|Revaluation reserve|Currency translation reserve"),
    "REVENUE": (4000, "Domestic sales|Export sales|Service revenue|Subscription revenue"
                "|Licence revenue|Rental income|Freight recharged|Discounts granted|Returns"
                "|Other operating income"),
    "COGS": (5000, "Materials consumed|Purchased goods|Subcontractors|Inbound freight"
             "|Customs duties|Packaging|Production energy|Inventory adjustments"),
    "OPEX": (6000, "Salaries|Overtime|Employer contributions|Pension cost|Recruitment|Training"
             "|Office rent|Electricity|Cleaning|Repairs and maintenance|Travel|Accommodation"
             "|Per diem|Client entertainment|Marketing|Trade fairs|Telephone|Hosting"
             "|Software subscriptions|Consultants|Legal fees|Audit fees|Insurance|Postage"
             "|Bank charges|Memberships|Depreciation of equipment|Amortization of software"),
    "FIN": (8000, "Interest income|Interest expense|Exchange gains|Exchange losses"
            "|Impairment of investments|Income tax for the year"),
}  # fmt: skip


def _accounts() -> list[Row]:
    return [
        {"code": str(start + index * 10), "label": label, "type": kind}
        for kind, (start, labels) in ACCOUNT_GROUPS.items()
        for index, label in enumerate(labels.split("|"))
    ]


@cache
def reference_data() -> dict[str, list[Row]]:
    return {
        "countries": _file("countries"),
        "currencies": _file("currencies"),
        "customers": _customers(),
        "customer-categories": _rows(
            """
            KEY | Key account | Named account manager
            MID | Mid-market | Standard terms
            SMB | Small business | Standard terms
            PUB | Public sector | Purchase order required
            INT | Intercompany | Settled by netting
            NEW | New customer | Prepayment below credit check
            """,
            "note",
        ),
        "departments": _rows(
            """
            N-FIN | Finance | nordic
            N-OPS | Operations | nordic
            N-LOG | Logistics | nordic
            N-SAL | Sales | nordic
            N-ENG | Engineering | nordic
            N-HR | People | nordic
            N-IT | Information technology | nordic
            I-FIN | Finanzas | iberia
            I-COM | Comercial | iberia
            I-OPS | Operaciones | iberia
            I-LEG | Legal | iberia
            I-ALM | Almacén | iberia
            """,
            "org",
        ),
        "cost-centers": _rows(
            """
            100 | Group management | Overhead
            110 | Finance and control | Overhead
            120 | Human resources | Overhead
            130 | Workplace services | Overhead
            200 | Plant Halden | Production
            210 | Plant Setúbal | Production
            220 | Tool shop | Production
            230 | Quality lab | Production
            300 | Warehouse north | Logistics
            310 | Warehouse south | Logistics
            320 | Outbound freight | Logistics
            400 | Direct sales | Sales
            410 | Partner sales | Sales
            420 | Customer service | Sales
            500 | Product development | R&D
            510 | Applied research | R&D
            600 | Internal systems | IT
            610 | Customer platforms | IT
            """,
            "group",
        ),
        "document-types": _rows(
            """
            INV | Invoice | 1
            CRN | Credit note | -1
            PRO | Pro forma invoice | 1
            DEB | Debit note | 1
            ADV | Advance invoice | 1
            COR | Corrective invoice | 1
            SLF | Self-billed invoice | 1
            """,
            "sign",
        ),
        "transaction-statuses": _rows(
            """
            DRAFT | Draft | neutral
            SUBMITTED | Awaiting approval | progress
            APPROVED | Approved | progress
            SENT | Sent | progress
            PARTIAL | Partially paid | attention
            PAID | Paid | positive
            OVERDUE | Overdue | negative
            DISPUTED | Disputed | attention
            VOID | Void | neutral
            """,
            "tone",
        ),
        "payment-methods": _rows(
            """
            SEPA | SEPA credit transfer
            SDD | SEPA direct debit
            WIRE | International wire
            CARD | Corporate card
            CHECK | Bank check
            NET | Intercompany netting
            FACT | Factoring
            """
        ),
        "payment-terms": _rows(
            """
            D0 | Due on receipt | 0
            D7 | Net 7 days | 7
            D14 | Net 14 days | 14
            D30 | Net 30 days | 30
            D45 | Net 45 days | 45
            D60 | Net 60 days | 60
            D90 | Net 90 days | 90
            """,
            "days",
        ),
        "tax-rates": _rows(
            """
            STD | Standard rate | 20
            RED | Reduced rate | 10
            SPR | Super-reduced rate | 5
            ZER | Zero rate | 0
            EXP | Export, exempt | 0
            RCH | Reverse charge | 0
            """,
            "percent",
        ),
        "expense-categories": _rows(
            """
            CONS | Consulting services | 6630
            SOFT | Software and hosting | 6600
            TRAV | Travel | 6500
            FREI | Freight | 5030
            MATL | Materials | 5000
            ENER | Energy | 5060
            MARK | Marketing | 6540
            TRAI | Training | 6050
            RENT | Rent | 6060
            REPA | Maintenance | 6090
            LEGL | Legal and compliance | 6640
            INSU | Insurance | 6660
            """,
            "account",
        ),
        "account-types": _rows(
            """
            ASSET | Assets | Balance sheet
            LIAB | Liabilities | Balance sheet
            EQUITY | Equity | Balance sheet
            REVENUE | Revenue | Income statement
            COGS | Cost of goods sold | Income statement
            OPEX | Operating expenses | Income statement
            FIN | Financial items and tax | Income statement
            """,
            "statement",
        ),
        "chart-of-accounts": _accounts(),
        "approval-limits": _rows(
            """
            manager | Finance manager | 250000
            accountant | Accountant | 25000
            auditor | Auditor | 0
            """,
            "limit",
        ),
    }


#: What "another user" changes when a scenario asks for it. Each change can be told apart
#: at a glance, and repeating it switches back and forth between two values.
ALTERNATIVES: dict[str, tuple[str, Row, Row]] = {
    "tax-rates": ("STD", {"percent": 20}, {"percent": 22}),
    "expense-categories": ("CONS", {"active": True}, {"active": False}),
    "payment-methods": (
        "SEPA",
        {"label": "SEPA credit transfer"},
        {"label": "SEPA instant transfer"},
    ),
    "transaction-statuses": ("SENT", {"label": "Sent"}, {"label": "Sent to customer"}),
    "customer-categories": ("KEY", {"label": "Key account"}, {"label": "Strategic account"}),
    "payment-terms": ("D30", {"label": "Net 30 days"}, {"label": "Net 30 days, 2% within 10"}),
    "document-types": ("INV", {"label": "Invoice"}, {"label": "Tax invoice"}),
    "customers": ("C1001", {"label": "Aldermoor Shipping"}, {"label": "Aldermoor Maritime"}),
    "departments": ("N-FIN", {"label": "Finance"}, {"label": "Finance and control"}),
    "cost-centers": ("100", {"label": "Group management"}, {"label": "Executive office"}),
    "account-types": ("OPEX", {"label": "Operating expenses"}, {"label": "Overheads"}),
    "chart-of-accounts": ("1000", {"label": "Cash at bank"}, {"label": "Bank accounts"}),
    "approval-limits": ("accountant", {"limit": 25000}, {"limit": 10000}),
    "countries": ("TR", {"label": "Türkiye"}, {"label": "Turkey (Türkiye)"}),
    "currencies": ("TRY", {"label": "Turkish Lira"}, {"label": "Turkish Lira (new)"}),
}


def insert_reference_data(session: Session, workspace_id: str) -> None:
    connection = session.connection()
    for dataset, rows in reference_data().items():
        connection.execute(
            insert(REFERENCE_TABLES[dataset].__table__),
            [
                {
                    "workspace_id": workspace_id,
                    "code": row["code"],
                    "label": row["label"],
                    "active": True,
                    "position": position,
                    "attributes": {
                        key: value for key, value in row.items() if key not in ("code", "label")
                    },
                }
                for position, row in enumerate(rows)
            ],
        )


def insert_users(session: Session, workspace_id: str) -> None:
    session.connection().execute(
        insert(User.__table__), [{"workspace_id": workspace_id, **user} for user in USERS]
    )


def insert_invoices(session: Session, workspace_id: str) -> None:
    customers = reference_data()["customers"]
    categories = [row["code"] for row in reference_data()["expense-categories"]]
    departments = ["N-FIN", "N-OPS", "N-LOG", "N-SAL", "N-ENG", "N-IT"]
    centers = ["110", "200", "300", "400", "500", "600"]
    statuses = ["SENT", "PAID", "PAID", "OVERDUE", "APPROVED", "PARTIAL", "DISPUTED", "PAID"]
    taxes = [("STD", 20), ("STD", 20), ("RED", 10), ("EXP", 0), ("STD", 20), ("RCH", 0)]
    rows = []
    for index in range(46):
        customer = customers[(index * 7) % len(customers)]
        tax_code, percent = taxes[index % len(taxes)]
        net = 180 + (index * 7919) % 18_400
        rows.append(
            {
                "workspace_id": workspace_id,
                "number": f"HN-2026-{index + 1:04d}",
                "position": index + 1,
                "document_type": "CRN" if index % 13 == 12 else "INV",
                "customer": customer["code"],
                "category": categories[(index * 5) % len(categories)],
                "department": departments[index % len(departments)],
                "cost_center": centers[index % len(centers)],
                "payment_method": ["SEPA", "SEPA", "WIRE", "SDD"][index % 4],
                "payment_terms": ["D30", "D14", "D30", "D60"][index % 4],
                "currency": customer["currency"],
                "issued_on": f"2026-{10 + index // 23:02d}-{1 + index % 23:02d}",
                "net": f"{net}.00",
                "tax_code": tax_code,
                "tax_percent": str(percent),
                "total": f"{net * (100 + percent) / 100:.2f}",
                "status": statuses[index % len(statuses)],
                "created_by": ["ines", "tomas"][index % 2],
            }
        )
    session.connection().execute(insert(Invoice.__table__), rows)
