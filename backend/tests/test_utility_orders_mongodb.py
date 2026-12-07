"""Opt-in utility order integration test using only an isolated local MongoDB."""
import asyncio
import hashlib
import json
import os
import socket
import uuid
from datetime import timedelta
from unittest.mock import AsyncMock
from urllib.parse import urlsplit

import pytest


def test_utility_orders_with_isolated_mongodb(monkeypatch):
    mongo_url = os.environ.get("UTILITY_TEST_MONGO_URL")
    if not mongo_url:
        pytest.skip("Set UTILITY_TEST_MONGO_URL to an isolated local MongoDB instance")
    address = urlsplit(mongo_url)
    if address.scheme != "mongodb" or address.hostname not in ("127.0.0.1", "localhost", "::1") or not address.port:
        pytest.fail("UTILITY_TEST_MONGO_URL must point to an explicitly ported loopback MongoDB instance")

    import event_bus
    import httpx
    import server
    import uvicorn
    import websockets
    from motor.motor_asyncio import AsyncIOMotorClient

    async def run():
        client = AsyncIOMotorClient(mongo_url, serverSelectionTimeoutMS=3000)
        name = "utility_order_test_" + uuid.uuid4().hex
        db = client[name]
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setenv("APP_PUBLIC_URL", "https://example.com")
        monkeypatch.setattr(server, "get_company_section", AsyncMock(return_value={"enabled": True, "sms_from": "Test"}))
        sms = AsyncMock()
        monkeypatch.setattr(server, "_send_company_sms", sms)
        user = {"id": "admin-1", "role": "admin", "active_company_id": "company-1"}
        monkeypatch.setitem(server.app.dependency_overrides, server.get_current_user, lambda: user)
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(128)
        listener.setblocking(False)
        port = listener.getsockname()[1]
        webserver = uvicorn.Server(uvicorn.Config(server.app, lifespan="off", log_level="error"))
        web_task = None
        try:
            await db.utility_accounts.create_index([("company_id", 1), ("provider", 1), ("customer_number", 1), ("connection_number", 1)], unique=True)
            await db.utility_bills.create_index([("company_id", 1), ("account_id", 1), ("period", 1)], unique=True)
            await db.utility_orders.create_index([("company_id", 1), ("id", 1)], unique=True)
            await db.companies.insert_one({"id": "company-1", "name": "Testbedrijf"})
            await db.employees.insert_many([
                {"id": "e1", "company_id": "company-1", "name": "Een", "phone": "+5971234567", "active": True},
                {"id": "e2", "company_id": "company-1", "name": "Zoë Maria van der Heijden-Santoso", "phone": "+5971234568", "active": True},
                {"id": "other", "company_id": "company-2", "name": "Ander", "phone": "+5971234569", "active": True},
            ])
            await db.kiosk_printers.insert_one({"id": "p1", "company_id": "company-1", "name": "Test", "revoked": False, "kiosk_ids": ["isolated-utility-printer"]})
            await db.kiosk_id_owners.insert_one({"kiosk_id": "isolated-utility-printer", "company_id": "company-1"})
            await event_bus.ensure_started(db)
            web_task = asyncio.create_task(webserver.serve(sockets=[listener]))

            async def wait_started():
                while not webserver.started:
                    if web_task.done():
                        await web_task
                        raise RuntimeError("Testserver startte niet")
                    await asyncio.sleep(0.01)

            await asyncio.wait_for(wait_started(), 5)
            async with websockets.connect(f"ws://127.0.0.1:{port}/api/kiosk/ws?device=isolated-utility-printer") as ws:
                await ws.send(json.dumps({"type": "ping"}))
                assert json.loads(await asyncio.wait_for(ws.recv(), 5))["type"] == "printer_ready"
                await asyncio.sleep(0.15)
                async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=10) as api:
                    accounts = [
                        {"provider": "ebs", "customer_number": "0001", "connection_number": "001", "address": "Eerste straat"},
                        {"provider": "ebs", "customer_number": "0001", "connection_number": "002", "address": "Tweede straat"},
                        {"provider": "swm", "customer_number": "3", "connection_number": "4", "name": "Naam"},
                        {"provider": "telesur", "customer_number": "5", "name": "Naam"},
                    ]
                    ids = []
                    bills = []
                    for index, account in enumerate(accounts):
                        response = await api.post("/api/utility-orders/accounts", json=account)
                        assert response.status_code == 200, response.text
                        ids.append(response.json()["id"])
                        response = await api.post("/api/utility-orders/bills", json={"account_id": ids[-1], "period": "2026-03", "amount": str(index + 1) + ".25"})
                        assert response.status_code == 200, response.text
                        bills.append(response.json()["id"])
                    assert (await api.post("/api/utility-orders/accounts", json=accounts[0])).status_code == 409
                    assert (await api.post("/api/utility-orders/bills", json={"account_id": ids[0], "period": "2026-03", "amount": "1.25"})).status_code == 409
                    assert (await api.post("/api/utility-orders/bills", json={"account_id": ids[0], "period": "2026-04", "amount": "1.001"})).status_code == 400
                    body = {"request_id": str(uuid.uuid4()), "bill_ids": bills, "employee_ids": ["e1", "e2"]}
                    results = await asyncio.gather(*[api.post("/api/utility-orders", json=body) for _ in range(3)])
                    assert all(result.status_code == 200 for result in results), [result.text for result in results]
                    order = await db.utility_orders.find_one({"id": body["request_id"]})
                    assert sum(bill["amount_cents"] for bill in order["bills"]) == 1100
                    assert all(recipient["sms"]["status"] == "accepted" for recipient in order["recipients"])
                    assert order["printing"]["status"] == "queued"
                    assert sms.await_count == 2
                    from messente_service import MessenteError, validate_sms_body
                    messages = {call.args[2]: call.args[3] for call in sms.await_args_list}
                    for phone, employee_name in (("+5971234567", "Een"), ("+5971234568", "Zoë Maria van der Heijden-Santoso")):
                        message = messages[phone]
                        assert message.startswith(
                            f"Beste {employee_name}, er staat een nieuwe betaalopdracht voor EBS, SWM en Telesur. "
                            "Bekijk het openstaande bedrag via onderstaande link:\nhttps://example.com/api/r/"
                        )
                        validate_sms_body(message, max_segments=4)
                    assert len({message.rsplit("/", 1)[-1] for message in messages.values()}) == 2
                    with pytest.raises(MessenteError):
                        validate_sms_body(messages["+5971234568"], max_segments=3)
                    assert all(call.kwargs["max_segments"] == 4 for call in sms.await_args_list)
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    assert event["type"] == "REMOTE_PRINT"
                    assert event["target"] == "p1" and event["company_id"] == "company-1"
                    assert event["receipt_type"] == "utility_order"
                    lines = [line["text"] for line in event["lines"]]
                    assert "EBS STROOM" in lines and "SWM WATER" in lines and "TELESUR INTERNET" in lines
                    assert any("11,00" in line for line in lines)
                    with pytest.raises(asyncio.TimeoutError):
                        await asyncio.wait_for(ws.recv(), 0.3)
                    token = sms.await_args_list[0].args[3].rsplit("/", 1)[-1]
                    image = await api.get(f"/api/r/{token}")
                    assert image.status_code == 200 and image.headers["content-type"] == "image/jpeg"
                    assert image.headers["cache-control"] == "private, no-store"
                    preview = await api.get(f"/api/utility-orders/{body['request_id']}/receipt-image")
                    assert preview.status_code == 200 and preview.headers["cache-control"] == "private, no-store"
                    assert preview.content == image.content
                    in_progress_id = str(uuid.uuid4())
                    await db.utility_orders.insert_one({
                        "id": in_progress_id, "company_id": "company-1", "printing": {"status": "pending"},
                        "recipients": [{"employee_id": "e1", "sms": {"status": "accepted"}}],
                    })
                    assert (await api.delete(f"/api/utility-orders/{in_progress_id}")).status_code == 409
                    await db.utility_orders.update_one(
                        {"id": in_progress_id},
                        {"$set": {"printing.status": "queued", "recipients.0.sms.status": "sending"}},
                    )
                    assert (await api.delete(f"/api/utility-orders/{in_progress_id}")).status_code == 409
                    await db.utility_orders.update_one(
                        {"id": in_progress_id}, {"$set": {"recipients.0.sms.status": "accepted"}},
                    )
                    assert (await api.delete(f"/api/utility-orders/{in_progress_id}")).status_code == 200
                    assert (await api.delete(f"/api/utility-orders/{body['request_id']}")).status_code == 200
                    assert (await api.delete(f"/api/utility-orders/{body['request_id']}")).status_code == 200
                    hidden = await db.utility_orders.find_one({"id": body["request_id"]})
                    assert hidden["history_hidden"] is True and hidden["history_hidden_by"] == "admin-1"
                    assert body["request_id"] not in [item["id"] for item in (await api.get("/api/utility-orders")).json()["orders"]]
                    assert (await api.get(f"/api/r/{token}")).status_code == 200
                    assert (await api.get(f"/api/utility-orders/{body['request_id']}/receipt-image")).status_code == 200
                    assert await db.utility_bills.count_documents({"company_id": "company-1"}) == len(bills)
                    assert (await api.post("/api/utility-orders", json=body)).status_code == 200
                    assert sms.await_count == 2
                    with pytest.raises(asyncio.TimeoutError):
                        await asyncio.wait_for(ws.recv(), 0.3)
                    await db.sms_receipt_links.update_one(
                        {"_id": hashlib.sha256(token.encode("ascii")).hexdigest()},
                        {"$set": {"expires_at": server.now_utc() - timedelta(seconds=1)}},
                    )
                    assert (await api.get(f"/api/r/{token}")).status_code == 404
                    assert (await api.post("/api/utility-orders", json={**body, "employee_ids": ["e1"]})).status_code == 409
                    assert (await api.post("/api/utility-orders", json={**body, "request_id": str(uuid.uuid4()), "employee_ids": ["other"]})).status_code == 409
                    assert (await api.put(f"/api/utility-orders/bills/{bills[0]}/paid", json={"paid": True})).json()["status"] == "paid"
                    assert await db.kasgeld.count_documents({}) == 0
                    assert await db.kasgeld_entries.count_documents({}) == 0
                    assert (await api.post("/api/utility-orders", json=body)).status_code == 200
                    assert sms.await_count == 2
                    assert (await api.put(f"/api/utility-orders/accounts/{ids[1]}", json={**accounts[1], "address": "Nieuwe straat"})).status_code == 200
                    receipt = (await api.get(f"/api/utility-orders/{body['request_id']}/receipt")).json()
                    assert any("Tweede straat" in line["text"] for line in receipt["lines"])
                    assert not any("Nieuwe straat" in line["text"] for line in receipt["lines"])
                    sms.side_effect = TimeoutError("test provider timeout")
                    monkeypatch.setattr(server, "_online_printers", AsyncMock(return_value=[]))
                    failure_body = {"request_id": str(uuid.uuid4()), "bill_ids": [bills[1]], "employee_ids": ["e1"]}
                    failure = await api.post("/api/utility-orders", json=failure_body)
                    assert failure.status_code == 200
                    assert failure.json()["recipients"][0]["sms"]["status"] == "unconfirmed"
                    assert failure.json()["printing"]["status"] == "unavailable"
                    assert (await api.post("/api/utility-orders", json=failure_body)).status_code == 200
                    assert sms.await_count == 3
                    user["active_company_id"] = "company-2"
                    assert (await api.delete(f"/api/utility-orders/{body['request_id']}")).status_code == 404
                    assert (await api.get(f"/api/utility-orders/{body['request_id']}/receipt")).status_code == 404
                    assert (await api.get(f"/api/utility-orders/{body['request_id']}/receipt-image")).status_code == 404
                    assert (await api.put(f"/api/utility-orders/bills/{bills[0]}/paid", json={"paid": False})).status_code == 404
                    assert (await api.get("/api/utility-orders")).json()["accounts"] == []
                    user["role"] = "huurder"
                    assert (await api.get("/api/utility-orders")).status_code == 403
                    assert (await api.delete(f"/api/utility-orders/{body['request_id']}")).status_code == 403
        finally:
            if web_task:
                webserver.should_exit = True
                await asyncio.wait_for(web_task, 5)
            listener.close()
            await event_bus.shutdown()
            await client.drop_database(name)
            client.close()

    asyncio.run(run())
