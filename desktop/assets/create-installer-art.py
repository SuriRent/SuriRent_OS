"""Regenerate the NSIS artwork from the supplied SuriRent icon (Pillow required)."""

from pathlib import Path
import argparse
from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = Path(__file__).resolve().parent
SCALE = 4
REGULAR = r"C:\Windows\Fonts\segoeui.ttf"
BOLD = r"C:\Windows\Fonts\segoeuib.ttf"


def transparent_logo(source):
    source = source.convert("RGBA")
    width, height = source.size
    pixels = source.load()
    regions = Image.new("L", source.size)
    regions.putdata([
        0 if pixels[x, y][0] - pixels[x, y][2] >= 30 and pixels[x, y][0] > pixels[x, y][1] else 255
        for y in range(height) for x in range(width)
    ])
    for corner in ((0, 0), (width - 1, 0), (0, height - 1), (width - 1, height - 1)):
        if regions.getpixel(corner) == 255:
            ImageDraw.floodfill(regions, corner, 128)

    outside = regions.point(lambda value: 255 if value == 128 else 0)
    near_outside = outside.filter(ImageFilter.MaxFilter(5)).load()
    near_inside = outside.point(lambda value: 255 - value).filter(ImageFilter.MaxFilter(5)).load()
    exterior = outside.load()
    result = source.copy()
    output = result.load()
    for y in range(height):
        for x in range(width):
            if exterior[x, y] and not near_inside[x, y]:
                output[x, y] = (0, 0, 0, 0)
            elif near_outside[x, y]:
                r, g, b, _ = pixels[x, y]
                saturation = max(
                    pixels[nx, ny][0] - pixels[nx, ny][2]
                    for ny in range(max(0, y - 2), min(height, y + 3))
                    for nx in range(max(0, x - 2), min(width, x + 3))
                )
                alpha = max(0, min(255, round(255 * (r - b - 3) / max(1, saturation - 3))))
                if alpha == 0:
                    output[x, y] = (0, 0, 0, 0)
                elif alpha < 255:
                    color = tuple(max(0, min(255, round(255 - (255 - channel) * 255 / alpha)))
                                  for channel in (r, g, b))
                    output[x, y] = (*color, alpha)
    return result


def font(size, bold=False):
    return ImageFont.truetype(BOLD if bold else REGULAR, size * SCALE)


def draw_gradient(image, top, bottom):
    draw = ImageDraw.Draw(image)
    for y in range(image.height):
        ratio = y / (image.height - 1)
        color = tuple(round(a + (b - a) * ratio) for a, b in zip(top, bottom))
        draw.line((0, y, image.width, y), fill=color)


def paste_logo(image, logo, x, y, size):
    mark = logo.resize((size * SCALE, size * SCALE), Image.Resampling.LANCZOS)
    image.paste(mark, (x * SCALE, y * SCALE), mark)


def orange_logo_background(logo):
    result = logo.copy()
    pixels = result.load()
    low, high = result.width // 8, result.width * 7 // 8
    source = logo.load()
    corners = [source[x, y] for y in (low, high) for x in (low, high)]
    # Rebuild the orange background so no antialiased house outline remains.
    for y in range(result.height):
        vertical = (y - low) / (high - low)
        for x in range(result.width):
            horizontal = (x - low) / (high - low)
            top = [a + (b - a) * horizontal for a, b in zip(corners[0][:3], corners[1][:3])]
            bottom = [a + (b - a) * horizontal for a, b in zip(corners[2][:3], corners[3][:3])]
            color = tuple(max(0, min(255, round(a + (b - a) * vertical))) for a, b in zip(top, bottom))
            pixels[x, y] = (*color, pixels[x, y][3])
    return result


def tenant_logo(logo):
    result = orange_logo_background(logo)
    draw = ImageDraw.Draw(result)
    size = result.width
    draw.ellipse(tuple(round(value * size) for value in (0.375, 0.17, 0.625, 0.42)), fill="white")
    draw.ellipse(tuple(round(value * size) for value in (0.235, 0.49, 0.765, 0.86)), fill="white")
    draw.rounded_rectangle(tuple(round(value * size) for value in (0.235, 0.65, 0.765, 0.85)),
                           radius=round(size * 0.045), fill="white")
    return result


def customer_display_logo(logo):
    result = orange_logo_background(logo)
    draw = ImageDraw.Draw(result)
    size = result.width

    def box(values):
        return tuple(round(value * size) for value in values)

    draw.rounded_rectangle(box((0.17, 0.22, 0.83, 0.69)),
                           radius=round(size * 0.05), outline="white", width=round(size * 0.04))
    draw.ellipse(box((0.435, 0.31, 0.565, 0.44)), fill="white")
    draw.rounded_rectangle(box((0.35, 0.47, 0.65, 0.59)),
                           radius=round(size * 0.05), fill="white")
    draw.rectangle(box((0.465, 0.68, 0.535, 0.80)), fill="white")
    draw.rounded_rectangle(box((0.35, 0.79, 0.65, 0.84)),
                           radius=round(size * 0.025), fill="white")
    return result


