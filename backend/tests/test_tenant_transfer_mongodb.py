import asyncio
import base64
import io
import os
import re
import uuid
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient
from pypdf import PdfWriter


@pytest.fixture
def mongo_url():
    url = os.environ.get("TEST_MONGO_URL", "")
    if not url:
        pytest.skip("TEST_MONGO_URL is not configured")
    if not re.fullmatch(r"mongodb://(?:127\.0\.0\.1|localhost):[0-9]{1,5}/?", url):
        pytest.fail("TEST_MONGO_URL must point to an explicitly ported local MongoDB")
    return url


def test_transfer_transactions_and_financial_boundaries(monkeypatch, mongo_url):
    async def scenario():
        os.environ.setdefault("MONGO_URL", mongo_url)
        os.environ.setdefault("DB_NAME", "test_unused_transfer")
        os.environ.setdefault("JWT_SECRET", "test-only-transfer-secret")
        import cash_history
        import server

        client = AsyncIOMotorClient(mongo_url, directConnection=True, serverSelectionTimeoutMS=3000)
        db_name = f"surirent_transfer_test_{uuid.uuid4().hex}"
        db = client[db_name]
        monkeypatch.setattr(server, "client", client)
        monkeypatch.setattr(server, "db", db)
        monkeypatch.setattr(server, "_enforce_count_limit", AsyncMock())
        monkeypatch.setattr(server, "_kiosk_overview_invalidate", AsyncMock())
        monkeypatch.setattr(server, "_notify_auto_invoice_sms", AsyncMock())
        pdf = io.BytesIO()
        writer = PdfWriter()
        writer.add_blank_page(width=100, height=100)
        writer.write(pdf)
        now = datetime.now(timezone.utc)
        billing = f"{now.year:04d}-{now.month:02d}"
        prior_year, prior_month = (now.year - 1, 12) if now.month == 1 else (now.year, now.month - 1)
        prior = f"{prior_year:04d}-{prior_month:02d}"
        user = {"active_company_id": "company-a", "role": "admin", "id": "admin"}

        def body(**updates):
            data = {
                "request_id": str(uuid.uuid4()), "name": "Bestaande huurder", "apartment_id": "apt",
                "contract_start": "2020-01-01", "billing_start": billing,
                "deposit_status": "paid", "deposit_amount": "500",
                "arrears": [{"period": prior, "amount": "250"}],
                "contract_pdf_base64": base64.b64encode(pdf.getvalue()).decode(),
            }
            data.update(updates)
            return server.TransferTenantIn(**data)

        try:
            await db.apartments.insert_one({
                "id": "apt", "company_id": "company-a", "status": "vacant",
                "rent_amount": 1000, "currency": "SRD", "number": "1",
            })
            request = body()
            result = await server.transfer_existing_tenant(request, user)
            assert await server.transfer_existing_tenant(request, user) == result
            assert await db.tenants.count_documents({}) == 1
            assert await db.payments.count_documents({}) == 0
            assert await db.invoices.count_documents({}) == 2
            deposit = await db.deposits.find_one({"tenant_id": result["tenant_id"]})
            assert deposit["status"] == "held" and deposit["cash_excluded"] is True
            assert cash_history._deposit_excluded_on(deposit, now.date()) is True
            assert (await server.cash_balance(user))["SRD"] == 0
            tenant = await db.tenants.find_one({"id": result["tenant_id"]})
            balance = await server._calc_balance(tenant)
            assert balance["balance"] == 1250
            assert balance["next_period"] == {"year": prior_year, "month": prior_month}
            response = await server.imported_contract_pdf(result["contract_id"], user)
            assert b"".join([chunk async for chunk in response.body_iterator]) == pdf.getvalue()
            with pytest.raises(HTTPException) as exc:
                await server.imported_contract_pdf(result["contract_id"], {**user, "active_company_id": "company-b"})
            assert exc.value.status_code == 404
            with pytest.raises(HTTPException) as exc:
                await server.imported_contract_pdf(result["contract_id"], {**user, "role": "boekhouder"})
            assert exc.value.status_code == 403
            with pytest.raises(HTTPException):
                await server.contract_pdf_admin(result["contract_id"])
            assert (await server.kiosk_contract_to_sign(result["tenant_id"], {"company_id": "company-a"}))["contract"] is None
            with pytest.raises(HTTPException) as exc:
                await server.transfer_existing_tenant(request.model_copy(update={"name": "Andere naam"}), user)
            assert exc.value.status_code == 409
            generated = await server._generate_month_invoices_for_company("company-a", prior_month, prior_year)
            assert generated["created"] == 0
            await db.invoices.update_one({"tenant_id": result["tenant_id"], "is_historical": True}, {"$set": {"status": "paid", "paid_amount": 250}})
            balance = await server._calc_balance(tenant)
            assert balance["balance"] == 1000
            assert balance["next_period"] == {"year": now.year, "month": now.month}

            for value in (prior, "2035-13"):
                with pytest.raises(HTTPException):
                    await server.transfer_existing_tenant(body(billing_start=value), user)

            await db.apartments.insert_one({
                "id": "existing-apt", "company_id": "company-a", "tenant_id": "existing",
                "status": "occupied", "rent_amount": 1000, "currency": "SRD",
            })
            await db.tenants.insert_one({
                "id": "existing", "company_id": "company-a", "apartment_id": "existing-apt",
                "deposit_status": "pending", "name": "Huurder",
            })
            await db.payments.insert_one({"company_id": "company-a", "tenant_id": "existing", "credit_remaining": 50})
            with pytest.raises(HTTPException) as exc:
                await server.transfer_existing_tenant(body(tenant_id="existing", apartment_id="existing-apt"), user)
            assert exc.value.status_code == 409
            assert await db.contracts.count_documents({"tenant_id": "existing"}) == 0
            await db.payments.delete_many({"company_id": "company-a", "tenant_id": "existing"})
            existing_result = await server.transfer_existing_tenant(
                body(tenant_id="existing", apartment_id="existing-apt", deposit_status="pending"), user,
            )
            assert existing_result["tenant_id"] == "existing"
            assert await db.invoices.count_documents({"tenant_id": "existing", "is_historical": {"$ne": True}}) == 0
            assert (await db.contracts.find_one({"tenant_id": "existing"}))["active"] is False
            await server._activate_after_deposit("company-a", "existing", {"id": "new-deposit"})
            assert (await db.contracts.find_one({"tenant_id": "existing"}))["active"] is True
            assert await db.invoices.count_documents({"tenant_id": "existing", "is_historical": {"$ne": True}}) == 1

            await db.apartments.insert_one({
                "id": "future", "company_id": "company-a", "status": "vacant",
                "rent_amount": 1000, "currency": "SRD",
            })
            next_year, next_month = (now.year + 1, 1) if now.month == 12 else (now.year, now.month + 1)
            future = await server.transfer_existing_tenant(body(
                apartment_id="future", deposit_status="none", deposit_amount="0", arrears=[],
                billing_start=f"{next_year:04d}-{next_month:02d}",
                contract_missing=True, contract_pdf_base64=None,
            ), user)
            future_tenant = await db.tenants.find_one({"id": future["tenant_id"]})
            assert await db.invoices.count_documents({"tenant_id": future["tenant_id"]}) == 0
            future_balance = await server._calc_balance(future_tenant)
            assert future_balance["balance"] == 0
            assert future_balance["next_period"] == {"year": next_year, "month": next_month}
            contract = await db.contracts.find_one({"id": future["contract_id"]})
            assert contract["document_missing"] is True and contract["signed_at"] is None
            assert await db.imported_contract_documents.find_one({"id": future["contract_id"]}) is None
            assert (await server.kiosk_contract_to_sign(future["tenant_id"], {"company_id": "company-a"}))["contract"] is None
            with pytest.raises(HTTPException) as exc:
                await server.imported_contract_pdf(future["contract_id"], user)
            assert exc.value.status_code == 404
            uploaded = server.ImportedContractDocumentIn(contract_pdf_base64=base64.b64encode(pdf.getvalue()).decode())
            with pytest.raises(HTTPException) as exc:
                await server.upload_imported_contract_pdf(future["contract_id"], uploaded, {**user, "active_company_id": "company-b"})
            assert exc.value.status_code == 404
            with pytest.raises(HTTPException) as exc:
                await server.upload_imported_contract_pdf(future["contract_id"], uploaded, {**user, "staff": True})
            assert exc.value.status_code == 403
            with pytest.raises(HTTPException):
                await server.upload_imported_contract_pdf(
                    future["contract_id"], server.ImportedContractDocumentIn(contract_pdf_base64="invalid"), user,
                )
            from pymongo.errors import DuplicateKeyError
            await db.imported_contract_documents.insert_one({"_id": future["contract_id"], "company_id": "other"})
            with pytest.raises(DuplicateKeyError):
                await server.upload_imported_contract_pdf(future["contract_id"], uploaded, user)
            assert (await db.contracts.find_one({"id": future["contract_id"]}))["document_missing"] is True
            await db.imported_contract_documents.delete_one({"_id": future["contract_id"]})
            assert await server.upload_imported_contract_pdf(future["contract_id"], uploaded, user) == {"ok": True}
            assert await server.upload_imported_contract_pdf(future["contract_id"], uploaded, user) == {"ok": True}
            contract = await db.contracts.find_one({"id": future["contract_id"]})
            assert contract["document_missing"] is False and contract["signed_at"] is None
            response = await server.imported_contract_pdf(future["contract_id"], user)
            assert b"".join([chunk async for chunk in response.body_iterator]) == pdf.getvalue()
            other_pdf = io.BytesIO()
            other_writer = PdfWriter(); other_writer.add_blank_page(width=200, height=200); other_writer.write(other_pdf)
            with pytest.raises(HTTPException) as exc:
                await server.upload_imported_contract_pdf(
                    future["contract_id"],
                    server.ImportedContractDocumentIn(contract_pdf_base64=base64.b64encode(other_pdf.getvalue()).decode()), user,
                )
            assert exc.value.status_code == 409
            with pytest.raises(HTTPException):
                await server.transfer_existing_tenant(body(contract_missing=True), user)
            with pytest.raises(HTTPException):
                await server.transfer_existing_tenant(body(contract_pdf_base64=None), user)
            with pytest.raises(HTTPException) as exc:
                await server.transfer_existing_tenant(body(apartment_id="future"), {**user, "staff": True})
            assert exc.value.status_code == 403

            await db.apartments.insert_one({
                "id": "rollback", "company_id": "company-a", "status": "vacant",
                "rent_amount": 1000, "currency": "SRD",
            })
            def fail(*args, **kwargs):
                raise RuntimeError("injected failure")
            with monkeypatch.context() as patch:
                patch.setattr(server.deposit_audit, "record_creation", fail)
                with pytest.raises(RuntimeError, match="injected failure"):
                    await server.transfer_existing_tenant(body(apartment_id="rollback"), user)
            assert (await db.apartments.find_one({"id": "rollback"})).get("tenant_id") is None
            assert await db.tenants.count_documents({"apartment_id": "rollback"}) == 0
            assert await db.contracts.count_documents({"apartment_id": "rollback"}) == 0
            for index in range(5):
                apt_id = f"transfer-link-race-{index}"
                await db.apartments.insert_one({
                    "id": apt_id, "company_id": "company-a", "status": "vacant",
                    "rent_amount": 1000, "currency": "SRD",
                })

                async def attempt(operation):
                    try:
                        return await operation
                    except HTTPException as error:
                        assert error.status_code == 409
                        return None

                transfer, linked = await asyncio.gather(
                    attempt(server.transfer_existing_tenant(body(apartment_id=apt_id), user)),
                    attempt(server.kiosk_link_tenant(
                        apt_id, server.KioskLinkTenantIn(new_tenant=server.KioskNewTenantIn(name="Nieuwe huurder")),
                        {"company_id": "company-a"},
                    )),
                )
                assert (transfer is None) != (linked is None)
                apartment = await db.apartments.find_one({"id": apt_id})
                tenants = await db.tenants.find({"company_id": "company-a", "apartment_id": apt_id}).to_list(None)
                assert len(tenants) == 1 and apartment["tenant_id"] == tenants[0]["id"]
                assert await db.contracts.count_documents({"tenant_id": tenants[0]["id"]}) == 1
        finally:
            await client.drop_database(db_name)
            client.close()

    asyncio.run(scenario())
