import pytest

from messente_service import MessenteError, _validate_number, validate_sms_body


@pytest.mark.parametrize("number", ["+5971234567", "+597 123-4567", "whatsapp:+597 (123) 4567"])
def test_recipient_number_is_e164_without_channel_prefix(number):
    assert _validate_number(number) == "+5971234567"


@pytest.mark.parametrize("number", ["", "1234567", "+123", "+5971234567ext1", "+5971234567/+5977654321"])
def test_invalid_numbers_are_rejected(number):
    with pytest.raises(MessenteError):
        _validate_number(number)


@pytest.mark.parametrize("body,valid", [
    ("a" * 160, True), ("a" * 161, False),
    ("a" * 158 + "€", True), ("a" * 159 + "€", False),
    ("界" * 70, True), ("界" * 71, False),
    ("😀" * 35, True), ("😀" * 36, False),
])
def test_sms_is_limited_to_one_encoded_segment(body, valid):
    if valid:
        validate_sms_body(body)
    else:
        with pytest.raises(MessenteError, match="één SMS"):
            validate_sms_body(body)


@pytest.mark.parametrize("body,valid", [
    ("a" * 306, True), ("a" * 307, False),
    ("界" * 134, True), ("界" * 135, False),
    ("😀" * 66, True), ("😀" * 67, False),
    ("^" * 152, True), ("^" * 153, False),
])
def test_sms_is_limited_to_two_encoded_segments(body, valid):
    if valid:
        validate_sms_body(body, max_segments=2)
    else:
        with pytest.raises(MessenteError, match="twee SMS-delen"):
            validate_sms_body(body, max_segments=2)


@pytest.mark.parametrize("body,valid", [
    ("a" * 612, True), ("a" * 613, False),
    ("界" * 268, True), ("界" * 269, False),
    ("😀" * 132, True), ("😀" * 133, False),
])
def test_sms_allows_explicit_four_segment_limit(body, valid):
    if valid:
        validate_sms_body(body, max_segments=4)
    else:
        with pytest.raises(MessenteError, match="4 SMS-delen"):
            validate_sms_body(body, max_segments=4)
