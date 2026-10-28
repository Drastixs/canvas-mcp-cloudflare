#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["mcp>=2,<3", "requests", "lz4", "pymupdf", "html2text"]
# ///
"""MCP server for the University of Manchester video portal (video.manchester.ac.uk lecture recordings).

Logs in with the Shibboleth credentials in ~/.config/uom-video/credentials.env and saves
recordings into the canvas-kb archive (~/Documents/Uni/canvas/courses/<course>/videos/).
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import canvas_kb as kb  # noqa: E402
from mcp.server.mcpserver import MCPServer  # noqa: E402

mcp = MCPServer("uom-video")
_session = None


def session():
    global _session
    if _session is None or not kb._portal_ok(_session):
        _session = kb.portal_session()
    return _session


def _match(recs, ref):
    """Find recordings by portal URL, uuid, or case-insensitive title substring."""
    ref = ref.strip()
    uuid = re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", ref)
    if uuid:
        return [v for v in recs if v["uuid"] == uuid.group(0)]
    return [v for v in recs if ref.lower() in v["title"].lower()]


def _summary(v, state):
    meta = state.get(v["uuid"], {})
    return {"title": v["title"], "date": v["date"], "course": v["code"], "creator": v.get("creator") or None,
            "url": kb.PORTAL + v["path"], "downloaded": bool(meta.get("mp4")),
            "path": meta.get("stem", "") + ".mp4" if meta.get("mp4") else None}


@mcp.tool()
def list_videos(course: str = "", query: str = "", limit: int = 50) -> list[dict]:
    """List lecture recordings on the video portal, newest first.

    course: course code filter, e.g. "COMP26120" (substring match).
    query: title substring filter.
    Each item says whether it is already downloaded and where.
    """
    state = kb.load_state("videos")
    recs = kb.list_recordings(session())
    recs = [v for v in recs if course.upper().replace(" ", "") in v["code"]
            and query.lower() in v["title"].lower()]
    return [_summary(v, state) for v in recs[:limit]]


@mcp.tool()
def download_video(ref: str, captions_only: bool = False) -> list[dict]:
    """Download one or more recordings (mp4 + captions) into the local archive.

    ref: portal URL, recording uuid, or a title substring (e.g. "COMP23311 W3 L2").
    A title substring matching several recordings downloads all of them (max 10).
    Returns metadata including the local file path.
    """
    s = session()
    hits = _match(kb.list_recordings(s), ref)
    if not hits:
        raise ValueError(f"No recording matches {ref!r}; use list_videos to find one.")
    if len(hits) > 10:
        raise ValueError(f"{len(hits)} recordings match {ref!r}; be more specific.")
    out = []
    for v in hits:
        meta = kb.fetch_recording(s, v, mp4=not captions_only)
        out.append({**meta, "mp4_path": meta["stem"] + ".mp4" if meta["mp4"] else None,
                    "captions_path": meta["stem"] + ".vtt" if meta["captions"] else None})
    return out


@mcp.tool()
def sync_videos(captions_only: bool = False, reindex: bool = True) -> dict:
    """Download every new recording for the archived Year 2 modules, then refresh the search index."""
    before = set(kb.load_state("videos"))

    class Args:
        no_mp4 = captions_only

    kb.videos(Args)
    new = [m["title"] for k, m in kb.load_state("videos").items() if k not in before]
    if reindex and new:
        kb.extract(None)
        kb.index(None)
    return {"new_recordings": new, "reindexed": bool(reindex and new)}


@mcp.tool()
def get_transcript(ref: str) -> str:
    """Return the timestamped transcript of a recording (portal URL, uuid, or title substring).

    Fetches captions first if they are not in the archive yet.
    """
    s = session()
    hits = _match(kb.list_recordings(s), ref)
    if len(hits) != 1:
        raise ValueError(f"{len(hits)} recordings match {ref!r}; need exactly one.")
    meta = kb.load_state("videos").get(hits[0]["uuid"]) or kb.fetch_recording(s, hits[0], mp4=False)
    vtt = Path(meta["stem"] + ".vtt")
    if not vtt.exists():
        meta = kb.fetch_recording(s, hits[0], mp4=False)
    if not vtt.exists():
        return "No captions available for this recording."
    return f"# {meta['title']} ({meta['date']})\n" + kb.vtt_to_md(vtt.read_text(errors="replace"), meta["url"])


def serve_http():
    """Streamable-HTTP mode for the home lab: bearer-token auth, stateless sessions."""
    import hmac
    import os

    import uvicorn

    token = os.environ["MCP_BEARER_TOKEN"]
    app = mcp.streamable_http_app(stateless_http=True, json_response=True, host="0.0.0.0")

    async def auth(scope, receive, send):
        if scope["type"] == "http":
            got = dict(scope["headers"]).get(b"authorization", b"").decode()
            if not hmac.compare_digest(got, f"Bearer {token}"):
                await send({"type": "http.response.start", "status": 401,
                            "headers": [(b"content-type", b"text/plain")]})
                await send({"type": "http.response.body", "body": b"unauthorized"})
                return
        await app(scope, receive, send)

    uvicorn.run(auth, host=os.environ.get("MCP_HTTP_HOST", "0.0.0.0"),
                port=int(os.environ.get("MCP_HTTP_PORT", "3001")), log_level="info")


if __name__ == "__main__":
    import os

    if os.environ.get("MCP_TRANSPORT") == "streamable-http":
        serve_http()
    else:
        mcp.run()
