import asyncio
import copy
import hashlib
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException


def sample_period():
    return {
        "id": "period-1", "company_id": "company-1", "employee_id": "employee-1",
        "employee_name": "Voorbeeld Werknemer", "period_month": 3, "period_year": 2026,
        "salary_cents": 100000, "paid_cents": 25000, "currency": "SRD",
        "payouts": [{
            "id": "payout-1", "amount_cents": 25000, "created_at": "2026-03-01T10:00:00+00:00",
            "cash_enabled": False, "reversed": False,
            "delivery": {"sms": {"status": "pending"}, "print": {"status": "pending"}},
        }],
    }


class Periods:
    def __init__(self, period):
        self.period = period

    async def find_one(self, query, *_args):
        if query.get("id") != self.period["id"] or query.get("company_id") != self.period["company_id"]:
            return None
        return copy.deepcopy(self.period)

    async def update_one(self, query, update):
        payout = self.period["payouts"][0]
        match = query.get("payouts", {}).get("$elemMatch", {})
        if match:
            channel = next(key.split(".")[1] for key in match if key.startswith("delivery."))
            if (payout["id"] != match["id"] or payout["delivery"][channel]["status"] != "pending"
                    or payout["reversed"] != match.get("reversed")):
                return SimpleNamespace(modified_count=0)
        else:
            channel = next(iter(update["$set"])).split(".")[3]
        value = next(iter(update["$set"].values()))
        if match:
            payout["delivery"][channel]["status"] = value
        else:
            payout["delivery"][channel] = value
        return SimpleNamespace(modified_count=1)


def setup_delivery(monkeypatch, period=None):
    import server
    period = period or sample_period()
    periods = Periods(period)
    monkeypatch.setattr(server, "db", SimpleNamespace(
        salary_periods=periods,
        employees=SimpleNamespace(find_one=AsyncMock(return_value={"phone": "+5971234567"})),
    ))
    monkeypatch.setattr(server, "get_company_section", AsyncMock(return_value={"enabled": True, "sms_from": "SuriRent"}))
    sms = AsyncMock(return_value={"channel": "sms"})
    message = AsyncMock(return_value="Bon https://example.com/api/r/token")
    printers = AsyncMock(return_value=[{"id": "printer-1"}])
    receipt = AsyncMock(return_value={"template": "lines", "receipt_type": "salary", "lines": []})
    printer = AsyncMock(return_value="job-1")
    monkeypatch.setattr(server, "_send_company_sms", sms)
    monkeypatch.setattr(server, "_sms_document_message", message)
    monkeypatch.setattr(server, "_online_printers", printers)
    monkeypatch.setattr(server, "_salary_receipt_data", receipt)
    monkeypatch.setattr(server, "_publish_remote_print", printer)
    return server, periods, sms, message, printer


def test_concurrent_retries_send_and_print_once(monkeypatch):
    server, periods, sms, message, printer = setup_delivery(monkeypatch)

    async def run():
        await asyncio.gather(*[
            server._process_salary_delivery(copy.deepcopy(periods.period), "payout-1")
            for _ in range(3)
        ])
        return await server._process_salary_delivery(copy.deepcopy(periods.period), "payout-1")

    result = asyncio.run(run())
    sms.assert_awaited_once()
    message.assert_awaited_once()
    printer.assert_awaited_once()
    assert printer.await_args.args[:2] == ("company-1", "printer-1")
    assert printer.await_args.kwargs["strict"] is True
    assert result["payouts"][0]["delivery"]["sms"]["status"] == "accepted"
    assert result["payouts"][0]["delivery"]["print"]["status"] == "queued"


def test_unconfirmed_sms_is_not_retried_and_missing_printer_is_reported(monkeypatch):
    server, periods, sms, _message, printer = setup_delivery(monkeypatch)
    sms.side_effect = TimeoutError("Provider timeout")
    monkeypatch.setattr(server, "_online_printers", AsyncMock(return_value=[]))

    async def run():
        await server._process_salary_delivery(copy.deepcopy(periods.period), "payout-1")
        return await server._process_salary_delivery(copy.deepcopy(periods.period), "payout-1")

    result = asyncio.run(run())
    assert result["payouts"][0]["delivery"]["sms"]["status"] == "unconfirmed"
    assert result["payouts"][0]["delivery"]["print"]["status"] == "unavailable"
    sms.assert_awaited_once()
    printer.assert_not_awaited()


