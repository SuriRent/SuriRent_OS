"""Isolated local POS simulation; never use as a deployed server."""
import os
import secrets
from contextlib import asynccontextmanager
from pathlib import Path

os.environ["MONGO_URL"] = "mongodb://127.0.0.1:27150"
os.environ["DB_NAME"] = "surirent_pos_local_lab"
os.environ["JWT_SECRET"] = secrets.token_urlsafe(32)
os.environ["ENABLE_POS_CONNECTOR"] = "1"
os.environ["POS_CONNECTOR_COMPANY_ID"] = "fictief-proefbedrijf"

from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from motor.motor_asyncio import AsyncIOMotorClient
import server

PORT = 18033
ORIGIN = f"http://127.0.0.1:{PORT}"
TOKEN = secrets.token_urlsafe(32)
DESKTOP = Path(__file__).resolve().parent.parent / "desktop"


@asynccontextmanager
async def lifespan(_app):
    client = AsyncIOMotorClient("mongodb://127.0.0.1:27150", directConnection=True, serverSelectionTimeoutMS=3000)
    try:
        await client.admin.command("ping")
        server.db = client["surirent_pos_local_lab"]
        yield
    finally:
        client.close()


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)


@app.middleware("http")
async def local_only(request: Request, call_next):
    if request.headers.get("host") != f"127.0.0.1:{PORT}":
        return JSONResponse({"detail": "Ongeldige host."}, status_code=403)
    origin = request.headers.get("origin")
    if origin and origin != ORIGIN:
        return JSONResponse({"detail": "Ongeldige oorsprong."}, status_code=403)
    if request.url.path.startswith("/api/settings/"):
        if not secrets.compare_digest(request.headers.get("x-pos-lab-token", ""), TOKEN):
            return JSONResponse({"detail": "Ongeldige proefsessie."}, status_code=403)
        if request.method != "GET" and origin != ORIGIN:
            return JSONResponse({"detail": "Ongeldige oorsprong."}, status_code=403)
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Content-Security-Policy"] = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'"
    return response


@app.get("/")
async def page():
    html = (DESKTOP / "pos-local-lab.html").read_text(encoding="utf-8")
    return HTMLResponse(html.replace("__LAB_TOKEN__", TOKEN))


@app.get("/lab.js")
async def javascript():
    return FileResponse(DESKTOP / "pos-local-lab.js", media_type="text/javascript")


@app.get("/lab.css")
async def stylesheet():
    return FileResponse(DESKTOP / "pos-local-lab.css", media_type="text/css")


app.dependency_overrides[server.get_current_user] = lambda: {
    "id": "fictieve-beheerder", "active_company_id": "fictief-proefbedrijf", "role": "admin",
}

routes = APIRouter()
for route in server.app.routes:
    if route.path.startswith(("/api/settings/pos-connectors", "/api/pos-connectors/")):
        routes.routes.append(route)
app.include_router(routes)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=PORT, access_log=False)
