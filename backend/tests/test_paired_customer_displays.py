import asyncio
import copy
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException, Response
from fastapi.testclient import TestClient
from pydantic import ValidationError

from routes import _deps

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
            elif value != expected:
                return False
        return True

    async def find(query, *args):
        return next((copy.deepcopy(doc) for doc in docs if matches(doc, query)), None)

    async def update(query, changes, **kwargs):
        for doc in docs:
            if matches(doc, query):
                previous = copy.deepcopy(doc)
                doc.update(copy.deepcopy(changes["$set"]))
                return copy.deepcopy(doc) if kwargs.get("return_document") else previous
        return None

    async def delete(query):
        docs[:] = [doc for doc in docs if not matches(doc, query)]

    collection = SimpleNamespace(
        create_index=AsyncMock(), insert_one=AsyncMock(side_effect=lambda doc: docs.append(copy.deepcopy(doc))),
        find_one=AsyncMock(side_effect=find), find_one_and_update=AsyncMock(side_effect=update),
        update_one=AsyncMock(side_effect=update), delete_one=AsyncMock(side_effect=delete),
    )
    monkeypatch.setattr(_deps, "db", SimpleNamespace(
        customer_displays=collection,
        companies=SimpleNamespace(find_one=AsyncMock(return_value={"name": "Kewalbansing"})),
    ))
    return SimpleNamespace(docs=docs, collection=collection)


def create(name="Kassa 1", company="company-a"):
    return run(displays.create_display(displays.CreateDisplay(name=name), Response(), {"company_id": company}))


def state(**changes):
    return displays.DisplayState(**{
        "revision": "checkout-1", "stage": "method", "tenant_name": "Testhuurder",
        "apartment": "HUIS 1A", "total": 6000, "methods": ["contant", "uni5pay_qr"], **changes,
    })


def publish(pair, value=None, company="company-a"):
    return run(displays.publish_display(pair["id"], value or state(), Response(), {"company_id": company}))


def read(pair, token=None):
    return run(displays.read_display(pair["id"], Response(), token or pair["token"]))


def choose(pair, method="uni5pay_qr", revision="checkout-1"):
    return run(displays.choose_method(
        pair["id"], displays.ChooseMethod(method=method, revision=revision), Response(), pair["token"],
    ))


def test_pair_is_limited_and_only_token_hash_is_stored(store):
    pair = create()
    assert pair["token"] not in str(store.docs)
    assert read(pair)["company_name"] == "Kewalbansing"
    assert read(pair)["state"]["stage"] == "idle"
    assert store.collection.create_index.await_args.kwargs == {"expireAfterSeconds": 0}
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
    first, second = create(), create("Kassa 2")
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


def test_idle_clears_previous_tenant_and_expired_or_revoked_pairs_cannot_read(store):
    pair = create()
    publish(pair)
    publish(pair, state(stage="idle", revision="idle"))
    assert read(pair)["state"]["tenant_name"] == ""
    assert read(pair)["state"]["total"] == 0
    run(displays.disconnect_display(pair["id"], {"company_id": "company-a"}))
    with pytest.raises(HTTPException):
        read(pair)
    pair = create()
    store.docs[0]["expires_at"] = displays._now() - timedelta(seconds=1)
    with pytest.raises(HTTPException):
        read(pair)


def test_projection_rejects_admin_fields_financial_mutation_and_executable_urls():
    with pytest.raises(ValidationError):
        state(pin="1234")
    with pytest.raises(ValidationError):
        displays.ChooseMethod(revision="checkout-1", method="contant", paid=True, amount=1)
    with pytest.raises(ValidationError):
        displays.DisplayPayment(kind="link", method="uni5pay_link", url="javascript:alert(1)")
    with pytest.raises(ValidationError):
        state(total=float("inf"))
