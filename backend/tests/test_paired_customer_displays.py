import asyncio
import copy
import os
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException, Response
from fastapi.testclient import TestClient
from pydantic import ValidationError
from starlette.requests import Request

from routes import _deps

os.environ.setdefault("JWT_SECRET", "customer-display-local-test-secret")
if _deps.get_kiosk_session is None:
    _deps.get_kiosk_session = lambda: None
from routes import customer_displays as displays


def run(awaitable):
    return asyncio.run(awaitable)


@pytest.fixture
def store(monkeypatch):
    docs = []

    def matches(doc, query):
        for key, expected in query.items():
            value = doc
            for part in key.split("."):
                value = value.get(part) if isinstance(value, dict) else None
            if isinstance(expected, dict):
                if "$gt" in expected and not value > expected["$gt"]:
                    return False
                if "$exists" in expected and (key in doc) != expected["$exists"]:
                    return False
            elif value != expected:
                return False
        return True

    async def find(query, *args):
        return next((copy.deepcopy(doc) for doc in docs if matches(doc, query)), None)

    async def update(query, changes, **kwargs):
        for doc in docs:
            if matches(doc, query):
                previous = copy.deepcopy(doc)
                doc.update(copy.deepcopy(changes.get("$set", {})))
                return copy.deepcopy(doc) if kwargs.get("return_document") else previous
        if kwargs.get("upsert"):
            doc = copy.deepcopy(changes["$setOnInsert"])
            docs.append(doc)
            return copy.deepcopy(doc)
        return None

    async def delete(query):
        before = len(docs)
        docs[:] = [doc for doc in docs if not matches(doc, query)]
        return SimpleNamespace(deleted_count=before - len(docs))

    async def update_many(query, changes):
        for doc in docs:
            if matches(doc, query):
                for key in changes["$unset"]:
                    doc.pop(key, None)

    collection = SimpleNamespace(
        create_index=AsyncMock(), insert_one=AsyncMock(side_effect=lambda doc: docs.append(copy.deepcopy(doc))),
        find_one=AsyncMock(side_effect=find), find_one_and_update=AsyncMock(side_effect=update),
        update_one=AsyncMock(side_effect=update), delete_one=AsyncMock(side_effect=delete),
        update_many=AsyncMock(side_effect=update_many),
    )
    monkeypatch.setattr(_deps, "db", SimpleNamespace(
        customer_displays=collection,
        companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Kewalbansing"})),
    ))
    return SimpleNamespace(docs=docs, collection=collection)


CONTROLLER = "controller-a-00000000"


def session(company="company-a", account="user:admin-a"):
    return {"company_id": company, "account_id": account}


def create(name="Kassa 1", company="company-a", account="user:admin-a", controller=CONTROLLER):
    pair = run(displays.create_display(
        displays.CreateDisplay(name=name, controller_id=controller), Response(), session(company, account),
    ))
    return {**pair, "_session": session(company, account), "_controller": controller}


def state(**changes):
    return displays.DisplayState(**{
        "revision": "checkout-1", "stage": "method", "tenant_name": "Testhuurder",
        "apartment": "HUIS 1A", "total": 6000, "methods": ["contant", "uni5pay_qr"], **changes,
    })


def publish(pair, value=None, company=None):
    owner = {**pair["_session"], **({"company_id": company} if company else {})}
    return run(displays.publish_display(pair["id"], value or state(), Response(), owner, pair["_controller"]))


def disconnect(pair, owner=None, controller=None):
    return run(displays.disconnect_display(
        pair["id"], owner or pair["_session"], controller or pair["_controller"],
    ))


def claim(controller="controller-b-00000000", owner=None, **legacy):
    return run(displays.claim_display(
        displays.ClaimDisplay(controller_id=controller, **legacy), Response(), owner or session(),
    ))["pair"]


def read(pair, token=None):
    return run(displays.read_display(pair["id"], Response(), token or pair["token"]))


def choose(pair, method="uni5pay_qr", revision="checkout-1"):
    return run(displays.choose_method(
        pair["id"], displays.ChooseMethod(method=method, revision=revision), Response(), pair["token"],
    ))


