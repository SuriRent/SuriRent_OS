import asyncio
import io
import logging

import httpx
import pytest
from fastapi import HTTPException, UploadFile
from starlette.datastructures import Headers

import server


def test_gemini_uses_supported_model_for_id_scan(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-secret")
    monkeypatch.setenv("AZURE_DOCUMENT_INTELLIGENCE_COMPANY_IDS", "")
    monkeypatch.delenv("GEMINI_MODEL", raising=False)
    client = httpx.AsyncClient
    requested_models = []

    def handle(request):
        requested_models.append(request.url.path)
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [
            {"text": '{"name":"Test User","id_number":"abc","birth_date":"","confidence":0.9}'}
        ]}}]})

    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: client(
        transport=httpx.MockTransport(handle), **kwargs
    ))
    photo = UploadFile(file=io.BytesIO(b"fake-id-image"), filename="id.jpg",
                       headers=Headers({"content-type": "image/jpeg"}))
    result = asyncio.run(server._ocr_id_card(photo, "company"))
    assert requested_models == ["/v1beta/models/gemini-3.5-flash-lite:generateContent"]
    assert result["name"] == "Test User"
    assert result["id_number"] == "ABC"


def test_gemini_connection_failure_is_logged_without_sensitive_details(monkeypatch, caplog):
    monkeypatch.setenv("GEMINI_API_KEY", "test-secret")
    monkeypatch.setenv("AZURE_DOCUMENT_INTELLIGENCE_COMPANY_IDS", "")
    client = httpx.AsyncClient

    def handle(request):
        raise httpx.ConnectError("sensitive exception details", request=request)

    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: client(
        transport=httpx.MockTransport(handle), **kwargs
    ))
    photo = UploadFile(file=io.BytesIO(b"fake-id-image"), filename="id.jpg",
                       headers=Headers({"content-type": "image/jpeg"}))
    with caplog.at_level(logging.WARNING, logger="uvicorn.error"):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(server._ocr_id_card(photo, "company"))
    assert exc.value.status_code == 502
    assert "handmatig" in exc.value.detail
    assert "ConnectError" in caplog.text
    assert "sensitive exception details" not in caplog.text
    assert "test-secret" not in caplog.text
    assert "fake-id-image" not in caplog.text
