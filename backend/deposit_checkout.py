"""Durable reservation of an online deposit payment."""

import asyncio
import uuid
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

import stripe
from fastapi import HTTPException
from pymongo import ReturnDocument
from pymongo.errors import PyMongoError

import deposit_audit
from mongo_transactions import transactions_available


ONLINE_METHODS = frozenset({"creditcard", "ideal", "mope", "uni5pay_qr", "uni5pay_link"})


def _amount_cents(amount):
    try:
        value = Decimal(str(amount))
        cents = value * 100
        if not value.is_finite() or value <= 0 or cents != cents.to_integral_value():
            raise InvalidOperation
        return int(cents)
    except (InvalidOperation, ValueError, TypeError):
        raise HTTPException(400, "Vul een geldig borgbedrag met maximaal twee decimalen in.") from None


async def reserve(db, *, company_id, tenant_id, checkout_id, method, amount, currency, created_at, session=None):
    if not checkout_id or method not in ONLINE_METHODS or currency not in {"SRD", "USD", "EUR"}:
        raise HTTPException(400, "Ongeldige aanvraag voor online borgbetaling.")
    if method.startswith("uni5pay_") and currency != "SRD":
        raise HTTPException(400, "Uni5Pay ondersteunt alleen borg in SRD.")
    cents = _amount_cents(amount)
    if not await transactions_available(db):
        raise HTTPException(503, "Online borgbetaling is niet beschikbaar voor deze database. Neem contact op met de beheerder.")
    current_tenant = await db.tenants.find_one(
        {"id": tenant_id, "company_id": company_id}, {"_id": 0, "apartment_id": 1}, session=session,
    )
    if current_tenant is None:
        raise HTTPException(404, "Huurder niet gevonden.")
    checkout = {
        "id": checkout_id, "method": method, "amount_cents": cents,
        "currency": currency, "status": "creating", "created_at": created_at,
        "apartment_id": current_tenant.get("apartment_id"),
    }
    query = {
        "id": tenant_id, "company_id": company_id, "deposit_status": "pending", "deposit_required": True,
        "deposit_checkout": {"$exists": False}, "apartment_id": checkout["apartment_id"],
        "status": {"$nin": ["archived", "archiving", "deleting"]},
    }
    tenant = await db.tenants.find_one_and_update(
        query, {"$set": {"deposit_checkout": checkout}}, return_document=ReturnDocument.AFTER, session=session,
    )
    if tenant:
        return checkout
    tenant = await db.tenants.find_one({"id": tenant_id, "company_id": company_id}, {"_id": 0}, session=session)
    current = (tenant or {}).get("deposit_checkout") or {}
    if (current.get("id") == checkout_id and current.get("method") == method
            and current.get("amount_cents") == cents and current.get("currency") == currency
            and tenant.get("status") not in {"archived", "archiving", "deleting"}
            and tenant.get("apartment_id") == current.get("apartment_id")):
        return current
    if not tenant:
        raise HTTPException(404, "Huurder niet gevonden.")
    raise HTTPException(409, "Er loopt al een borgbetaling of de borg is al geregistreerd. Controleer de status.")


async def attach_provider(db, *, company_id, tenant_id, checkout_id, provider_id):
    if not provider_id:
        raise HTTPException(400, "De betaalprovider gaf geen betaalreferentie terug.")
    tenant = await db.tenants.find_one_and_update(
        {"id": tenant_id, "company_id": company_id, "deposit_checkout.id": checkout_id,
         "deposit_checkout.status": "creating"},
        {"$set": {"deposit_checkout.status": "pending", "deposit_checkout.provider_id": provider_id}},
        return_document=ReturnDocument.AFTER,
    )
    if tenant:
        return tenant["deposit_checkout"]
    tenant = await db.tenants.find_one({"id": tenant_id, "company_id": company_id}, {"_id": 0})
    current = (tenant or {}).get("deposit_checkout") or {}
    if current.get("id") == checkout_id and current.get("provider_id") == provider_id:
        return current
    raise HTTPException(409, "De borgbetaling is gewijzigd en vereist controle. Betaal niet opnieuw.")