def test_pair_is_limited_and_token_is_never_stored_in_plaintext(store):
    pair = create()
    assert pair["token"] not in str(store.docs)
    assert read(pair)["company_name"] == "Kewalbansing"
    assert read(pair)["state"]["stage"] == "idle"
    assert "expires_at" not in store.docs[0]
    store.collection.create_index.assert_not_awaited()
    for token in ("bad-token", ""):
        with pytest.raises(HTTPException) as raised:
            run(displays.read_display(pair["id"], Response(), token))
        assert raised.value.status_code == 401
    app = FastAPI()
    app.include_router(displays.router, prefix="/api")
    with TestClient(app) as client:
        assert client.get(f'/api/public/customer-displays/{pair["id"]}').status_code == 401
        reply = client.get(f'/api/public/customer-displays/{pair["id"]}', headers={"X-Customer-Display-Token": pair["token"]})
        assert reply.status_code == 200
        assert reply.headers["cache-control"] == "no-store, private"
        assert "token_hash" not in reply.text
        assert "company_id" not in reply.text


def test_registers_and_companies_never_share_state_or_commands(store):
    first, second = create(), create("Kassa 2", account="employee:cashier-b")
    publish(first)
    publish(second, state(revision="checkout-2", tenant_name="Andere huurder"))
    assert read(first)["state"]["tenant_name"] == "Testhuurder"
    assert read(second)["state"]["tenant_name"] == "Andere huurder"
    with pytest.raises(HTTPException):
        read(first, second["token"])
    with pytest.raises(HTTPException) as raised:
        publish(first, company="company-b")
    assert raised.value.status_code == 404
    choose(first)
    assert publish(second, state(revision="checkout-2", tenant_name="Andere huurder"))["command"] is None
    assert publish(first)["command"]["method"] == "uni5pay_qr"


def test_choice_is_one_revision_bound_command_not_a_paid_payment(store):
    pair = create()
    publish(pair)
    assert choose(pair) == {"accepted": True}
    reply = read(pair)
    assert reply["choosing"] is True
    assert reply["state"]["stage"] == "method"
    assert "command" not in reply
    with pytest.raises(HTTPException) as raised:
        choose(pair)
    assert raised.value.status_code == 409
    publish(pair, state(revision="next-checkout"))
    assert read(pair)["choosing"] is False
    with pytest.raises(HTTPException):
        choose(pair, revision="checkout-1")


@pytest.mark.parametrize("changes,method", [
    ({"stage": "overview"}, "contant"),
    ({"methods": ["contant"]}, "uni5pay_qr"),
    ({"total": 0}, "contant"),
    ({"payment": {"kind": "loading", "method": "uni5pay_qr"}}, "contant"),
])
def test_customer_cannot_start_disabled_or_in_progress_checkout(store, changes, method):
    pair = create()
    publish(pair, state(**changes))
    with pytest.raises(HTTPException) as raised:
        choose(pair, method)
    assert raised.value.status_code == 409


def test_stale_cashier_connection_hides_private_data_and_blocks_payment(store):
    pair = create()
    publish(pair)
    store.docs[0]["heartbeat"] -= 11
    result = read(pair)
    assert result["connected"] is False
    assert result["state"]["tenant_name"] == ""
    assert result["state"]["stage"] == "idle"
    with pytest.raises(HTTPException):
        choose(pair)


def test_idle_clears_previous_tenant_and_revoked_pairs_cannot_read(store):
    pair = create()
    publish(pair)
    publish(pair, state(stage="idle", revision="idle"))
    assert read(pair)["state"]["tenant_name"] == ""
    assert read(pair)["state"]["total"] == 0
    disconnect(pair)
    with pytest.raises(HTTPException):
        read(pair)


def test_pair_remains_usable_after_twelve_hours_until_employee_disconnects(store, monkeypatch):
    pair = create()
    later = displays._now() + timedelta(days=30)
    monkeypatch.setattr(displays, "_now", lambda: later)
    assert read(pair)["connected"] is False
    publish(pair)
    assert read(pair)["connected"] is True
    assert choose(pair) == {"accepted": True}
    with pytest.raises(HTTPException) as raised:
        disconnect(pair, session(company="company-b"))
    assert raised.value.status_code == 404
    assert read(pair)["connected"] is True
    disconnect(pair)
    with pytest.raises(HTTPException):
        read(pair)
    with pytest.raises(HTTPException):
        publish(pair)
    with pytest.raises(HTTPException):
        choose(pair)