def pos_connector_logo(logo):
    result = orange_logo_background(logo)
    draw = ImageDraw.Draw(result)
    size = result.width

    def box(values):
        return tuple(round(value * size) for value in values)

    draw.rounded_rectangle(box((0.27, 0.21, 0.73, 0.85)),
                           radius=round(size * 0.065), outline="white", width=round(size * 0.045))
    draw.rounded_rectangle(box((0.34, 0.29, 0.66, 0.43)),
                           radius=round(size * 0.02), outline="white", width=round(size * 0.03))
    for y in (0.53, 0.64):
        for x in (0.38, 0.50, 0.62):
            draw.ellipse(box((x - 0.035, y - 0.035, x + 0.035, y + 0.035)), fill="white")
    draw.rounded_rectangle(box((0.39, 0.75, 0.61, 0.79)),
                           radius=round(size * 0.02), fill="white")
    return result


def save_icon(logo, name):
    sizes = [16, 24, 32, 48, 64, 128, 256]
    frames = []
    for size in sizes:
        frame = logo.resize((size, size), Image.Resampling.LANCZOS)
        frame.putalpha(frame.getchannel("A").point(lambda alpha: 0 if alpha <= 4 else alpha))
        frames.append(frame)
    logo.save(HERE / name, sizes=[(size, size) for size in sizes], append_images=frames)


def main():
    parser = argparse.ArgumentParser()
    variants = parser.add_mutually_exclusive_group()
    variants.add_argument("--tenant", action="store_true")
    variants.add_argument("--customer-display", action="store_true")
    variants.add_argument("--pos-connector", action="store_true")
    variants.add_argument("--pos-bridge", action="store_true")
    args = parser.parse_args()
    logo = transparent_logo(Image.open(HERE / "surirent-logo.png"))
    if args.pos_connector:
        logo = pos_connector_logo(logo)
        logo.save(HERE / "pos-connector-logo.png")
        save_icon(logo, "pos-connector.ico")
        return
    if args.pos_bridge:
        logo = pos_connector_logo(logo)
    if args.tenant:
        logo = tenant_logo(logo)
        logo.save(HERE / "tenant-logo.png")
    if args.customer_display:
        logo = customer_display_logo(logo)
        logo.save(HERE / "customer-display-logo.png")
    prefix = "pos-bridge-" if args.pos_bridge else "customer-display-" if args.customer_display else "tenant-" if args.tenant else ""
    sidebar = Image.new("RGB", (164 * SCALE, 314 * SCALE))
    draw_gradient(sidebar, (8, 29, 66), (15, 54, 100))
    draw = ImageDraw.Draw(sidebar)
    draw.ellipse((-76 * SCALE, 231 * SCALE, 222 * SCALE, 460 * SCALE), fill=(255, 91, 0))
    draw.ellipse((64 * SCALE, 251 * SCALE, 245 * SCALE, 425 * SCALE), fill=(255, 126, 35))
    paste_logo(sidebar, logo, 20, 29, 54)
    draw.text((20 * SCALE, 101 * SCALE), "SuriRent", font=font(23, True), fill="white")
    draw.rounded_rectangle((20 * SCALE, 143 * SCALE, 52 * SCALE, 146 * SCALE), radius=2 * SCALE, fill=(255, 111, 21))
    subtitle = "Huurderskiosk.\nBetalen en beheren." if args.tenant else "Slim huurbeheer.\nMeer controle."
    if args.pos_bridge:
        subtitle = "POS Koppeling.\nPinbetalingen via PAX."
    if args.customer_display:
        subtitle = "Klantenscherm.\nDuidelijk en direct."
    draw.text((20 * SCALE, 159 * SCALE), subtitle, font=font(11), fill=(222, 232, 244), spacing=5 * SCALE)
    sidebar.resize((164, 314), Image.Resampling.LANCZOS).save(HERE / f"{prefix}installer-sidebar.bmp")

    header = Image.new("RGB", (150 * SCALE, 57 * SCALE), "white")
    paste_logo(header, logo, 11, 12, 31)
    draw = ImageDraw.Draw(header)
    draw.text((50 * SCALE, 14 * SCALE), "Suri", font=font(15, True), fill=(10, 35, 75))
    draw.text((79 * SCALE, 14 * SCALE), "Rent", font=font(15, True), fill=(255, 91, 0))
    label = "POS KOPPELING" if args.pos_bridge else "KLANTENSCHERM" if args.customer_display else "HUURDERSKIOSK" if args.tenant else "WINDOWS APP"
    draw.text((50 * SCALE, 36 * SCALE), label, font=font(7, True), fill=(104, 119, 138))
    header.resize((150, 57), Image.Resampling.LANCZOS).save(HERE / f"{prefix}installer-header.bmp")

    if args.pos_bridge:
        return
    icon_name = "customer-display.ico" if args.customer_display else "tenant.ico" if args.tenant else "surirent.ico"
    save_icon(logo, icon_name)


if __name__ == "__main__":
    main()
