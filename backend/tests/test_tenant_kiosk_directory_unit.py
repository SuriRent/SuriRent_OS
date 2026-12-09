import ast
import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import Mock

from fastapi import HTTPException


def test_directory_omits_tenant_photos_but_keeps_apartment_selection():
    source = Path(__file__).resolve().parents[1] / "server.py"
    node = next(
        node for node in ast.parse(source.read_text(encoding="utf-8")).body
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "tenant_portal_directory"
    )
    node.decorator_list = []

    class Cursor:
        def __init__(self, items):
            self.items = items

        async def to_list(self, length):
            return self.items

    tenants = Mock(return_value=Cursor([
        {"id": "tenant-1", "name": "Huurder", "apartment_id": "apt-1", "avatar_url": "/private.jpg"},
    ]))
    apartments = Mock(return_value=Cursor([{"id": "apt-1", "number": "1A"}]))
    namespace = {
        "Optional": Optional, "HTTPException": HTTPException,
        "db": SimpleNamespace(
            tenants=SimpleNamespace(find=tenants),
            apartments=SimpleNamespace(find=apartments),
        ),
    }
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(source), "exec"), namespace)

    result = asyncio.run(namespace["tenant_portal_directory"](company_id="company-1"))
    assert result == {"tenants": [{"id": "tenant-1", "name": "Huurder", "apartment": "1A"}]}
    assert "avatar_url" not in tenants.call_args.args[1]