def test_whatsapp_fallback_is_not_reported_as_sms_acceptance(monkeypatch):
    server, periods, sms, _message, _printer = setup_delivery(monkeypatch)
    sms.return_value = {"channel": "whatsapp"}
    result = asyncio.run(server._process_salary_delivery(copy.deepcopy(periods.period), "payout-1"))
    assert result["payouts"][0]["delivery"]["sms"]["status"] == "whatsapp_accepted"
    assert sms.await_args.kwargs["whatsapp_fallback"]["body"] == "Bon https://example.com/api/r/token"


def test_remote_print_is_company_scoped_and_bus_failure_is_visible(monkeypatch):
    import event_bus
    import server

    monkeypatch.setattr(server, "db", SimpleNamespace(
        kiosk_printers=SimpleNamespace(find_one=AsyncMock(return_value={"id": "printer-1"})),
    ))
    monkeypatch.setattr(server, "_online_printers", AsyncMock(return_value=[{"id": "printer-1"}]))
    monkeypatch.setattr(event_bus, "_coll", None)
    with pytest.raises(RuntimeError, match="Eventbus"):
        asyncio.run(server._publish_remote_print("company-1", "printer-1", {"data": {}}, strict=True))
    assert server.db.kiosk_printers.find_one.await_args.args[0]["company_id"] == "company-1"
    monkeypatch.setattr(server, "_online_printers", AsyncMock(return_value=[]))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(server._publish_remote_print("company-1", "printer-1", {"data": {}}, strict=True))
    assert exc.value.status_code == 409


def test_recovery_processes_only_pending_delivery(monkeypatch):
    import server

    period = sample_period()
    period["payouts"].append({**period["payouts"][0], "id": "payout-2",
                              "delivery": {"sms": {"status": "unconfirmed"}, "print": {"status": "queued"}}})
    cursor = SimpleNamespace(to_list=AsyncMock(return_value=[period]))
    collection = SimpleNamespace(find=lambda *_args: cursor)
    monkeypatch.setattr(server, "db", SimpleNamespace(salary_periods=collection))
    process = AsyncMock()
    monkeypatch.setattr(server, "_process_salary_delivery", process)
    asyncio.run(server._recover_salary_deliveries())
    process.assert_awaited_once_with(period, "payout-1")


def test_reversed_pending_receipt_is_cancelled(monkeypatch):
    period = sample_period()
    period["payouts"][0]["reversed"] = True
    server, periods, sms, message, printer = setup_delivery(monkeypatch, period)
    result = asyncio.run(server._process_salary_delivery(copy.deepcopy(periods.period), "payout-1"))
    assert result["payouts"][0]["delivery"] == {
        "sms": {"status": "cancelled"}, "print": {"status": "cancelled"},
    }
    sms.assert_not_awaited()
    message.assert_not_awaited()
    printer.assert_not_awaited()


def test_salary_receipt_link_is_scoped_private_and_marks_reversal(monkeypatch):
    import server

    period = sample_period()
    period["payouts"][0]["reversed"] = True
    links = {}

    async def insert_link(doc):
        links[doc["_id"]] = doc

    async def find_link(query):
        link = links.get(query["_id"])
        return link if link and link["expires_at"] > server.now_utc() else None

    monkeypatch.setenv("APP_PUBLIC_URL", "https://example.com")
    monkeypatch.setattr(server, "db", SimpleNamespace(
        salary_periods=Periods(period),
        sms_receipt_links=SimpleNamespace(insert_one=insert_link, find_one=find_link),
        companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Bedrijf"})),
        company_settings=SimpleNamespace(find_one=AsyncMock(return_value={})),
    ))

    async def run():
        message = await server._sms_document_message("company-1", "salary_payout", "period-1:payout-1", "Uw salarisbon.")
        token = message.rsplit("/", 1)[-1]
        link = links[hashlib.sha256(token.encode("ascii")).hexdigest()]
        assert token not in repr(link)
        data = await server._salary_receipt_data(period, period["payouts"][0])
        assert any(row["text"] == "TERUGGEDRAAID" for row in data["lines"])
        response = await server.sms_receipt_image(token)
        assert response.media_type == "image/jpeg"
        assert response.headers["cache-control"] == "private, no-store"
        link["company_id"] = "other-company"
        with pytest.raises(HTTPException) as exc:
            await server.sms_receipt_image(token)
        assert exc.value.status_code == 404
        link["company_id"] = "company-1"
        link["expires_at"] = server.now_utc()
        with pytest.raises(HTTPException) as exc:
            await server.sms_receipt_image(token)
        assert exc.value.status_code == 404

    asyncio.run(run())
