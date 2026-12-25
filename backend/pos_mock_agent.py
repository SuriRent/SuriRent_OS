"""Simulator van de POSMiddleware-agent voor lokaal testen zonder echte terminal.

Start:  python pos_mock_agent.py [poort]      (standaard poort 8081)
Pairingcode: 123456. Een betaling wordt na 6 seconden SUCCESS;
een bedrag dat eindigt op .99 wordt FAILED, en .98 blijft PENDING.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import sys
import time

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

app = FastAPI()
CLIENTS: dict[str, str] = {}
TX: dict[str, dict] = {}
NONCES: set[str] = set()
QR: dict[str, dict] = {}


@app.middleware("http")
async def auth(request: Request, call_next):
    if CLIENTS and request.url.path not in ("/health", "/pair"):
        client = request.headers.get("X-Pos-Client", "")
        secret = CLIENTS.get(client)
        ts, nonce = request.headers.get("X-Pos-Ts", ""), request.headers.get("X-Pos-Nonce", "")
        bad = JSONResponse({"error": "unauthorized", "server_time": int(time.time())}, status_code=401)
        if not secret or not ts.isdigit() or abs(time.time() - int(ts)) > 600 or nonce in NONCES:
            return bad
        body = await request.body()
        canonical = "\n".join([request.method, request.url.path, ts, nonce, hashlib.sha256(body).hexdigest()])
        expected = base64.b64encode(hmac.new(secret.encode(), canonical.encode(), hashlib.sha256).digest()).decode()
        if not hmac.compare_digest(expected, request.headers.get("X-Pos-Sig", "")):
            return bad
        NONCES.add(nonce)
    return await call_next(request)


@app.get("/health")
async def health():
    busy = any(_view(t)["status"] == "PENDING" for t in TX.values())
    return {"status": "ok", "busy": busy, "agent_version": "1.21-mock", "sdk_version": "mock", "auth_required": True,
            "paired_clients": len(CLIENTS), "qr_display": True, "basket_display": True}


@app.post("/pair")
async def pair(body: dict):
    if body.get("pairing_code") != "123456":
        return JSONResponse({"error": "invalid or expired code"}, status_code=400)
    client_id, secret = f"client-{len(CLIENTS) + 1}", hashlib.sha256(str(time.time()).encode()).hexdigest()
    CLIENTS[client_id] = secret
    return {"client_id": client_id, "secret": secret}


def _view(tx: dict) -> dict:
    if tx["status"] == "PENDING" and time.time() >= tx["ready_at"] and not tx["amount"].endswith(".98"):
        tx["status"] = "FAILED" if tx["amount"].endswith(".99") else "SUCCESS"
    out = {"transaction_id": tx["transaction_id"], "status": tx["status"]}
    if tx["status"] == "SUCCESS":
        out.update(rsp_code="00", rsp_msg="APPROVED", auth_code="A1B2C3", masked_pan="************1234",
                   issuer_name="MOCK BANK", reference_no="REF000001", amount=tx["amount"], voucher_no=1001)
    if tx["status"] == "FAILED":
        out.update(rsp_code="05", rsp_msg="DECLINED")
    return out


@app.post("/transaction")
async def transaction(body: dict):
    if any(_view(t)["status"] == "PENDING" for t in TX.values()):
        return JSONResponse({"error": "busy"}, status_code=409)
    tx = {"transaction_id": body["transaction_id"], "status": "PENDING", "ready_at": time.time() + 6,
          "amount": f"{float(body.get('amount') or 0):.2f}"}
    TX[tx["transaction_id"]] = tx
    return JSONResponse({"transaction_id": tx["transaction_id"], "status": "PENDING"}, status_code=202)


@app.get("/transaction/{transaction_id}/status")
async def status(transaction_id: str):
    tx = TX.get(transaction_id)
    return _view(tx) if tx else JSONResponse({"error": "unknown"}, status_code=404)


@app.get("/transactions")
async def transactions():
    return {"transactions": [_view(t) for t in TX.values()]}


@app.post("/qr/show")
async def qr_show(body: dict):
    QR[body["transaction_id"]] = {"status": "SHOWING"}
    return {"transaction_id": body["transaction_id"], "status": "SHOWING"}


@app.get("/qr/{qr_id}/status")
async def qr_status(qr_id: str):
    return {"transaction_id": qr_id, **QR.get(qr_id, {"status": "GONE"})}


@app.post("/qr/{qr_id}/dismiss")
async def qr_dismiss(qr_id: str, body: dict):
    QR[qr_id] = {"status": body.get("outcome", "CANCELLED")}
    return {"transaction_id": qr_id, **QR[qr_id]}


@app.post("/basket/show")
async def basket_show(body: dict):
    return {"accepted": True, "displayed": True, "missing_images": []}


@app.get("/basket/status")
async def basket_status():
    return {"active": False}


@app.post("/basket/clear")
async def basket_clear(body: dict = None):
    return {"cleared": True}


@app.get("/basket/images")
async def basket_images():
    return {"count": 0, "recent_ids": []}


@app.post("/basket/image")
async def basket_image(body: dict):
    return {"stored": True}


@app.post("/basket/images/clear")
async def basket_images_clear(body: dict = None):
    return {"cleared": True}


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=int(sys.argv[1]) if len(sys.argv) > 1 else 8081)
