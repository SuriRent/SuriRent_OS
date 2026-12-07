"""Presentation of utility payment orders for images and line-based printers."""
from collections import defaultdict
from decimal import Decimal
from io import BytesIO
import os
import textwrap

from PIL import Image, ImageDraw, ImageFont


PROVIDERS = (("ebs", "EBS STROOM"), ("swm", "SWM WATER"), ("telesur", "TELESUR INTERNET"))


def _money(cents):
    return "SRD " + f"{Decimal(cents) / 100:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


def _sections(order):
    for provider, title in PROVIDERS:
        bills = [bill for bill in order["bills"] if bill["account"]["provider"] == provider]
        if bills:
            yield provider, title, bills


def utility_receipt_lines(order, company_name, width=21):
    def line(text, align="left", bold=False, size="normal"):
        return {"text": text, "align": align, "bold": bold, "size": size}

    def wrap(text, **options):
        return [line(part, **options) for part in textwrap.wrap(str(text), width=width) or [""]]

    def amount_row(label, cents):
        amount = _money(cents)
        if len(label) + len(amount) + 1 <= width:
            return [line(label + " " * (width - len(label) - len(amount)) + amount)]
        return wrap(label) + wrap(amount)

    lines = wrap(company_name, align="center", bold=True, size="large")
    lines += [line("BETAALOPDRACHT", "center", True)]
    lines += wrap("OPENSTAANDE REKENINGEN", align="center", bold=True)
    lines += [line("GEEN BETALINGSBEWIJS", "center"), line("-" * width)]
    for provider, title, bills in _sections(order):
        lines += [line(title, bold=True)]
        groups = defaultdict(list)
        for bill in bills:
            groups[bill["account"]["customer_number"]].append(bill)
        for customer, group in groups.items():
            lines += wrap(f"Klantnr: {customer}", bold=True)
            for bill in group:
                account = bill["account"]
                number = account.get("connection_number")
                label = (f"Aansl.nr: {number}" if provider == "swm" else number) or "Openstaand"
                lines += amount_row(label, bill["amount_cents"])
                if account.get("address"):
                    lines += wrap(f"Adres: {account['address']}")
                if account.get("name"):
                    lines += wrap(f"Naam: {account['name']}")
                lines += wrap(f"Maand: {bill['period']}")
        if provider == "ebs" or len(bills) > 1:
            lines += wrap(f"Subtotaal: {_money(sum(bill['amount_cents'] for bill in bills))}", bold=True)
        lines += [line("-" * width)]
    lines += [line("TOTAAL TE BETALEN", bold=True)]
    lines += wrap(_money(sum(bill["amount_cents"] for bill in order["bills"])), bold=True)
    lines += [line("-" * width)]
    lines += wrap(f"Datum: {order['created_at'][:10]}")
    lines += wrap(f"Opdracht: {order['id']}")
    lines += wrap("Controleer of de rekening nog openstaat.", align="center")
    lines += [line(""), line("")]
    return lines


def _font(size, bold=False):
    name = "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf"
    windows = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", "arialbd.ttf" if bold else "arial.ttf")
    for path in (f"/usr/share/fonts/truetype/dejavu/{name}", windows, name):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default(size=size)


def _wrap_pixels(text, font, max_width):
    words = str(text).split()
    result, current = [], ""
    for word in words:
        while font.getlength(word) > max_width:
            if current:
                result.append(current)
                current = ""
            cut = 1
            while cut < len(word) and font.getlength(word[:cut + 1]) <= max_width:
                cut += 1
            result.append(word[:cut])
            word = word[cut:]
        candidate = f"{current} {word}" if current else word
        if font.getlength(candidate) <= max_width:
            current = candidate
        else:
            if current:
                result.append(current)
            current = word
    if current:
        result.append(current)
    return result or [""]


