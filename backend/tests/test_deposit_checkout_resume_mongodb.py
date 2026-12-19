import asyncio
import os
import re
import uuid
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

import deposit_checkout


def test_provider_creation_and_recovery_are_exclusive(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        from routes import _deps

        monkeypatch.setattr(_deps, "get_current_user", lambda: None)
        monkeypatch.setattr(_deps, "get_kiosk_session", lambda: None)
        monkeypatch.setattr(_deps, "get_tenant_session", lambda: None)
        monkeypatch.setattr(_deps, "require_role", lambda role: lambda: None)
        from routes import company_mope, company_stripe, company_uni5pay
        monkeypatch.setattr(deposit_checkout, "_check_method_available", AsyncMock())

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_resume_test_{uuid.uuid4().hex}"
        db = client[name]
        args = {
            "company_id": "company", "tenant_id": "tenant", "checkout_id": "checkout",
            "method": "mope", "amount": "125.25", "currency": "SRD", "created_at": "2026-01-01T00:00:00Z",
        }

        async def tenant(tenant_id):
            await db.tenants.insert_one({
                "id": tenant_id, "company_id": "company", "deposit_required": True, "deposit_status": "pending",
                "apartment_id": f"apt-{tenant_id}",
            })
            await db.apartments.insert_one({
                "id": f"apt-{tenant_id}", "company_id": "company", "tenant_id": tenant_id, "status": "occupied",
            })

        def mope_tx(tenant_id, checkout_id):
            return {
                "company_id": "company", "tenant_id": tenant_id, "deposit_checkout_id": checkout_id,
                "payment_request_id": f"provider-{tenant_id}", "payment_url": "https://pay.mope.sr/payment",
                "currency": "SRD", "amount_cents": 12525, "booked_amount_cents": 0, "status": "open",
            }

        try:
            await tenant("tenant")
            assert await deposit_checkout.status(db, company_id="company", tenant_id="tenant") == {"status": "none"}
            await tenant("invalid-checkout")
            await db.tenants.update_one({"id": "invalid-checkout"}, {"$set": {"deposit_checkout": None}})
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.status(db, company_id="company", tenant_id="invalid-checkout")
            assert exc.value.status_code == 409
            started, release = asyncio.Event(), asyncio.Event()

            async def create_mope(company_id, tenant_id, amount, currency, source, *, deposit_checkout_id, order_no):
                assert (company_id, tenant_id, amount, currency, source, deposit_checkout_id) == (
                    "company", "tenant", 125.25, "SRD", "deposit_checkout", "checkout",
                )
                stored = await db.tenants.find_one({"id": tenant_id})
                assert stored["deposit_checkout"]["provider_order_no"] == order_no
                started.set()
                await release.wait()
                await db.kiosk_mope_payments.insert_one(mope_tx(tenant_id, deposit_checkout_id))

            create = AsyncMock(side_effect=create_mope)
            monkeypatch.setattr(company_mope, "_create_request", create)
            first = asyncio.create_task(deposit_checkout.start(db, **args))
            await asyncio.wait_for(started.wait(), timeout=5)
            waiting = await deposit_checkout.start(db, **args)
            assert waiting["status"] == "creating" and waiting["can_start"] is False
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.start(db, **{**args, "checkout_id": "other"})
            assert exc.value.status_code == 409
            release.set()
            completed = await asyncio.wait_for(first, timeout=5)
            assert completed["status"] == "pending" and completed["provider_id"] == "provider-tenant"
            assert completed["payment"]["url"] == "https://pay.mope.sr/payment"
            assert await deposit_checkout.start(db, **args) == completed
            create.assert_awaited_once()
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.status(db, company_id="other", tenant_id="tenant")
            assert exc.value.status_code == 404

            for label, change in (
                ("missing-tenant-apartment", {"tenant_apartment": None}),
                ("missing-apartment", {"delete": True}),
                ("wrong-tenant", {"tenant_id": "other"}),
                ("wrong-company", {"company_id": "other"}),
                ("vacant", {"status": "vacant"}),
            ):
                tenant_id = f"invalid-binding-{label}"
                await tenant(tenant_id)
                if "tenant_apartment" in change:
                    await db.tenants.update_one(
                        {"id": tenant_id}, {"$set": {"apartment_id": change["tenant_apartment"]}},
                    )
                elif change.get("delete"):
                    await db.apartments.delete_one({"id": f"apt-{tenant_id}"})
                else:
                    await db.apartments.update_one({"id": f"apt-{tenant_id}"}, {"$set": change})
                with pytest.raises(HTTPException) as exc:
                    await deposit_checkout.start(db, **{
                        **args, "tenant_id": tenant_id, "checkout_id": f"checkout-{tenant_id}",
                    })
                assert exc.value.status_code == 409
                assert "deposit_checkout" not in await db.tenants.find_one({"id": tenant_id})
            create.assert_awaited_once()

            await tenant("binding-race")
            entered, proceed = asyncio.Event(), asyncio.Event()

            class PausedApartments:
                paused = False

                def __getattr__(self, attr):
                    return getattr(db.apartments, attr)

                async def update_one(self, query, update, *args, **kwargs):
                    if query.get("id") == "apt-binding-race" and not self.paused:
                        self.paused = True
                        entered.set()
                        await proceed.wait()
                    return await db.apartments.update_one(query, update, *args, **kwargs)

            class PausedDatabase:
                apartments = PausedApartments()

                def __getattr__(self, attr):
                    return getattr(db, attr)

            task = asyncio.create_task(deposit_checkout.start(PausedDatabase(), **{
                **args, "tenant_id": "binding-race", "checkout_id": "checkout-binding-race",
            }))
            await asyncio.wait_for(entered.wait(), timeout=5)
            await db.apartments.update_one({"id": "apt-binding-race"}, {"$set": {"tenant_id": "other"}})
            proceed.set()
            with pytest.raises(HTTPException) as exc:
                await asyncio.wait_for(task, timeout=10)
            assert exc.value.status_code == 409
            assert "deposit_checkout" not in await db.tenants.find_one({"id": "binding-race"})
            create.assert_awaited_once()

            await tenant("unknown")
            unknown_args = {**args, "tenant_id": "unknown", "checkout_id": "unknown-checkout"}
            uncertain = AsyncMock(side_effect=HTTPException(502, "Provider reageert niet"))
            monkeypatch.setattr(company_mope, "_create_request", uncertain)
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.start(db, **unknown_args)
            assert exc.value.status_code == 502 and "geen tweede" in exc.value.detail.lower()
            recovered = await deposit_checkout.start(db, **unknown_args)
            assert recovered["status"] == "creating" and recovered["can_start"] is False
            uncertain.assert_awaited_once()
            stored = await db.tenants.find_one({"id": "unknown"})
            assert stored["deposit_checkout"]["provider_order_no"] == uncertain.await_args.kwargs["order_no"]

            await tenant("uni-unknown")
            uni_args = {**args, "tenant_id": "uni-unknown", "checkout_id": "uni-unknown-checkout", "method": "uni5pay_link"}
            uncertain_uni = AsyncMock(side_effect=HTTPException(502, "Provider reageert niet"))
            monkeypatch.setattr(company_uni5pay, "_create_request", uncertain_uni)
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.start(db, **uni_args)
            assert exc.value.status_code == 502
            stored = await db.tenants.find_one({"id": "uni-unknown"})
            assert stored["deposit_checkout"]["provider_order_no"] == uncertain_uni.await_args.kwargs["order_no"]
            recovered = await deposit_checkout.start(db, **uni_args)
            assert recovered["status"] == "creating" and recovered["can_start"] is False
            uncertain_uni.assert_awaited_once()

            await tenant("conflicting-order")
            conflicting_args = {**args, "tenant_id": "conflicting-order", "checkout_id": "conflicting-checkout"}
            await deposit_checkout.reserve(db, **conflicting_args)
            await db.tenants.update_one(
                {"id": "conflicting-order"}, {"$set": {"deposit_checkout.provider_order_no": "earlier-order"}},
            )
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.start(db, **conflicting_args)
            assert exc.value.status_code == 409
            stored = await db.tenants.find_one({"id": "conflicting-order"})
            assert stored["deposit_checkout"]["provider_order_no"] == "earlier-order"
            uncertain.assert_awaited_once()

            await tenant("large")
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.start(db, **{
                    **args, "tenant_id": "large", "checkout_id": "large-checkout", "amount": "90071992547409.93",
                })
            assert exc.value.status_code == 400
            assert "deposit_checkout" not in await db.tenants.find_one({"id": "large"})

            await tenant("interrupted")
            interrupted_args = {**args, "tenant_id": "interrupted", "checkout_id": "interrupted-checkout"}

            async def saved_before_disconnect(company_id, tenant_id, amount, currency, source, *, deposit_checkout_id, order_no):
                await db.kiosk_mope_payments.insert_one(mope_tx(tenant_id, deposit_checkout_id))

            create = AsyncMock(side_effect=saved_before_disconnect)
            monkeypatch.setattr(company_mope, "_create_request", create)
            with monkeypatch.context() as patch:
                patch.setattr(deposit_checkout, "attach_provider", AsyncMock(side_effect=HTTPException(503, "offline")))
                with pytest.raises(HTTPException):
                    await deposit_checkout.start(db, **interrupted_args)
            recovered = await deposit_checkout.status(db, company_id="company", tenant_id="interrupted")
            assert recovered["status"] == "pending" and recovered["provider_id"] == "provider-interrupted"
            assert await deposit_checkout.start(db, **interrupted_args) == recovered
            create.assert_awaited_once()

            for method in ("creditcard", "ideal", "uni5pay_qr", "uni5pay_link"):
                tenant_id, checkout_id = f"tenant-{method}", f"checkout-{method}"
                await tenant(tenant_id)
                input_args = {**args, "tenant_id": tenant_id, "checkout_id": checkout_id, "method": method}
                if method in {"creditcard", "ideal"}:
                    async def create_stripe(body, cid, *, deposit_checkout_id):
                        await db.kiosk_stripe_payments.insert_one({
                            "company_id": cid, "tenant_id": body.tenant_id, "deposit_checkout_id": deposit_checkout_id,
                            "payment_intent_id": "pi", "token": "token", "client_secret": "secret",
                            "deposit_publishable_key": "pk_test", "deposit_redirect_url": None, "mode": "test",
                            "method": body.method, "currency": body.currency, "amount": body.amount,
                            "amount_eur_cents": 1000, "consumed": False,
                        })
                    create = AsyncMock(side_effect=create_stripe)
                    monkeypatch.setattr(company_stripe, "_create_intent", create)
                else:
                    async def create_uni(body, cid, tid, *, deposit_checkout_id, order_no):
                        stored = await db.tenants.find_one({"id": tid})
                        assert stored["deposit_checkout"]["provider_order_no"] == order_no
                        await db.kiosk_uni5pay_payments.insert_one({
                            "company_id": cid, "tenant_id": tid, "deposit_checkout_id": deposit_checkout_id,
                            "id": "local-uni", "payment_link_id": "provider-uni", "payment_link": "https://payment.uni5pay.sr/pay",
                            "currency": "SRD", "amount_cents": 12525, "original_amount": "125.25",
                            "booked_amount_cents": 0, "method": body.method, "provider_method": "link", "mode": "test",
                        })
                    create = AsyncMock(side_effect=create_uni)
                    monkeypatch.setattr(company_uni5pay, "_create_request", create)
                result = await deposit_checkout.start(db, **input_args)
                assert result["status"] == "pending" and result["method"] == method
                assert await deposit_checkout.status(db, company_id="company", tenant_id=tenant_id) == result
                create.assert_awaited_once()

            await tenant("ambiguous")
            await deposit_checkout.reserve(db, **{**args, "tenant_id": "ambiguous", "checkout_id": "ambiguous-checkout"})
            await db.tenants.update_one(
                {"id": "ambiguous"}, {"$set": {"deposit_checkout.creation_started": True}},
            )
            await db.kiosk_mope_payments.insert_many([
                mope_tx("ambiguous", "ambiguous-checkout"), mope_tx("ambiguous", "ambiguous-checkout"),
            ])
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.status(db, company_id="company", tenant_id="ambiguous")
            assert exc.value.status_code == 409
            assert (await db.tenants.find_one({"id": "ambiguous"}))["deposit_checkout"]["status"] == "creating"

            for label, change in (
                ("amount", {"amount_cents": 12524}),
                ("url", {"payment_url": "https://mope.sr.evil.test/payment"}),
                ("consumed", {"booked_amount_cents": 12525}),
            ):
                tenant_id, checkout_id = f"invalid-{label}", f"invalid-checkout-{label}"
                await tenant(tenant_id)
                await deposit_checkout.reserve(db, **{**args, "tenant_id": tenant_id, "checkout_id": checkout_id})
                await db.tenants.update_one(
                    {"id": tenant_id}, {"$set": {"deposit_checkout.creation_started": True}},
                )
                await db.kiosk_mope_payments.insert_one({**mope_tx(tenant_id, checkout_id), **change})
                with pytest.raises(HTTPException) as exc:
                    await deposit_checkout.status(db, company_id="company", tenant_id=tenant_id)
                assert exc.value.status_code == 409
                assert (await db.tenants.find_one({"id": tenant_id}))["deposit_checkout"]["status"] == "creating"

            await db.tenants.insert_one({
                "id": "moved", "company_id": "company", "apartment_id": "original",
                "deposit_required": True, "deposit_status": "pending",
            })
            moved_args = {**args, "tenant_id": "moved", "checkout_id": "moved-checkout"}
            await deposit_checkout.reserve(db, **moved_args)
            tx = mope_tx("moved", "moved-checkout")
            await db.kiosk_mope_payments.insert_one(tx.copy())
            await deposit_checkout.attach_provider(
                db, company_id="company", tenant_id="moved", checkout_id="moved-checkout", provider_id="provider-moved",
            )
            await db.tenants.update_one({"id": "moved"}, {"$set": {"apartment_id": "different"}})
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.status(db, company_id="company", tenant_id="moved")
            assert exc.value.status_code == 409
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout._book_verified(
                    db, client, company_id="company", tenant_id="moved", checkout_id="moved-checkout",
                    verified={**tx, "status": "paid"}, created_at=args["created_at"], year=2026,
                )
            assert exc.value.status_code == 409
            assert await db.deposits.count_documents({"tenant_id": "moved"}) == 0
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())