async def _saved_provider(db, *, company_id, tenant_id, checkout):
    method = checkout["method"]
    if method in {"creditcard", "ideal"}:
        collection = db.kiosk_stripe_payments
    elif method == "mope":
        collection = db.kiosk_mope_payments
    elif method in {"uni5pay_qr", "uni5pay_link"}:
        collection = db.kiosk_uni5pay_payments
    else:
        raise HTTPException(409, "De betaalmethode vereist controle. Betaal niet opnieuw.")
    records = await collection.find({
        "company_id": company_id, "tenant_id": tenant_id, "deposit_checkout_id": checkout["id"],
    }, {"_id": 0}).limit(2).to_list(2)
    if len(records) > 1:
        raise HTTPException(409, "Er zijn meerdere betaalverzoeken gevonden. Betaal niet opnieuw en neem contact op met support.")
    if not records:
        return None
    tx = records[0]
    if tx.get("currency") != checkout["currency"]:
        raise HTTPException(409, "De betaalgegevens komen niet overeen. Betaal niet opnieuw.")
    if method in {"creditcard", "ideal"}:
        expected = "card" if method == "creditcard" else "ideal"
        if (tx.get("method") != expected or _amount_cents(tx.get("amount")) != checkout["amount_cents"]
                or not tx.get("payment_intent_id") or not tx.get("client_secret") or not tx.get("token")
                or not tx.get("deposit_publishable_key") or tx.get("mode") not in {"test", "live"}
                or not isinstance(tx.get("amount_eur_cents"), int) or tx["amount_eur_cents"] <= 0
                or tx.get("consumed") is not False or tx.get("booked_amount", 0) != 0):
            raise HTTPException(409, "De Stripe-betaalgegevens vereisen controle. Betaal niet opnieuw.")
        return tx["payment_intent_id"], {
            "token": tx["token"], "client_secret": tx["client_secret"],
            "publishable_key": tx["deposit_publishable_key"], "amount_eur_cents": tx["amount_eur_cents"],
            "mode": tx["mode"], "redirect_url": tx.get("deposit_redirect_url"),
        }
    if tx.get("amount_cents") != checkout["amount_cents"] or tx.get("booked_amount_cents") != 0:
        raise HTTPException(409, "De betaalgegevens vereisen controle. Betaal niet opnieuw.")
    try:
        link = tx.get("payment_url") if method == "mope" else tx.get("payment_link")
        parsed = urlsplit(link or "")
        host = parsed.hostname or ""
    except ValueError:
        raise HTTPException(409, "De betaallink vereist controle. Betaal niet opnieuw.") from None
    if (parsed.scheme != "https" or parsed.username or parsed.password
            or (method == "mope" and not (host == "mope.sr" or host.endswith(".mope.sr")))
            or (method != "mope" and host != "payment.uni5pay.sr")):
        raise HTTPException(409, "De betaallink vereist controle. Betaal niet opnieuw.")
    if method == "mope":
        if not tx.get("payment_request_id"):
            raise HTTPException(409, "De Mopé-betaalgegevens vereisen controle. Betaal niet opnieuw.")
        return tx["payment_request_id"], {"url": link}
    if (tx.get("method") != method.removeprefix("uni5pay_") or tx.get("provider_method") != "link"
            or tx.get("currency") != "SRD" or not tx.get("id") or not tx.get("payment_link_id")
            or tx.get("mode") not in {"test", "live"}
            or _amount_cents(tx.get("original_amount")) != checkout["amount_cents"]):
        raise HTTPException(409, "De Uni5Pay-betaalgegevens vereisen controle. Betaal niet opnieuw.")
    return tx["id"], {
        "url": link, "mode": tx["mode"], "qr_image": tx.get("qr_image"),
        "deep_link": tx.get("deep_link"), "qr_error": tx.get("qr_error"),
    }


