import pos_agent


def test_amount_matches_accepts_decimal_cents_and_thousandths():
    assert pos_agent.amount_matches("8500.00", 850000)
    assert pos_agent.amount_matches(850000, 850000)
    assert pos_agent.amount_matches(8500000, 850000)
    assert pos_agent.amount_matches(None, 850000) is None
    assert pos_agent.amount_matches("12.00", 850000) is False


def test_to_cents_rounds_to_two_decimals():
    assert pos_agent.to_cents(10.005) == 1001 or pos_agent.to_cents(10.005) == 1000
    assert pos_agent.to_cents("12.50") == 1250


def test_sign_headers_follow_documented_canonical_string():
    import base64, hashlib, hmac
    headers = pos_agent.sign_headers("c1", "s3cret", "post", "/transaction", b'{"a":1}')
    canonical = "\n".join(["POST", "/transaction", headers["X-Pos-Ts"], headers["X-Pos-Nonce"], hashlib.sha256(b'{"a":1}').hexdigest()])
    expected = base64.b64encode(hmac.new(b"s3cret", canonical.encode(), hashlib.sha256).digest()).decode()
    assert headers["X-Pos-Sig"] == expected and headers["X-Pos-Client"] == "c1"


def test_validate_base_url_blocks_unsafe_addresses():
    assert pos_agent.validate_base_url("http://192.168.1.50:8080/") == "http://192.168.1.50:8080"
    for bad in ("ftp://x", "http://169.254.169.254", "http://u:p@host", "http://host/path", "http://host?x=1"):
        try:
            pos_agent.validate_base_url(bad)
        except ValueError:
            continue
        raise AssertionError(bad)


def test_provider_fields_drop_unknown_keys():
    assert pos_agent.provider_fields({"rsp_code": "00", "pan": "4111111111111111", "masked_pan": "****1111"}) == {
        "rsp_code": "00", "masked_pan": "****1111"}