def test_online_deposit_checks_enabled_methods_without_blocking_recovery(monkeypatch):
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")

    async def scenario():
        from routes import _deps

        monkeypatch.setattr(_deps, "get_current_user", lambda: None)
        monkeypatch.setattr(_deps, "get_kiosk_session", lambda: None)
        monkeypatch.setattr(_deps, "get_tenant_session", lambda: None)
        monkeypatch.setattr(_deps, "require_role", lambda role: lambda: None)
        from routes import company_mope, company_stripe, company_uni5pay

        client = AsyncIOMotorClient(url, directConnection=True, serverSelectionTimeoutMS=3000)
        name = f"surirent_deposit_methods_{uuid.uuid4().hex}"
        db = client[name]
        stripe_config = AsyncMock(return_value={"enabled": True, "methods": ["card"]})
        mope_config = AsyncMock(return_value={"enabled": False})
        uni_config = AsyncMock(return_value={
            "enabled": True, "methods": ["link", "qr"], "hosted_qr_supported": False,
        })
        monkeypatch.setattr(company_stripe, "kiosk_stripe_config", stripe_config)
        monkeypatch.setattr(company_mope, "kiosk_mope_config", mope_config)
        monkeypatch.setattr(company_uni5pay, "kiosk_config", uni_config)
        send = AsyncMock(side_effect=HTTPException(502, "provider response uncertain"))
        monkeypatch.setattr(company_mope, "_create_request", send)
        try:
            for method in ("creditcard", "uni5pay_link"):
                await deposit_checkout._check_method_available("company", method)
            for method in ("ideal", "mope", "uni5pay_qr", "unknown"):
                with pytest.raises(HTTPException) as exc:
                    await deposit_checkout._check_method_available("company", method)
                assert exc.value.status_code == 400
            uni_config.return_value["hosted_qr_supported"] = True
            await deposit_checkout._check_method_available("company", "uni5pay_qr")
            stripe_config.assert_awaited_with({"company_id": "company"})
            uni_config.assert_awaited_with({"company_id": "company"})

            await db.tenants.insert_one({
                "id": "tenant", "company_id": "company", "apartment_id": "apartment",
                "deposit_required": True, "deposit_status": "pending",
            })
            await db.apartments.insert_one({
                "id": "apartment", "company_id": "company", "tenant_id": "tenant", "status": "occupied",
            })
            args = {
                "company_id": "company", "tenant_id": "tenant", "checkout_id": "checkout",
                "method": "mope", "amount": "125.25", "currency": "SRD", "created_at": "2026-01-01T00:00:00Z",
            }
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.start(db, **args)
            assert exc.value.status_code == 400
            assert "deposit_checkout" not in await db.tenants.find_one({"id": "tenant"})
            send.assert_not_awaited()

            mope_config.return_value = {"enabled": True}
            with pytest.raises(HTTPException) as exc:
                await deposit_checkout.start(db, **args)
            assert exc.value.status_code == 502
            send.assert_awaited_once()
            mope_config.return_value = {"enabled": False}
            recovered = await deposit_checkout.start(db, **args)
            assert recovered["status"] == "creating" and recovered["can_start"] is False
            send.assert_awaited_once()
        finally:
            await client.drop_database(name)
            client.close()

    asyncio.run(scenario())
