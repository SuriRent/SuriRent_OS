import importlib.util
from pathlib import Path

from PIL import Image


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("installer_art", HERE / "create-installer-art.py")
installer_art = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer_art)


def test_logo_has_transparent_corners_and_preserves_house():
    source = Image.open(HERE / "surirent-logo.png").convert("RGBA")
    logo = installer_art.transparent_logo(source)
    for xy in ((0, 0), (511, 0), (0, 511), (511, 511)):
        assert logo.getpixel(xy)[3] == 0
    for xy in ((255, 200), (100, 255), (255, 400)):
        assert logo.getpixel(xy) == source.getpixel(xy)


def test_windows_icon_has_transparent_corners_at_every_size():
    icon = Image.open(HERE / "surirent.ico")
    assert icon.info["sizes"] == {(size, size) for size in (16, 24, 32, 48, 64, 128, 256)}
    for width, height in icon.info["sizes"]:
        icon.size = (width, height)
        frame = icon.convert("RGBA")
        for xy in ((0, 0), (width - 1, 0), (0, height - 1), (width - 1, height - 1)):
            assert frame.getpixel(xy)[3] == 0
        assert frame.getpixel((width // 2, height // 2))[3] == 255


def test_customer_display_logo_replaces_house_with_monitor_and_preserves_transparency():
    source = installer_art.transparent_logo(Image.open(HERE / "surirent-logo.png"))
    logo = installer_art.customer_display_logo(source)
    assert logo.getchannel("A").tobytes() == source.getchannel("A").tobytes()
    assert logo.getpixel((256, 128))[:3] == (255, 255, 255)
    assert logo.getpixel((256, 190))[:3] == (255, 255, 255)
    assert logo.getpixel((256, 390))[:3] == (255, 255, 255)
    r, g, b, alpha = logo.getpixel((256, 232))
    assert r > g > b
    assert alpha == 255


def test_customer_display_icon_keeps_monitor_visible_at_every_windows_size():
    icon = Image.open(HERE / "customer-display.ico")
    assert icon.info["sizes"] == {(size, size) for size in (16, 24, 32, 48, 64, 128, 256)}
    for width, height in icon.info["sizes"]:
        icon.size = (width, height)
        frame = icon.convert("RGBA")
        assert frame.getpixel((0, 0))[3] == 0
        assert frame.getpixel((width - 1, height - 1))[3] == 0
        stroke = [
            frame.getpixel((width // 2, y))
            for y in range(round(height * 0.20), round(height * 0.28) + 1)
        ]
        assert max(min(r, g, b) for r, g, b, _ in stroke) > 100
        assert all(alpha == 255 for _, _, _, alpha in stroke)


def test_pos_connector_icon_retains_kiosk_colors_with_a_distinct_terminal():
    source = installer_art.transparent_logo(Image.open(HERE / "surirent-logo.png"))
    logo = installer_art.pos_connector_logo(source)
    assert logo.getchannel("A").tobytes() == source.getchannel("A").tobytes()
    assert logo.getpixel((256, 150))[:3] == (255, 255, 255)
    assert logo.getpixel((195, 271))[:3] == (255, 255, 255)
    r, g, b, alpha = logo.getpixel((256, 225))
    assert r > g > b and alpha == 255

    icon = Image.open(HERE / "pos-connector.ico")
    assert icon.info["sizes"] == {(size, size) for size in (16, 24, 32, 48, 64, 128, 256)}
    for width, height in icon.info["sizes"]:
        icon.size = (width, height)
        frame = icon.convert("RGBA")
        assert frame.getpixel((0, 0))[3] == 0
        assert frame.getpixel((width - 1, height - 1))[3] == 0
        assert max(min(*frame.getpixel((width // 2, y))[:3])
                   for y in range(round(height * 0.19), round(height * 0.27) + 1)) > 100