async def _single_provider_attempt(collection, query, *, session=None):
    rows = await collection.find(query, session=session).limit(2).to_list(2)
    if len(rows) != 1:
        raise HTTPException(409, "De betaalgegevens zijn niet eenduidig. Betaal niet opnieuw en controleer het dossier.")
    return rows[0]


async def status(db, *, company_id, tenant_id):
    tenant = await db.tenants.find_one({"id": tenant_id, "company_id": company_id}, {"_id": 0})
    if not tenant:
        raise HTTPException(404, "Huurder niet gevonden.")
    if "deposit_checkout" not in tenant:
        return {"status": "none"}
    checkout = tenant["deposit_checkout"]
    if not isinstance(checkout, dict) or any(
        key not in checkout for key in ("id", "status", "method", "amount_cents", "currency")
    ):
        raise HTTPException(409, "De borgbetaling vereist controle. Betaal niet opnieuw.")
    summary = {key: checkout[key] for key in ("id", "status", "method", "amount_cents", "currency")}
    if checkout["status"] == "paid":
        deposit = await db.deposits.find_one({
            "id": checkout.get("deposit_id"), "company_id": company_id, "tenant_id": tenant_id,
            "deposit_checkout_id": checkout["id"],
        }, {"_id": 0, "id": 1})
        if not deposit:
            raise HTTPException(409, "De borgregistratie vereist controle.")
        followup = checkout.get("followup") or {}
        invoice_followup = followup.get("invoice") or {}
        return {
            **summary, "deposit_id": deposit["id"],
            "invoice_followup": invoice_followup.get("state", "review"),
            "invoice_notification_followup": invoice_followup.get(
                "sms_state", "pending" if invoice_followup.get("state") == "pending" else "review",
            ),
            "notification_followup": (followup.get("notification") or {}).get("state", "review"),
        }
    if (tenant.get("status") in {"archived", "archiving", "deleting"}
            or tenant.get("deposit_required") is not True or tenant.get("deposit_status") != "pending"
            or tenant.get("apartment_id") != checkout.get("apartment_id")):
        raise HTTPException(409, "De huurder is gewijzigd tijdens de borgbetaling. Betaal niet opnieuw en neem contact op met support.")
    if checkout["status"] == "creating" and not checkout.get("creation_started"):
        return {**summary, "can_start": True}
    if checkout["status"] not in {"creating", "pending"}:
        raise HTTPException(409, "De borgbetaling vereist controle. Betaal niet opnieuw.")
    saved = await _saved_provider(db, company_id=company_id, tenant_id=tenant_id, checkout=checkout)
    if not saved:
        if checkout["status"] == "pending":
            raise HTTPException(409, "De betaalgegevens ontbreken. Betaal niet opnieuw en neem contact op met support.")
        return {**summary, "can_start": False,
                "message": "De betaalpoging is nog niet bevestigd. Start geen nieuwe betaling."}
    provider_id, payment = saved
    if checkout["status"] == "creating":
        checkout = await attach_provider(
            db, company_id=company_id, tenant_id=tenant_id, checkout_id=checkout["id"], provider_id=provider_id,
        )
    if checkout.get("provider_id") != provider_id:
        raise HTTPException(409, "De betaalreferentie vereist controle. Betaal niet opnieuw.")
    return {**summary, "status": checkout["status"], "provider_id": provider_id, "payment": payment}


