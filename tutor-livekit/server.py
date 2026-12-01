"""Token + static server for Setup C (port 5174). Hands the browser a LiveKit token for a fresh room per session."""
import os
import pathlib
import uuid

from aiohttp import web
from dotenv import load_dotenv
from livekit import api

ROOT = pathlib.Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")
HERE = pathlib.Path(__file__).resolve().parent


async def token(_req):
    room = f"tutor-{uuid.uuid4().hex[:8]}"
    jwt = (api.AccessToken(os.environ["LIVEKIT_API_KEY"], os.environ["LIVEKIT_API_SECRET"])
           .with_identity("student").with_grants(api.VideoGrants(room_join=True, room=room)).to_jwt())
    return web.json_response({"url": os.environ.get("LIVEKIT_URL", "ws://localhost:7880"), "token": jwt, "room": room})


async def index(_req):
    return web.FileResponse(HERE / "web" / "index.html")


app = web.Application()
app.router.add_get("/token", token)
app.router.add_get("/", index)
app.router.add_static("/deck/", ROOT / "web" / "deck")
app.router.add_static("/shared/", ROOT / "shared")
app.router.add_static("/", HERE / "web")

if __name__ == "__main__":
    web.run_app(app, port=int(os.environ.get("PORT", 5174)))
