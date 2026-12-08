import ast
import json
import struct
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


def test_kiosk_manifests_use_the_new_icons_without_changing_other_app_icons():
    source = ast.parse((ROOT / "backend" / "server.py").read_text(encoding="utf-8"))
    assignment = next(node for node in source.body
                      if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name)
                      and node.target.id == "_PWA_ROLE_MANIFEST")
    manifests = ast.literal_eval(assignment.value)
    static = json.loads((ROOT / "frontend" / "public" / "manifest-kiosk.json").read_text(encoding="utf-8"))
    assert static["icons"] == manifests["kiosk"]["icons"]
    for icon in static["icons"]:
        size = int(icon["sizes"].split("x")[0])
        assert icon["src"] == f"/kiosk-icons/kioskapp-{size}.png"
        image = (ROOT / "frontend" / "public" / icon["src"].lstrip("/")).read_bytes()
        assert image[:8] == b"\x89PNG\r\n\x1a\n"
        assert struct.unpack(">II", image[16:24]) == (size, size)
    for role in ("beheer", "huurder", "superadmin"):
        assert all("kioskapp-" not in icon["src"] for icon in manifests[role]["icons"])