async def _check_method_available(company_id, method):
    from routes import company_mope, company_stripe, company_uni5pay

    session = {"company_id": company_id}
    if method in {"creditcard", "ideal"}:
        config = await company_stripe.kiosk_stripe_config(session)
        enabled = config.get("enabled") and ("card" if method == "creditcard" else "ideal") in config.get("methods", [])
    elif method == "mope":
        config = await company_mope.kiosk_mope_config(session)
        enabled = config.get("enabled")
    elif method in {"uni5pay_qr", "uni5pay_link"}:
        config = await company_uni5pay.kiosk_config(session)
        enabled = (config.get("enabled") and method.removeprefix("uni5pay_") in config.get("methods", [])
                   and (method != "uni5pay_qr" or config.get("hosted_qr_supported")))
    else:
        raise HTTPException(400, "Ongeldige aanvraag voor online borgbetaling.")
    if not enabled:
        raise HTTPException(400, "Deze online betaalmethode is niet ingeschakeld voor de kiosk.")


async def start(db, *, company_id, tenant_id, checkout_id, method, amount, currency, created_at):
    from routes import company_mope, company_stripe, company_uni5pay

    cents = _amount_cents(amount)
    try:
        provider_amount = float(Decimal(cents) / 100)
    except (OverflowError, InvalidOperation):
        raise HTTPException(400, "Het borgbedrag kan niet veilig worden verwerkt.") from None
    if _amount_cents(provider_amount) != cents:
        raise HTTPException(400, "Het borgbedrag kan niet veilig worden verwerkt.")
    if not checkout_id or method not in ONLINE_METHODS or currency not in {"SRD", "USD", "EUR"}:
        raise HTTPException(400, "Ongeldige aanvraag voor online borgbetaling.")
    if method.startswith("uni5pay_") and currency != "SRD":
        raise HTTPException(400, "Uni5Pay ondersteunt alleen borg in SRD.")
    tenant = await db.tenants.find_one(
        {"id": tenant_id, "company_id": company_id}, {"_id": 0, "deposit_checkout": 1},
    )
    if tenant is None:
        raise HTTPException(404, "Huurder niet gevonden.")
    existing = tenant.get("deposit_checkout")
    if existing is None or (
        isinstance(existing, dict) and existing.get("id") == checkout_id
        and existing.get("status") == "creating" and not existing.get("creation_started")
    ):
        await _check_method_available(company_id, method)

    provider_order_no = None
    if method == "mope":
        provider_order_no = str(uuid.uuid4())
    elif method in {"uni5pay_qr", "uni5pay_link"}:
        provider_order_no = company_uni5pay.provider._merchant_order_no()

    async def claim(session):
        checkout = await reserve(
            db, company_id=company_id, tenant_id=tenant_id, checkout_id=checkout_id,
            method=method, amount=amount, currency=currency, created_at=created_at, session=session,
        )
        if checkout.get("status") != "creating" or checkout.get("creation_started"):
            return False
        apartment_id = checkout.get("apartment_id")
        if not isinstance(apartment_id, str) or not apartment_id:
            raise HTTPException(409, "Koppel eerst een appartement aan deze huurder voordat u online borg betaalt.")
        apartment = await db.apartments.update_one(
            {"id": apartment_id, "company_id": company_id, "tenant_id": tenant_id, "status": "occupied"},
            {"$inc": {"deposit_checkout_write_version": 1}}, session=session,
        )
        if not apartment.matched_count:
            raise HTTPException(409, "De appartementkoppeling klopt niet. Controleer het dossier voordat u online borg betaalt.")
        claimed = await db.tenants.find_one_and_update(
            {"id": tenant_id, "company_id": company_id, "deposit_required": True, "deposit_status": "pending",
             "status": {"$nin": ["archived", "archiving", "deleting"]}, "apartment_id": apartment_id,
             "deposit_checkout.id": checkout_id,
             "deposit_checkout.status": "creating", "deposit_checkout.creation_started": {"$exists": False},
             "deposit_checkout.provider_order_no": {"$exists": False}},
            {"$set": {"deposit_checkout.creation_started": True,
                      **({"deposit_checkout.provider_order_no": provider_order_no} if provider_order_no else {})}},
            return_document=ReturnDocument.AFTER,
            session=session,
        )
        if not claimed:
            raise HTTPException(409, "De borgbetaling of appartementkoppeling is gewijzigd. Controleer het dossier.")
        return True

    async with await db.client.start_session() as session:
        claimed = await session.with_transaction(claim)
    if not claimed:
        return await status(db, company_id=company_id, tenant_id=tenant_id)
    try:
        if method == "mope":
            await company_mope._create_request(
                company_id, tenant_id, provider_amount, currency, "deposit_checkout",
                deposit_checkout_id=checkout_id, order_no=provider_order_no,
            )
        elif method in {"uni5pay_qr", "uni5pay_link"}:
            await company_uni5pay._create_request(
                company_uni5pay.PaymentRequestIn(
                    tenant_id=tenant_id, amount=provider_amount, currency=currency, method=method.removeprefix("uni5pay_"),
                ), company_id, tenant_id, deposit_checkout_id=checkout_id, order_no=provider_order_no,
            )
        else:
            await company_stripe._create_intent(
                company_stripe.KioskIntentIn(
                    tenant_id=tenant_id, amount=provider_amount, currency=currency,
                    method="card" if method == "creditcard" else "ideal",
                ), company_id, deposit_checkout_id=checkout_id,
            )
    except (HTTPException, PyMongoError) as error:
        raise HTTPException(
            502, "Het starten van de borgbetaling is niet bevestigd. Start geen tweede betaling en controleer de status.",
        ) from error
    return await status(db, company_id=company_id, tenant_id=tenant_id)


