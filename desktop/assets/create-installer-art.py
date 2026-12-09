"""Regenerate the NSIS artwork from the supplied SuriRent icon (Pillow required)."""

from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
SCALE = 4
REGULAR = r"C:\Windows\Fonts\segoeui.ttf"
BOLD = r"C:\Windows\Fonts\segoeuib.ttf"
logo = Image.open(HERE / "surirent-logo.png").convert("RGBA")


def font(size, bold=False):
    return ImageFont.truetype(BOLD if bold else REGULAR, size * SCALE)


def draw_gradient(image, top, bottom):
    draw = ImageDraw.Draw(image)
    for y in range(image.height):
        ratio = y / (image.height - 1)
        color = tuple(round(a + (b - a) * ratio) for a, b in zip(top, bottom))
        draw.line((0, y, image.width, y), fill=color)


def paste_logo(image, x, y, size):
    mark = logo.resize((size * SCALE, size * SCALE), Image.Resampling.LANCZOS)
    image.paste(mark, (x * SCALE, y * SCALE), mark)


sidebar = Image.new("RGB", (164 * SCALE, 314 * SCALE))
draw_gradient(sidebar, (8, 29, 66), (15, 54, 100))
draw = ImageDraw.Draw(sidebar)
draw.ellipse((-76 * SCALE, 231 * SCALE, 222 * SCALE, 460 * SCALE), fill=(255, 91, 0))
draw.ellipse((64 * SCALE, 251 * SCALE, 245 * SCALE, 425 * SCALE), fill=(255, 126, 35))
paste_logo(sidebar, 20, 29, 54)
draw.text((20 * SCALE, 101 * SCALE), "SuriRent", font=font(23, True), fill="white")
draw.rounded_rectangle((20 * SCALE, 143 * SCALE, 52 * SCALE, 146 * SCALE), radius=2 * SCALE, fill=(255, 111, 21))
draw.text((20 * SCALE, 159 * SCALE), "Slim huurbeheer.\nMeer controle.", font=font(11), fill=(222, 232, 244), spacing=5 * SCALE)
sidebar.resize((164, 314), Image.Resampling.LANCZOS).save(HERE / "installer-sidebar.bmp")

header = Image.new("RGB", (150 * SCALE, 57 * SCALE), "white")
paste_logo(header, 11, 12, 31)
draw = ImageDraw.Draw(header)
draw.text((50 * SCALE, 14 * SCALE), "Suri", font=font(15, True), fill=(10, 35, 75))
draw.text((79 * SCALE, 14 * SCALE), "Rent", font=font(15, True), fill=(255, 91, 0))
draw.text((50 * SCALE, 36 * SCALE), "WINDOWS APP", font=font(7, True), fill=(104, 119, 138))
header.resize((150, 57), Image.Resampling.LANCZOS).save(HERE / "installer-header.bmp")

logo.save(HERE / "surirent.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