def render_utility_receipt_png(order, company_name):
    width, left, right = 960, 56, 904
    title_font, heading_font = _font(50, True), _font(42, True)
    body_font, bold_font, small_font = _font(32), _font(32, True), _font(25)
    ops = []
    y = 55

    def text(x, pos, value, font, anchor=None):
        ops.append(("text", (x, pos), value, font, anchor))

    def rule(pos, dashed=False):
        ops.append(("rule", pos, dashed))

    def wrapped(value, font=body_font, x=left, max_width=right-left, step=42):
        nonlocal y
        for part in _wrap_pixels(value, font, max_width):
            text(x, y, part, font)
            y += step

    def amount_row(label, cents):
        nonlocal y
        amount = _money(cents)
        if body_font.getlength(label) + bold_font.getlength(amount) + 30 <= right - left:
            text(left, y, label, body_font)
            text(right, y, amount, bold_font, "ra")
            y += 46
        else:
            wrapped(label)
            text(right, y, amount, bold_font, "ra")
            y += 46

    ops.append(("icon",))
    text(225, y, "BETAALOPDRACHT", title_font)
    text(225, y + 67, "OPENSTAANDE REKENINGEN", bold_font)
    text(225, y + 110, "TER VERWERKING BOEKHOUDING", body_font)
    y = 240
    rule(y)
    y += 28
    for provider, heading, bills in _sections(order):
        wrapped(heading, heading_font, step=56)
        groups = defaultdict(list)
        for bill in bills:
            groups[bill["account"]["customer_number"]].append(bill)
        for customer, group in groups.items():
            wrapped(f"Klantnr: {customer}", bold_font)
            for bill in group:
                account = bill["account"]
                number = account.get("connection_number")
                number = (f"Aansl.nr: {number}" if provider == "swm" else number) or "Openstaand"
                amount_row(number, bill["amount_cents"])
                if account.get("address"):
                    wrapped(f"Adres: {account['address']}", small_font, step=34)
                if account.get("name"):
                    wrapped(f"Naam: {account['name']}", small_font, step=34)
                wrapped(f"Maand: {bill['period']}", small_font, step=34)
                y += 7
        if provider == "ebs" or len(bills) > 1:
            rule(y)
            y += 15
            amount_row("Subtotaal", sum(bill["amount_cents"] for bill in bills))
        y += 12
        rule(y, dashed=True)
        y += 26
    total_top = y
    total = _money(sum(bill["amount_cents"] for bill in order["bills"]))
    if bold_font.getlength("TOTAAL TE BETALEN") + bold_font.getlength(total) + 55 <= right - left:
        text(left + 18, y + 20, "TOTAAL TE BETALEN", bold_font)
        text(right - 18, y + 20, total, bold_font, "ra")
        y += 88
    else:
        text(left + 18, y + 15, "TOTAAL TE BETALEN", bold_font)
        text(right - 18, y + 55, total, bold_font, "ra")
        y += 118
    ops.append(("box", (left - 15, total_top, right + 15, y)))
    y += 25
    wrapped(company_name, bold_font)
    wrapped(f"Datum: {order['created_at'][:10]}", small_font, step=34)
    wrapped(f"Opdracht: {order['id']}", small_font, step=34)
    wrapped("GEEN BETALINGSBEWIJS", bold_font)
    wrapped("Controleer of de rekening nog openstaat.", small_font, step=34)
    height = y + 65
    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((14, 14, width - 14, height - 14), radius=25, outline="black", width=5)
    for op in ops:
        if op[0] == "text":
            _, position, value, font, anchor = op
            draw.text(position, value, fill="black", font=font, anchor=anchor)
        elif op[0] == "rule":
            _, pos, dashed = op
            if dashed:
                for x in range(20, width - 20, 23):
                    draw.line((x, pos, min(x + 13, width - 20), pos), fill="black", width=3)
            else:
                draw.line((20, pos, width - 20, pos), fill="black", width=3)
        elif op[0] == "box":
            draw.rounded_rectangle(op[1], radius=18, outline="black", width=5)
        else:
            draw.rounded_rectangle((64, 57, 168, 167), radius=10, outline="black", width=6)
            for row, end in ((85, 145), (107, 145), (129, 128)):
                draw.line((82, row, end, row), fill="black", width=6)
            draw.ellipse((137, 130, 196, 189), fill="white", outline="black", width=6)
            draw.line((151, 158, 162, 169, 181, 145), fill="black", width=6, joint="curve")
            draw.line((207, 48, 207, 195), fill="black", width=5)
    buffer = BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue()
