"""Opt-in end-to-end salary delivery test against an isolated local MongoDB."""
import asyncio
import json
import os
import socket
import uuid
from unittest.mock import AsyncMock
from urllib.parse import urlsplit

import pytest


def test_salary_receipt_delivery_with_isolated_mongodb(monkeypatch):
    mongo_url = os.environ.get("SALARY_TEST_MONGO_URL")
    if not mongo_url:
        pytest.skip("Set SALARY_TEST_MONGO_URL to an isolated local MongoDB instance")
    address = urlsplit(mongo_url)
    if address.scheme != "mongodb" or address.hostname not in ("127.0.0.1", "localhost", "::1") or not address.port:
        pytest.fail("SALARY_TEST_MONGO_URL must point to an explicitly ported loopback MongoDB instance")

    import event_bus
    import httpx
    import messente_service
    import server
    import uvicorn
    import websockets
    from motor.motor_asyncio import AsyncIOMotorClient

    async def run():
        client = AsyncIOMotorClient(mongo_url, serverSelectionTimeoutMS=3000)
        name = "salary_delivery_test_" + uuid.uuid4().hex
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setenv("APP_PUBLIC_URL", "https://example.com")
        monkeypatch.setattr(server, "get_company_section", AsyncMock(return_value={
            "enabled": True, "sms_from": "Test", "api_password": "test",
        }))
        sms = AsyncMock(return_value={
            "omnimessage_id": "test-omni",
            "messages": [{"channel": "sms", "message_id": "test-sms"}],
        })
        monkeypatch.setattr(messente_service, "send_sms", sms)
        user = {"id": "admin-1", "name": "Admin", "role": "admin", "active_company_id": "company-1"}
        printer = {"id": "printer-1", "company_id": "company-1", "name": "Testprinter",
                   "revoked": False, "kiosk_ids": ["isolated-test-printer"]}
        monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(128)
        listener.setblocking(False)
        port = listener.getsockname()[1]
        webserver = uvicorn.Server(uvicorn.Config(server.app, lifespan="off", log_level="error"))
        web_task = None
        try:
            await db.salary_periods.create_index(
                [("company_id", 1), ("employee_id", 1), ("period_year", 1), ("period_month", 1)], unique=True,
            )
            await db.companies.insert_one({"id": "company-1", "name": "Testbedrijf"})
            await db.employees.insert_one({
                "id": "employee-1", "company_id": "company-1", "name": "Test Werknemer",
                "phone": "+5971234567", "monthly_salary": 1000, "currency": "SRD", "active": True,
            })
            await db.kiosk_printers.insert_one(printer.copy())
            await db.kiosk_id_owners.insert_one({"kiosk_id": "isolated-test-printer", "company_id": "company-1"})
            await event_bus.ensure_started(db)
            web_task = asyncio.create_task(webserver.serve(sockets=[listener]))
            async def wait_started():
                while not webserver.started:
                    if web_task.done():
                        await web_task
                        raise RuntimeError("Testserver startte niet")
                    await asyncio.sleep(0.01)
            await asyncio.wait_for(wait_started(), 5)
            async with websockets.connect(f"ws://127.0.0.1:{port}/api/kiosk/ws?device=isolated-test-printer") as ws:
                await ws.send(json.dumps({"type": "ping"}))
                assert json.loads(await asyncio.wait_for(ws.recv(), 5))["type"] == "printer_ready"
                await asyncio.sleep(0.15)
                payout_id = str(uuid.uuid4())
                body = {"employee_id": "employee-1", "period_month": 3, "period_year": 2026,
                        "amount": "250.25", "request_id": payout_id, "cash_enabled": False}
                async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=10) as api:
                    results = await asyncio.gather(*[api.post("/api/salary-payouts", json=body) for _ in range(3)])
                    assert all(result.status_code == 200 and result.json()["paid"] == 250.25 for result in results)
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    assert event["type"] == "REMOTE_PRINT"
                    assert event["target"] == "printer-1" and event["company_id"] == "company-1"
                    assert event["template"] == "lines" and event["receipt_type"] == "salary"
                    assert any("SALARIS UITBETALING" in line["text"] for line in event["lines"])
                    assert any("250,25" in line["text"] for line in event["lines"])
                    await ws.send(json.dumps({"type": "REMOTE_PRINT_DONE", "job_id": event["job_id"], "ok": True}))
                    async def wait_for_print_ack():
                        while not await db.sse_events.find_one({"payload.type": "REMOTE_PRINT_DONE", "payload.job_id": event["job_id"]}):
                            await asyncio.sleep(0.01)
                    await asyncio.wait_for(wait_for_print_ack(), 5)
                    sms.assert_awaited_once()
                    message = sms.await_args.args[2]
                    token = message.rsplit("/", 1)[-1]
                    receipt = await api.get(f"/api/r/{token}")
                    assert receipt.headers["content-type"] == "image/jpeg"
                    assert receipt.headers["cache-control"] == "private, no-store"
                    period = await db.salary_periods.find_one({"company_id": "company-1"}, {"_id": 0})
                    delivery = period["payouts"][0]["delivery"]
                    assert delivery["sms"]["status"] == "accepted"
                    assert delivery["print"]["status"] == "queued"
                    assert await db.sms_history.count_documents({"company_id": "company-1", "status": "accepted"}) == 1
                    assert (await api.post("/api/salary-payouts", json=body)).status_code == 200
                    sms.assert_awaited_once()
                    with pytest.raises(asyncio.TimeoutError):
                        await asyncio.wait_for(ws.recv(), 0.3)
                    assert (await api.post(f"/api/salary-payouts/{period['id']}/{payout_id}/reverse")).status_code == 200
                    reversed_period, reversed_payout = await server._find_salary_payout("company-1", period["id"], payout_id)
                    data = await server._salary_receipt_data(reversed_period, reversed_payout)
                    assert any(line["text"] == "TERUGGEDRAAID" for line in data["lines"])
                    assert (await api.get(f"/api/r/{token}")).content != receipt.content

                    second = {**body, "period_month": 4, "request_id": str(uuid.uuid4())}
                    with monkeypatch.context() as paused:
                        paused.setattr(server, "_process_salary_delivery", AsyncMock(return_value={}))
                        assert (await api.post("/api/salary-payouts", json=second)).status_code == 200
                    second_period = await db.salary_periods.find_one({"company_id": "company-1", "period_month": 4})
                    assert (await api.post(f"/api/salary-payouts/{second_period['id']}/{second['request_id']}/reverse")).status_code == 200
                    cancelled = await db.salary_periods.find_one({"id": second_period["id"]})
                    assert cancelled["payouts"][0]["delivery"]["sms"]["status"] == "cancelled"
                    assert cancelled["payouts"][0]["delivery"]["print"]["status"] == "cancelled"
                    assert (await api.post("/api/salary-payouts", json=second)).status_code == 200
                    await db.salary_periods.update_one(
                        {"id": period["id"], "payouts.id": payout_id},
                        {"$set": {"payouts.$.delivery.sms.status": "pending", "payouts.$.delivery.print.status": "pending"}},
                    )
                    await server._recover_salary_deliveries()
                    cancelled = await db.salary_periods.find_one({"id": period["id"]})
                    assert cancelled["payouts"][0]["delivery"]["sms"]["status"] == "cancelled"
                    assert cancelled["payouts"][0]["delivery"]["print"]["status"] == "cancelled"
                    sms.assert_awaited_once()
                    with pytest.raises(asyncio.TimeoutError):
                        await asyncio.wait_for(ws.recv(), 0.3)
        finally:
            if web_task:
                webserver.should_exit = True
                await asyncio.wait_for(web_task, 5)
            listener.close()
            await event_bus.shutdown()
            await client.drop_database(name)
            client.close()

    asyncio.run(run())