async def _verify_provider(db, *, company_id, tenant_id, checkout):
    from routes import company_mope, company_stripe, company_uni5pay

    method = checkout.get("method")
    provider_id = checkout.get("provider_id")
    common = {"company_id": company_id, "tenant_id": tenant_id, "deposit_checkout_id": checkout["id"]}
    if checkout.get("status") != "pending" or not provider_id:
        raise HTTPException(409, "De borgbetaling is nog niet bevestigd. Betaal niet opnieuw.")
    if method in {"creditcard", "ideal"}:
        provider_method = "card" if method == "creditcard" else "ideal"
        tx = await _single_provider_attempt(db.kiosk_stripe_payments, common)
        tx.pop("_id", None)
        if (tx.get("payment_intent_id") != provider_id or tx.get("method") != provider_method
                or tx.get("currency") != checkout["currency"]
                or _amount_cents(tx.get("amount")) != checkout["amount_cents"]
                or tx.get("mode") not in {"test", "live"}
                or not isinstance(tx.get("amount_eur_cents"), int)
                or tx["amount_eur_cents"] <= 0):
            raise HTTPException(409, "De Stripe-betaling komt niet overeen met de borgbetaling.")
        company = await company_stripe._cfg_doc(company_id)
        key = ((company.get("stripe_config") or {}).get(tx["mode"]) or {}).get("secret_key")
        if not key:
            raise HTTPException(502, "De Stripe-sleutel voor deze betaling ontbreekt. Betaal niet opnieuw.")
        try:
            pi = await asyncio.to_thread(stripe.PaymentIntent.retrieve, provider_id, api_key=key)
        except stripe.error.StripeError:
            raise HTTPException(502, "Stripe kon de betaalstatus niet bevestigen. Betaal niet opnieuw.") from None
        metadata = getattr(pi, "metadata", None) or {}
        status = getattr(pi, "status", None)
        if (getattr(pi, "id", None) != provider_id or getattr(pi, "amount", None) != tx["amount_eur_cents"]
                or getattr(pi, "currency", None) != "eur"
                or getattr(pi, "livemode", None) != (tx["mode"] == "live")
                or metadata.get("company_id") != company_id or metadata.get("tenant_id") != tenant_id
                or metadata.get("source") != "surirent_deposit"
                or metadata.get("deposit_checkout_id") != checkout["id"]
                or getattr(pi, "payment_method_types", None) != [provider_method]
                or (status == "succeeded" and getattr(pi, "amount_received", None) != tx["amount_eur_cents"])):
            raise HTTPException(502, "Stripe bevestigde de verwachte borgbetaling niet. Betaal niet opnieuw.")
        tx["status"] = "paid" if status == "succeeded" else "pending"
        return tx
    if method == "mope":
        tx = await _single_provider_attempt(db.kiosk_mope_payments, common)
        tx.pop("_id", None)
        if (tx.get("payment_request_id") != provider_id or tx.get("amount_cents") != checkout["amount_cents"]
                or tx.get("currency") != checkout["currency"]):
            raise HTTPException(409, "De Mopé-betaling komt niet overeen met de borgbetaling.")
        # Always ask the provider; a cached terminal state is not new payment evidence.
        return await company_mope._refresh({**tx, "status": "open"})
    if method in {"uni5pay_qr", "uni5pay_link"}:
        tx = await _single_provider_attempt(db.kiosk_uni5pay_payments, common)
        tx.pop("_id", None)
        if (tx.get("id") != provider_id or tx.get("amount_cents") != checkout["amount_cents"]
                or tx.get("currency") != checkout["currency"] or tx.get("currency") != "SRD"
                or tx.get("method") != method.removeprefix("uni5pay_")
                or tx.get("provider_method") != "link"
                or _amount_cents(tx.get("original_amount")) != checkout["amount_cents"]
                or tx.get("mode") not in {"test", "live"} or not tx.get("payment_link_id")):
            raise HTTPException(409, "De Uni5Pay-betaling komt niet overeen met de borgbetaling.")
        config = await company_uni5pay._config(company_id)
        key = config.get(f'{tx["mode"]}_api_key')
        if not key:
            raise HTTPException(502, "De Uni5Pay-sleutel voor deze betaling ontbreekt. Betaal niet opnieuw.")
        tx["status"] = await company_uni5pay.provider._verified_provider_status(
            {**tx, "method": "link", "status": "pending"}, key,
        )
        return tx
    raise HTTPException(409, "Ongeldige betaalmethode voor deze borg.")


