#!/usr/bin/env python3
"""Interactive Canvas mobile OAuth bootstrap without collecting user credentials."""

import json
import os
import secrets
import stat
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

MOBILE_VERIFY_URL = "https://sso.canvaslms.com/api/v1/mobile_verify.json"
MOBILE_USER_AGENT = "candroid/8.6.1 (289)"
REDIRECT_URI = "https://sso.canvaslms.com/canvas/login"


def request_json(url, *, data=None, headers=None):
    request = urllib.request.Request(url, data=data, headers=headers or {})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def secure_write(path: Path, payload):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path.parent, 0o700)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.chmod(temporary, stat.S_IRUSR | stat.S_IWUSR)
    temporary.replace(path)


def store_dir():
    return Path(os.environ.get("CANVAS_TOKEN_STORE_DIR", Path.home() / ".canvas-mcp"))


def start(domain):
    query = urllib.parse.urlencode({"domain": domain, "user_agent": MOBILE_USER_AGENT})
    credentials = request_json(
        f"{MOBILE_VERIFY_URL}?{query}", headers={"User-Agent": MOBILE_USER_AGENT}
    )
    state = secrets.token_urlsafe(32)
    pending = {
        "canvas_domain": domain,
        "client_id": str(credentials["client_id"]),
        "client_secret": credentials["client_secret"],
        "state": state,
    }
    secure_write(store_dir() / "oauth-pending.json", pending)
    auth_query = urllib.parse.urlencode({
        "client_id": pending["client_id"],
        "response_type": "code",
        "mobile": "1",
        "purpose": "Executor Canvas MCP",
        "redirect_uri": REDIRECT_URI,
        "authentication_provider": "saml",
        "state": state,
    })
    print(f"https://{domain}/login/oauth2/auth?{auth_query}")


def exchange():
    callback_url = sys.stdin.readline().strip()
    if not callback_url:
        raise SystemExit("Expected the OAuth callback URL on stdin")
    params = urllib.parse.parse_qs(urllib.parse.urlparse(callback_url).query)
    pending_path = store_dir() / "oauth-pending.json"
    pending = json.loads(pending_path.read_text(encoding="utf-8"))
    if not secrets.compare_digest(params.get("state", [""])[0], pending["state"]):
        raise SystemExit("OAuth state mismatch")
    code = params.get("code", [""])[0]
    if not code:
        raise SystemExit("OAuth callback did not contain a code")
    body = urllib.parse.urlencode({
        "client_id": pending["client_id"],
        "client_secret": pending["client_secret"],
        "code": code,
    }).encode()
    tokens = request_json(
        f"https://{pending['canvas_domain']}/login/oauth2/token",
        data=body,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    now = datetime.now(timezone.utc).isoformat()
    secure_write(store_dir() / "tokens.json", {
        "canvas_domain": pending["canvas_domain"],
        "access_token": tokens["access_token"],
        "refresh_token": tokens["refresh_token"],
        "client_id": pending["client_id"],
        "client_secret": pending["client_secret"],
        "obtained_at": now,
        "last_refreshed_at": now,
        "user": tokens.get("user", {}),
    })
    pending_path.unlink(missing_ok=True)
    print("Canvas OAuth tokens stored successfully.")


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in {"start", "exchange"}:
        raise SystemExit("Usage: manual_mobile_oauth.py start DOMAIN | exchange")
    if sys.argv[1] == "start":
        if len(sys.argv) != 3:
            raise SystemExit("Usage: manual_mobile_oauth.py start DOMAIN")
        start(sys.argv[2])
    else:
        exchange()


if __name__ == "__main__":
    main()
