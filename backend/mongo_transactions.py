"""MongoDB transaction capability check."""


async def transactions_available(db):
    hello = await db.client.admin.command("hello")
    wire_version = hello.get("maxWireVersion", 0)
    if "logicalSessionTimeoutMinutes" not in hello:
        return False
    return bool((hello.get("setName") and wire_version >= 7)
                or (hello.get("msg") == "isdbgrid" and wire_version >= 8))