def test_startup_preserves_existing_links_by_removing_legacy_ttl_dates(store):
    pair = create()
    token_hash = store.docs[0]["token_hash"]
    store.docs[0]["expires_at"] = displays._now() - timedelta(seconds=1)
    run(displays.make_pairings_permanent())
    run(displays.make_pairings_permanent())
    assert "expires_at" not in store.docs[0]
    assert store.docs[0]["token_hash"] == token_hash
    publish(pair)
    assert read(pair)["connected"] is True


def test_projection_rejects_admin_fields_financial_mutation_and_executable_urls():
    with pytest.raises(ValidationError):
        state(pin="1234")
    with pytest.raises(ValidationError):
        displays.ChooseMethod(revision="checkout-1", method="contant", paid=True, amount=1)
    with pytest.raises(ValidationError):
        displays.DisplayPayment(kind="link", method="uni5pay_link", url="javascript:alert(1)")
    for link in ("javascript:alert(1)", "uni5pay+://other?qrcode=000201test",
                 "uni5pay+://payment?qrcode=000201test&qrcode=000201other"):
        with pytest.raises(ValidationError):
            displays.DisplayPayment(kind="qr", method="uni5pay_qr", deep_link=link)
    assert displays.DisplayPayment(kind="qr", method="uni5pay_qr",
        deep_link="uni5pay+://payment?qrcode=000201test").deep_link == "uni5pay+://payment?qrcode=000201test"
    with pytest.raises(ValidationError):
        state(total=float("inf"))
    with pytest.raises(ValidationError):
        state(apartment_photo="javascript:alert(1)")
    with pytest.raises(ValidationError):
        state(apartment_photo="https://username:password@example.com/private")


def test_display_design_preserves_invoice_metadata_and_real_property_photo(store):
    pair = create()
    publish(pair, state(apartment_photo="/api/landing/asset/property-photo", lines=[{
        "key": "inv-1", "label": "Huur oktober 2026", "amount": 6000,
        "due_date": "2026-10-10", "status": "overdue", "selected": True,
    }]))
    result = read(pair)["state"]
    assert result["apartment_photo"] == "/api/landing/asset/property-photo"
    assert result["lines"][0]["due_date"] == "2026-10-10"
    assert result["lines"][0]["status"] == "overdue"
    publish(pair, state(stage="idle", apartment_photo="/api/landing/asset/property-photo"))
    assert read(pair)["state"]["apartment_photo"] == ""


def test_same_account_recovers_same_link_and_old_device_cannot_publish_or_disconnect(store):
    pair = create()
    publish(pair)
    choose(pair)
    restored = claim()
    assert restored == {key: pair[key] for key in ("id", "name", "token")}
    assert len(store.docs) == 1
    assert read(pair)["connected"] is False
    assert read(pair)["state"]["tenant_name"] == ""
    assert read(pair)["choosing"] is False
    for action in (lambda: publish(pair), lambda: disconnect(pair)):
        with pytest.raises(HTTPException) as raised:
            action()
        assert raised.value.status_code == 409
    new_device = {**restored, "_session": session(), "_controller": "controller-b-00000000"}
    publish(new_device, state(revision="new-device", tenant_name="Nieuwe huurder"))
    assert read(pair)["state"]["tenant_name"] == "Nieuwe huurder"
    assert publish(new_device)["command"] is None
    disconnect(new_device)
    assert claim() is None
    with pytest.raises(HTTPException):
        read(pair)


def test_account_and_company_isolation_even_with_another_accounts_customer_token(store):
    pair = create()
    assert claim(owner=session(account="employee:cashier-b"),
                 legacy_id=pair["id"], legacy_token=pair["token"]) is None
    assert claim(owner=session(company="company-b"),
                 legacy_id=pair["id"], legacy_token=pair["token"]) is None
    for owner in (session(account="employee:cashier-b"), session(company="company-b")):
        with pytest.raises(HTTPException) as raised:
            run(displays.publish_display(pair["id"], state(), Response(), owner, CONTROLLER))
        assert raised.value.status_code == 404
        with pytest.raises(HTTPException) as raised:
            disconnect(pair, owner)
        assert raised.value.status_code == 404
    assert create("Niet nog een scherm")["id"] == pair["id"]
    assert len(store.docs) == 1


