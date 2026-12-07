"""Phase 2 tests: removed assistant, PWA push, payment PDFs, and receipt verification."""
import os
import pytest
import requests

BASE_URL = os.environ["REACT_APP_BACKEND_URL"].rstrip("/")
ADMIN_EMAIL = os.environ.get("TEST_ADMIN_EMAIL", "admin@vastgoed.sr")
ADMIN_PASSWORD = os.environ.get("TEST_ADMIN_PASSWORD", "admin123")


@pytest.fixture(scope="session")
def admin_token():
    r = requests.post(f"{BASE_URL}/api/auth/login",
                      json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD}, timeout=20)
    assert r.status_code == 200, r.text
    return r.json()["token"]


@pytest.fixture
def auth_headers(admin_token):
    return {"Authorization": f"Bearer {admin_token}", "Content-Type": "application/json"}


# --------- Removed assistant ---------
@pytest.mark.parametrize(("method", "path"), [
    ("get", "/api/assistant/me"),
    ("post", "/api/assistant/chat"),
    ("post", "/api/assistant/stt"),
    ("post", "/api/assistant/tts"),
    ("put", "/api/assistant/employees/example/access"),
    ("post", "/api/ai/chat"),
])
def test_assistant_endpoints_removed(method, path):
    response = requests.request(method, f"{BASE_URL}{path}", timeout=10)
    assert response.status_code == 404


# --------- PWA Push ---------
class TestPush:
    def test_vapid_public_key(self):
        r = requests.get(f"{BASE_URL}/api/push/vapid-public-key", timeout=10)
        assert r.status_code == 200
        key = r.json()["public_key"]
        assert isinstance(key, str) and key.startswith("B") and len(key) > 60

    def test_subscribe_and_unsubscribe(self, auth_headers):
        sub = {
            "endpoint": "https://fcm.googleapis.com/fcm/send/TEST_PH2_FAKE_ENDPOINT",
            "keys": {"p256dh": "AAAA", "auth": "BBBB"},
            "user_label": "ph2-test",
        }
        r = requests.post(f"{BASE_URL}/api/push/subscribe", headers=auth_headers,
                          json=sub, timeout=10)
        assert r.status_code == 200, r.text
        assert r.json()["ok"] is True

        # Cleanup
        r2 = requests.post(f"{BASE_URL}/api/push/unsubscribe", headers=auth_headers,
                           json={"endpoint": sub["endpoint"]}, timeout=10)
        assert r2.status_code == 200

    def test_push_test_no_subs(self, auth_headers):
        # Ensure clean slate by unsubscribing the test endpoint
        r = requests.post(f"{BASE_URL}/api/push/test", headers=auth_headers,
                          json={"title": "t", "body": "b"}, timeout=30)
        assert r.status_code == 200
        data = r.json()
        assert "sent" in data and "failed" in data
        # No real browser subs for admin user expected
        assert data["sent"] == 0

    def test_notify_overdue(self, auth_headers):
        r = requests.post(f"{BASE_URL}/api/push/notify-overdue", headers=auth_headers,
                          timeout=30)
        assert r.status_code == 200
        data = r.json()
        assert "sent" in data and "overdue_count" in data and "message" in data
        assert isinstance(data["overdue_count"], int)


# --------- Removed payment PDFs + Verification ---------
class TestRemovedPaymentPDFs:
    @pytest.fixture(scope="class")
    def payment_id(self):
        # Use first payment available; admin tokens needed for /api/payments
        r = requests.post(f"{BASE_URL}/api/auth/login",
                          json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD}, timeout=10)
        tok = r.json()["token"]
        rp = requests.get(f"{BASE_URL}/api/payments",
                          headers={"Authorization": f"Bearer {tok}"}, timeout=10)
        assert rp.status_code == 200
        payments = rp.json()
        if not payments:
            pytest.skip("No payments seeded")
        return payments[0]["id"]

    @pytest.mark.parametrize("endpoint", ["pdf", "secure-pdf"])
    def test_payment_pdf_downloads_removed(self, payment_id, endpoint):
        r = requests.get(f"{BASE_URL}/api/payments/{payment_id}/{endpoint}", timeout=30)
        assert r.status_code == 404

    def test_verify_valid_token(self, payment_id):
        # Verification remains available for tokens on previously issued receipts.
        import sys
        sys.path.insert(0, "/app/backend")
        from dotenv import load_dotenv
        load_dotenv("/app/backend/.env", override=True)
        from pdf_security import make_verify_token  # type: ignore
        # Get payment data
        login = requests.post(f"{BASE_URL}/api/auth/login",
                              json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD}, timeout=10).json()
        tok = login["token"]
        plist = requests.get(f"{BASE_URL}/api/payments",
                             headers={"Authorization": f"Bearer {tok}"}, timeout=10).json()
        p = next(x for x in plist if x["id"] == payment_id)
        token = make_verify_token({
            "kind": "payment", "id": payment_id, "rn": p["receipt_number"],
            "amt": p["amount"], "cur": p["currency"], "ts": 1700000000,
        })
        r = requests.get(f"{BASE_URL}/api/verify/{token}", timeout=10)
        assert r.status_code == 200
        data = r.json()
        assert data["valid"] is True
        assert data["type"] == "Kwitantie"
        assert data["receipt_number"] == p["receipt_number"]
        assert float(data["amount"]) == float(p["amount"])
        assert data["currency"] == p["currency"]

    def test_verify_invalid_token(self):
        r = requests.get(f"{BASE_URL}/api/verify/invalid_token_xyz", timeout=10)
        assert r.status_code == 200
        data = r.json()
        assert data["valid"] is False
        assert "reason" in data