async def cancel_unpaid(db, *, company_id, tenant_id, checkout_id):
    """Laat de kiosk een andere betaalmethode kiezen, maar alleen als de provider niets heeft ontvangen."""
    tenant = await db.tenants.find_one({"id": tenant_id, "company_id": company_id}, {"_id": 0})
    if not tenant:
        raise HTTPException(404, "Huurder niet gevonden.")
    checkout = tenant.get("deposit_checkout")
    if not checkout:
        return {"status": "none"}
    if checkout.get("id") != checkout_id:
        raise HTTPException(409, "De borgbetaling is gewijzigd. Controleer eerst de status.")
    state = checkout.get("status")
    if state == "paid":
        raise HTTPException(409, "De borg is al betaald. Rond de verwerking af.")
    if state == "pending":
        verified = await _verify_provider(db, company_id=company_id, tenant_id=tenant_id, checkout=checkout)
        if verified.get("status") == "paid":
            raise HTTPException(409, "Er is al betaald. Rond de verwerking af in plaats van opnieuw te betalen.")
    elif not (state == "creating" and not checkout.get("creation_started")):
        raise HTTPException(409, "De betaalpoging is nog niet bevestigd. Controleer eerst de status.")
    result = await db.tenants.update_one(
        {"id": tenant_id, "company_id": company_id, "deposit_status": "pending",
         "deposit_checkout.id": checkout_id, "deposit_checkout.status": state},
        {"$unset": {"deposit_checkout": ""}},
    )
    if not result.modified_count:
        raise HTTPException(409, "De borgbetaling is gewijzigd. Controleer eerst de status.")
    return {"status": "none"}


