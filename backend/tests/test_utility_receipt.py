from io import BytesIO

from PIL import Image, ImageDraw

from utility_receipt import render_utility_receipt_png, utility_receipt_lines


def example_order():
    def bill(provider, customer, connection, amount, **details):
        return {
            "account": {"provider": provider, "customer_number": customer,
                        "connection_number": connection, **details},
            "period": "2026-12", "amount_cents": amount,
        }

    return {"id": "test-order", "created_at": "2026-12-07T10:00:00Z", "bills": [
        bill("ebs", "0404621", "000364138", 1846814, address="Eerste straat"),
        bill("ebs", "0404621", "000364144", 93883, address="Tweede straat"),
        bill("ebs", "0404621", "000364148", 38203, address="Derde straat"),
        bill("ebs", "0404621", "000449528", 22289, address="Vierde straat"),
        bill("swm", "156791", "32111H007", 9350, name="Voorbeeld"),
        bill("telesur", "12772999", "", 399625, name="Voorbeeld"),
    ]}


def test_printer_receipt_groups_connections_and_preserves_totals():
    lines = utility_receipt_lines(example_order(), "Testbedrijf")
    text = [line["text"] for line in lines]
    assert text.count("Klantnr: 0404621") == 1
    assert all(any(number in row for row in text) for number in ("000364138", "000364144", "000364148", "000449528"))
    assert all(any(amount in row for row in text) for amount in ("20.011,89", "93,50", "3.996,25", "24.101,64"))
    assert text.index("EBS STROOM") < text.index("SWM WATER") < text.index("TELESUR INTERNET")
    assert "TOTAAL TE BETALEN" in text
    joined = " ".join(text)
    for removed in ("OPENSTAANDE REKENINGEN", "GEEN BETALINGSBEWIJS", "Maand:", "Opdracht:", "Controleer of"):
        assert removed not in joined
    assert "test-order" not in joined
    assert all(len(line["text"]) <= 21 for line in lines)
    assert all(line["align"] in ("left", "center") for line in lines)


def test_image_contains_original_fields_totals_and_keeps_long_values_inside_border(monkeypatch):
    order = example_order()
    order["bills"][0]["account"]["address"] = "Voorbeeldstraat " + "X" * 200
    order["bills"].append({
        "account": {"provider": "ebs", "customer_number": "9" * 80,
                    "connection_number": "8" * 80, "address": "Y" * 200},
        "period": "2026-11", "amount_cents": 1000000000000,
    })
    actual_draw = ImageDraw.Draw
    text_boxes = []

    class RecordingDraw:
        def __init__(self, image):
            self.draw = actual_draw(image)

        def __getattr__(self, name):
            return getattr(self.draw, name)

        def text(self, xy, text, **kwargs):
            text_boxes.append((text, self.draw.textbbox(xy, text, font=kwargs["font"], anchor=kwargs.get("anchor"))))
            return self.draw.text(xy, text, **kwargs)

    monkeypatch.setattr(ImageDraw, "Draw", RecordingDraw)
    data = render_utility_receipt_png(order, "Voorbeeldbedrijf")
    image = Image.open(BytesIO(data))
    assert image.format == "PNG" and image.width == 960
    texts = [text for text, _ in text_boxes]
    assert all(item in texts for item in ("BETAALOPDRACHT", "EBS STROOM", "SWM WATER",
                                          "TELESUR INTERNET", "TOTAAL TE BETALEN"))
    joined = " ".join(texts)
    for removed in ("OPENSTAANDE REKENINGEN", "GEEN BETALINGSBEWIJS", "Maand:", "Opdracht:", "Controleer of"):
        assert removed not in joined
    assert "test-order" not in joined
    assert "SRD 10.000.024.101,64" in texts
    assert sum(text.count("9") for text in texts) >= 80
    assert sum(text.count("8") for text in texts) >= 80
    assert sum(text.count("X") for text in texts) == 200
    assert sum(text.count("Y") for text in texts) == 200
    assert all(14 <= left <= right <= 946 and 14 <= top <= bottom <= image.height - 14
               for _, (left, top, right, bottom) in text_boxes)


def test_image_and_lines_omit_missing_providers():
    order = example_order()
    order["bills"] = [order["bills"][-1]]
    lines = [line["text"] for line in utility_receipt_lines(order, "Test")]
    assert "TELESUR INTERNET" in lines
    assert "EBS STROOM" not in lines and "SWM WATER" not in lines
    assert Image.open(BytesIO(render_utility_receipt_png(order, "Test"))).format == "PNG"