def test_legacy_pair_is_migrated_once_without_changing_the_customer_link(store):
    pair = create()
    for key in ("account_id", "token_encrypted", "controller_hash"):
        store.docs[0].pop(key)
    assert claim(legacy_id=pair["id"], legacy_token="wrong") is None
    restored = claim(legacy_id=pair["id"], legacy_token=pair["token"])
    assert restored["id"] == pair["id"]
    assert restored["token"] == pair["token"]
    assert pair["token"] not in str(store.docs)
    assert claim()["token"] == pair["token"]
    assert claim(owner=session(account="employee:cashier-b"),
                 legacy_id=pair["id"], legacy_token=pair["token"]) is None


def test_takeover_is_checked_atomically_when_old_publish_is_already_in_flight(store, monkeypatch):
    pair = create()
    update = store.collection.find_one_and_update

    async def takeover_before_write(query, changes, **kwargs):
        store.docs[0]["controller_hash"] = displays._hash("new-controller-00000")
        return await update(query, changes, **kwargs)

    monkeypatch.setattr(store.collection, "find_one_and_update", takeover_before_write)
    with pytest.raises(HTTPException) as raised:
        publish(pair)
    assert raised.value.status_code == 409
    assert store.docs[0]["state"]["stage"] == "idle"


def test_public_display_never_receives_account_or_controller_credentials(store):
    pair = create()
    publish(pair)
    result = str(read(pair))
    for field in ("account_id", "controller_hash", "token_encrypted", pair["token"], CONTROLLER):
        assert field not in result


def test_legacy_kiosk_identity_comes_from_signed_account_token_not_client_employee_id():
    from auth_utils import create_token

    token = create_token({"type": "access", "sub": "admin-a", "company_id": "company-a"}, None)
    request = Request({"type": "http", "headers": [
        (b"x-kiosk-account-token", token.encode()), (b"x-employee-id", b"cashier-b"),
    ]})
    assert run(displays.display_session(request, {"company_id": "company-a"})) == session()
    with pytest.raises(HTTPException):
        run(displays.display_session(request, {"company_id": "company-b"}))
    request = Request({"type": "http", "headers": [(b"x-kiosk-account-token", b"unsigned")]})
    with pytest.raises(HTTPException) as raised:
        run(displays.display_session(request, {"company_id": "company-a"}))
    assert raised.value.status_code == 401


def test_account_api_restores_link_and_requires_the_active_controller_header(store):
    app = FastAPI()
    app.include_router(displays.router, prefix="/api")
    app.dependency_overrides[displays.display_session] = lambda: session()
    with TestClient(app) as client:
        pair = client.post("/api/kiosk/customer-displays", json={
            "name": "Kassa", "controller_id": CONTROLLER,
        }).json()
        restored = client.post("/api/kiosk/customer-displays/claim", json={
            "controller_id": "new-controller-00000",
        })
        assert restored.status_code == 200
        assert restored.json()["pair"] == pair
        assert restored.headers["cache-control"] == "no-store, private"
        path = f'/api/kiosk/customer-displays/{pair["id"]}'
        assert client.put(path, json=state().model_dump()).status_code == 409
        assert client.put(path, json=state().model_dump(), headers={
            "X-Customer-Display-Controller": CONTROLLER,
        }).status_code == 409
        assert client.delete(path, headers={"X-Customer-Display-Controller": CONTROLLER}).status_code == 409
        assert client.put(path, json=state().model_dump(), headers={
            "X-Customer-Display-Controller": "new-controller-00000",
        }).status_code == 200


def test_staff_fallback_uses_its_own_signed_identity_never_the_impersonated_admin():
    from auth_utils import create_token

    def request(**claims):
        token = create_token({"type": "access", "sub": "admin-a", "company_id": "company-a",
                              "staff": True, **claims}, None)
        return Request({"type": "http", "headers": [(b"x-kiosk-account-token", token.encode())]})

    assert run(displays.display_session(request(kiosk_account_id="employee:cashier-b"),
                                       {"company_id": "company-a"})) == session(account="employee:cashier-b")
    with pytest.raises(HTTPException) as raised:
        run(displays.display_session(request(act_name="Medewerker"), {"company_id": "company-a"}))
    assert raised.value.status_code == 401


def test_legacy_account_recovery_does_not_extend_expired_support_impersonation():
    from auth_utils import create_token

    token = create_token({"type": "access", "sub": "admin-a", "company_id": "company-a",
                          "original_user_id": "support-user"}, -1)
    request = Request({"type": "http", "headers": [(b"x-kiosk-account-token", token.encode())]})
    with pytest.raises(HTTPException) as raised:
        run(displays.display_session(request, {"company_id": "company-a"}))
    assert raised.value.status_code == 401