async def book(db, client, *, company_id, tenant_id, checkout_id, created_at, year,
               actor_id=None, actor_name="Kioskmedewerker"):
    tenant = await db.tenants.find_one({"id": tenant_id, "company_id": company_id}, {"_id": 0})
    if not tenant:
        raise HTTPException(404, "Huurder niet gevonden.")
    checkout = tenant.get("deposit_checkout") or {}
    if checkout.get("id") != checkout_id:
        raise HTTPException(409, "De borgbetaling is gewijzigd en vereist controle.")
    verified = {} if checkout.get("status") == "paid" else await _verify_provider(
        db, company_id=company_id, tenant_id=tenant_id, checkout=checkout,
    )
    if checkout.get("status") != "paid" and verified.get("status") != "paid":
        raise HTTPException(409, "De borgbetaling is nog niet bevestigd. Controleer de status en betaal niet opnieuw.")
    return await _book_verified(
        db, client, company_id=company_id, tenant_id=tenant_id, checkout_id=checkout_id,
        verified=verified, created_at=created_at, year=year, actor_id=actor_id, actor_name=actor_name,
    )


async def _book_verified(db, client, *, company_id, tenant_id, checkout_id, verified, created_at, year,
                         actor_id=None, actor_name="Kioskmedewerker"):
    """Consume the verified provider payment and book the deposit in one transaction."""
    try:
        booked_at = datetime.fromisoformat(created_at.replace("Z", "+00:00"))
        if booked_at.tzinfo is None:
            raise ValueError
        booked_at = booked_at.astimezone(timezone.utc)
        if booked_at.year != year:
            raise ValueError
    except (AttributeError, TypeError, ValueError):
        raise HTTPException(400, "De boekingsdatum van de borg is ongeldig.") from None

    async def write(session):
        tenant = await db.tenants.find_one({"id": tenant_id, "company_id": company_id}, session=session)
        if not tenant:
            raise HTTPException(404, "Huurder niet gevonden.")
        checkout = tenant.get("deposit_checkout") or {}
        if checkout.get("id") != checkout_id:
            raise HTTPException(409, "De borgbetaling is gewijzigd en vereist controle.")
        if checkout.get("status") == "paid":
            deposit = await db.deposits.find_one({
                "id": checkout.get("deposit_id"), "company_id": company_id, "tenant_id": tenant_id,
                "deposit_checkout_id": checkout_id,
            }, {"_id": 0}, session=session)
            if not deposit:
                raise HTTPException(409, "De borgbetaling vereist controle.")
            return deposit
        method = checkout.get("method")
        amount = checkout.get("amount_cents")
        provider_id = checkout.get("provider_id")
        if (checkout.get("status") != "pending" or tenant.get("deposit_status") != "pending"
                or tenant.get("deposit_required") is not True
                or tenant.get("status") in {"archived", "archiving", "deleting"}
                or tenant.get("apartment_id") != checkout.get("apartment_id")
                or not provider_id or verified.get("status") != "paid"
                or verified.get("deposit_checkout_id") != checkout_id
                or verified.get("company_id") != company_id or verified.get("tenant_id") != tenant_id
                or verified.get("currency") != checkout.get("currency")):
            raise HTTPException(409, "De betaalbevestiging komt niet overeen met de borgbetaling.")
        if method in {"creditcard", "ideal"}:
            collection = db.kiosk_stripe_payments
            provider_key = "payment_intent_id"
            provider_method = "card" if method == "creditcard" else "ideal"
            if (verified.get(provider_key) != provider_id or verified.get("method") != provider_method
                    or _amount_cents(verified.get("amount")) != amount):
                raise HTTPException(409, "De betaalbevestiging komt niet overeen met de borgbetaling.")
            query = {"consumed": False, "method": provider_method, "amount": amount / 100,
                     "amount_eur_cents": verified.get("amount_eur_cents"), "mode": verified.get("mode"),
                     "$or": [{"booked_amount": {"$exists": False}}, {"booked_amount": 0}]}
            update = {"$set": {"consumed": True, "booked_amount": amount / 100, "status": "paid"}}
        elif method in {"mope", "uni5pay_qr", "uni5pay_link"}:
            collection = db.kiosk_mope_payments if method == "mope" else db.kiosk_uni5pay_payments
            provider_key = "payment_request_id" if method == "mope" else "id"
            expected_method = method.removeprefix("uni5pay_")
            if (verified.get(provider_key) != provider_id or verified.get("amount_cents") != amount
                    or (method != "mope" and verified.get("method") != expected_method)):
                raise HTTPException(409, "De betaalbevestiging komt niet overeen met de borgbetaling.")
            query = {"booked_amount_cents": 0, "amount_cents": amount}
            if method != "mope":
                query["method"] = expected_method
                query["payment_link_id"] = verified.get("payment_link_id")
                query["mode"] = verified.get("mode")
                query["original_amount"] = verified.get("original_amount")
            update = {"$set": {"booked_amount_cents": amount, "status": "paid"}}
        else:
            raise HTTPException(409, "Ongeldige betaalmethode voor deze borg.")
        stored = await _single_provider_attempt(
            collection, {"company_id": company_id, "tenant_id": tenant_id, "deposit_checkout_id": checkout_id},
            session=session,
        )
        if stored.get(provider_key) != provider_id:
            raise HTTPException(409, "De betaalreferentie vereist controle. Betaal niet opnieuw.")
        claimed = await collection.update_one({
            **query, "_id": stored["_id"], provider_key: provider_id, "company_id": company_id, "tenant_id": tenant_id,
            "deposit_checkout_id": checkout_id, "currency": checkout["currency"],
        }, update, session=session)
        if not claimed.modified_count:
            raise HTTPException(409, "De betaling is al verwerkt of vereist controle.")
        counter = await db.counters.find_one_and_update(
            {"_id": f"deposit_{year}"}, {"$inc": {"seq": 1}}, upsert=True,
            return_document=ReturnDocument.AFTER, session=session,
        )
        deposit = {
            "id": checkout_id, "company_id": company_id, "tenant_id": tenant_id,
            "apartment_id": tenant.get("apartment_id"), "amount": amount / 100,
            "currency": checkout["currency"], "method": method,
            "receipt_no": f"BB{year}-{counter['seq']:04d}", "status": "held",
            "deduction": 0, "deduction_damage": 0, "deduction_arrears": 0,
            "refund_amount": 0, "refund_note": "", "note": "",
            "created_by_name": actor_name, "created_at": created_at, "refunded_at": None,
            "deposit_checkout_id": checkout_id, "provider_payment_id": provider_id,
        }
        deposit_audit.record_creation(deposit, actor_id, actor_name)
        await db.deposits.insert_one(deposit, session=session)
        updated = await db.tenants.update_one(
            {"id": tenant_id, "company_id": company_id, "deposit_status": "pending",
             "status": {"$nin": ["archived", "archiving", "deleting"]},
             "deposit_checkout.id": checkout_id, "deposit_checkout.status": "pending"},
            {"$set": {"deposit_status": "paid", "deposit_id": checkout_id,
                      "deposit_checkout.status": "paid", "deposit_checkout.deposit_id": checkout_id,
                      "deposit_checkout.followup": {
                          "invoice": {"state": "pending", "period_year": booked_at.year, "period_month": booked_at.month},
                          "notification": {"state": "pending"},
                      }}},
            session=session,
        )
        if not updated.modified_count:
            raise HTTPException(409, "De borgregistratie is gewijzigd en vereist controle.")
        if checkout.get("apartment_id"):
            await db.contracts.update_many(
                {"tenant_id": tenant_id, "company_id": company_id,
                 "apartment_id": checkout["apartment_id"], "status": {"$nin": ["ended", "cancelled"]}},
                {"$set": {"active": True}}, session=session,
            )
        deposit.pop("_id", None)
        return deposit

    async with await client.start_session() as session:
        return await session.with_transaction(write)
