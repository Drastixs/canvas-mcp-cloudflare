#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["requests", "lz4", "pymupdf", "html2text"]
# ///
"""Local Canvas archive: mirror every course + lecture recording, extract text, search it.

  canvas-kb sync [--course ID]     mirror Canvas files/pages/assignments/announcements/discussions
  canvas-kb videos [--no-mp4]      mirror video.manchester.ac.uk lecture recordings (+captions)
  canvas-kb extract                build text/ (PDF pages, slides, captions, code) for search
  canvas-kb index                  rebuild the SQLite FTS5 index
  canvas-kb search "query" [-n N] [-c COURSE]   ranked hits with file + page/timestamp
  canvas-kb all                    sync + videos + extract + index

Canvas auth reuses the MCP server's OAuth tokens (~/.canvas-mcp/tokens.json).
Video portal auth reuses your logged-in Firefox session (log in at video.manchester.ac.uk).
"""
import argparse, glob, json, os, re, shutil, sqlite3, subprocess, sys, tempfile, time
from pathlib import Path

import requests

ROOT = Path(os.environ.get("CANVAS_KB_ROOT", "~/Documents/Uni/canvas")).expanduser()
TOKENS = Path(os.environ.get("CANVAS_TOKEN_STORE_DIR", "~/.canvas-mcp")).expanduser() / "tokens.json"
PORTAL = "https://video.manchester.ac.uk"
STATE = ROOT / ".state"
TEXT_EXT = {".txt", ".md", ".java", ".py", ".c", ".h", ".cpp", ".hs", ".ml", ".m", ".sql", ".tex",
            ".csv", ".js", ".ts", ".rs", ".go", ".sh", ".pl", ".pro", ".lp", ".json", ".xml", ".html"}
OFFICE_EXT = {".pptx", ".ppt", ".docx", ".doc", ".odp", ".odt", ".xlsx", ".rtf"}


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def safe(name, limit=120):
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", str(name)).strip(" .")
    return (name or "untitled")[:limit]


def load_state(name):
    p = STATE / f"{name}.json"
    return json.loads(p.read_text()) if p.exists() else {}


def save_state(name, data):
    STATE.mkdir(parents=True, exist_ok=True)
    tmp = STATE / f"{name}.json.tmp"
    tmp.write_text(json.dumps(data, indent=1))
    tmp.replace(STATE / f"{name}.json")


# ---------------------------------------------------------------- Canvas API
class Canvas:
    def __init__(self):
        t = json.loads(TOKENS.read_text())
        self.t, self.base = t, f"https://{t['canvas_domain']}"
        self.s = requests.Session()
        self.s.headers["Authorization"] = f"Bearer {t['access_token']}"

    def refresh(self):
        r = requests.post(f"{self.base}/login/oauth2/token", data=dict(
            grant_type="refresh_token", client_id=self.t["client_id"],
            client_secret=self.t["client_secret"], refresh_token=self.t["refresh_token"]), timeout=30)
        r.raise_for_status()
        self.s.headers["Authorization"] = f"Bearer {r.json()['access_token']}"

    def req(self, url, **kw):
        for attempt in range(4):
            r = self.s.get(url, timeout=60, **kw)
            if r.status_code == 401 and attempt == 0:
                self.refresh(); continue
            if r.status_code in (403,) and "Rate Limit" in r.text or r.status_code >= 500:
                time.sleep(2 ** attempt); continue
            return r
        return r

    def get(self, path, **params):
        """GET one object, or every page of a list. Returns None on 401/403/404."""
        url = path if path.startswith("http") else f"{self.base}/api/v1/{path.lstrip('/')}"
        params.setdefault("per_page", 100)
        out, first = [], True
        while url:
            r = self.req(url, params=params if first else None)
            first = False
            if r.status_code in (401, 403, 404):
                return None
            r.raise_for_status()
            data = r.json()
            if not isinstance(data, list):
                return data
            out += data
            url = r.links.get("next", {}).get("url")
        return out


def course_dir(c):
    code = re.sub(r"\s+", "", c.get("course_code") or str(c["id"]))
    name = re.sub(r"\s*\d{4}/\d{2}.*$", "", c.get("name") or "")
    name = re.sub(rf"^{re.escape(c.get('course_code') or '')}\s*", "", name).strip()
    return ROOT / "courses" / safe(f"{code} {name}".strip())


def html_to_md(html):
    import html2text
    h = html2text.HTML2Text(); h.body_width = 0; h.ignore_images = True
    return h.handle(html or "")


FILE_LINK = re.compile(r"/(?:courses/\d+/)?files/(\d+)")
VIDEO_LINK = re.compile(r"https?://video\.manchester\.ac\.uk/lectures/[0-9a-f]{32}/[0-9a-f-]{36}/?")


MODULE_CODE = re.compile(r"^[A-Z]{4}\d{5}$")  # real course units, e.g. COMP26120 (not PASS/careers/H&S)


def current_modules(courses):
    """Only academic modules from the latest academic year (e.g. '2026-27')."""
    years = [(c.get("term") or {}).get("name", "")[:7] for c in courses]
    latest = max((y for y in years if re.match(r"\d{4}-\d{2}", y)), default="")
    return [c for c in courses if MODULE_CODE.match(c.get("course_code") or "")
            and (c.get("term") or {}).get("name", "").startswith(latest)]


def sync(args):
    cv = Canvas()
    courses = cv.get("courses", **{"include[]": ["term", "syllabus_body"], "state[]": ["available", "completed"]}) or []
    if args.course:
        courses = [c for c in courses if str(c["id"]) in args.course]
    else:
        courses = current_modules(courses)
    fstate = load_state("files")
    index = []
    for c in courses:
        if "name" not in c:
            continue
        cid, cdir = c["id"], course_dir(c)
        log(f"== {cdir.name} ({cid})")
        cdir.mkdir(parents=True, exist_ok=True)
        links, file_ids, html_sources = set(), {}, []

        def note(md_path, title, html, url):
            md_path.parent.mkdir(parents=True, exist_ok=True)
            md_path.write_text(f"# {title}\n\nSource: {url}\n\n{html_to_md(html)}")
            html_sources.append(html or "")

        if c.get("syllabus_body"):
            note(cdir / "syllabus.md", "Syllabus", c["syllabus_body"], f"{cv.base}/courses/{cid}/assignments/syllabus")

        # modules: outline + page/file/assignment ids
        mods = cv.get(f"courses/{cid}/modules", **{"include[]": "items"}) or []
        outline, page_urls = [f"# {c['name']} — modules\n"], {}
        for m in mods:
            items = m.get("items") or cv.get(f"courses/{cid}/modules/{m['id']}/items") or []
            outline.append(f"\n## {m['name']}\n")
            for it in items:
                ext = it.get("external_url") or it.get("html_url") or ""
                outline.append(f"- [{it['type']}] {it.get('title')}  {ext}")
                if it["type"] == "Page":
                    page_urls[it["page_url"]] = m["name"]
                elif it["type"] == "File":
                    file_ids.setdefault(it["content_id"], m["name"])
                elif it["type"] in ("ExternalUrl", "ExternalTool"):
                    links.add(ext)
        (cdir / "modules.md").write_text("\n".join(outline) + "\n")

        # pages (module pages + full list if the Pages tab is visible)
        for p in cv.get(f"courses/{cid}/pages") or []:
            page_urls.setdefault(p["url"], "")
        for slug, mod in page_urls.items():
            p = cv.get(f"courses/{cid}/pages/{slug}")
            if p:
                sub = safe(mod) if mod else "_other"
                note(cdir / "pages" / sub / f"{safe(p['title'])}.md", p["title"], p.get("body"), p.get("html_url"))

        for a in cv.get(f"courses/{cid}/assignments") or []:
            extra = f"<p>Due: {a.get('due_at')} · Points: {a.get('points_possible')}</p>"
            note(cdir / "assignments" / f"{safe(a['name'])}.md", a["name"], extra + (a.get("description") or ""), a.get("html_url"))

        for a in cv.get("announcements", **{"context_codes[]": f"course_{cid}", "start_date": "2015-01-01"}) or []:
            note(cdir / "announcements" / f"{(a.get('posted_at') or '')[:10]} {safe(a['title'], 80)}.md",
                 a["title"], a.get("message"), a.get("html_url"))

        for d in cv.get(f"courses/{cid}/discussion_topics") or []:
            note(cdir / "discussions" / f"{safe(d['title'])}.md", d["title"], d.get("message"), d.get("html_url"))

        # files: everything listable, plus anything linked from content
        folders = {f["id"]: f["full_name"] for f in (cv.get(f"courses/{cid}/folders") or [])}
        listed = cv.get(f"courses/{cid}/files") or []
        for html in html_sources:
            for fid in FILE_LINK.findall(html):
                file_ids.setdefault(int(fid), "")
            links.update(re.findall(r'href="(https?://[^"]+)"', html))
            links.update(VIDEO_LINK.findall(html))
        metas = {f["id"]: f for f in listed}
        for fid in file_ids:
            if fid not in metas:
                f = cv.get(f"courses/{cid}/files/{fid}") or cv.get(f"files/{fid}")
                if f:
                    metas[fid] = f
        for fid, f in metas.items():
            if not f.get("url"):
                continue  # locked / hidden
            folder = folders.get(f.get("folder_id"), "")
            folder = re.sub(r"^course files/?", "", folder)
            sub = folder or safe(file_ids.get(fid) or "")
            dest = cdir / "files" / Path(*[safe(x) for x in sub.split("/") if x]) / safe(f["display_name"], 150)
            key = str(fid)
            prev = fstate.get(key)
            if prev and prev["updated_at"] == f.get("updated_at") and Path(prev["path"]).exists():
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            r = cv.s.get(f["url"], timeout=300, stream=True)
            if r.status_code != 200:
                log(f"   ! {f['display_name']}: HTTP {r.status_code}")
                continue
            tmp = dest.with_suffix(dest.suffix + ".part")
            with open(tmp, "wb") as fh:
                for chunk in r.iter_content(1 << 20):
                    fh.write(chunk)
            tmp.replace(dest)
            fstate[key] = {"path": str(dest), "updated_at": f.get("updated_at"), "course": cid}
            log(f"   + {dest.relative_to(cdir)}")
            save_state("files", fstate)

        links = sorted(l for l in links if l and "canvas.manchester.ac.uk" not in l)
        (cdir / "links.md").write_text("# External links\n\n" + "\n".join(f"- {l}" for l in links) + "\n")
        index.append({"id": cid, "code": c.get("course_code"), "name": c["name"],
                      "term": (c.get("term") or {}).get("name"), "dir": str(cdir.relative_to(ROOT))})
    if not args.course:
        (ROOT / "courses.json").write_text(json.dumps(index, indent=1))
    save_state("files", fstate)


# ---------------------------------------------------------------- video portal
def firefox_cookies(domain_suffix):
    """Cookies (persistent + session) for domain_suffix from the most recently used Firefox profile."""
    import lz4.block
    prof = os.environ.get("FF_PROFILE") or os.path.dirname(max(
        glob.glob(os.path.expanduser("~/.mozilla/firefox/*/cookies.sqlite")), key=os.path.getmtime))
    jar = {}
    with tempfile.TemporaryDirectory() as td:
        for ext in ("", "-wal"):
            if os.path.exists(f"{prof}/cookies.sqlite{ext}"):
                shutil.copy(f"{prof}/cookies.sqlite{ext}", f"{td}/c.sqlite{ext}")
        for host, name, value in sqlite3.connect(f"{td}/c.sqlite").execute("select host,name,value from moz_cookies"):
            if host.lstrip(".").endswith(domain_suffix):
                jar[name] = value
    raw = open(f"{prof}/sessionstore-backups/recovery.jsonlz4", "rb").read()
    for c in json.loads(lz4.block.decompress(raw[8:])).get("cookies", []):
        if c.get("host", "").lstrip(".").endswith(domain_suffix):
            jar[c["name"]] = c.get("value", "")
    return jar


CREDS = Path(os.environ.get("UOM_CREDENTIALS", "~/.config/uom-video/credentials.env")).expanduser()
PORTAL_COOKIES = CREDS.parent / "cookies.json"
UA = "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0"


def _portal_ok(s):
    return s.get(f"{PORTAL}/lectures/", allow_redirects=False, timeout=30).status_code == 200


def _shib_login(s):
    """Walk the University Shibboleth (CAS) forms with UOM_USERNAME/UOM_PASSWORD. No MFA on this path."""
    import html as htmlmod
    from urllib.parse import urljoin
    env = dict(l.strip().split("=", 1) for l in CREDS.read_text().splitlines() if "=" in l and not l.startswith("#"))
    user, pw = env["UOM_USERNAME"].strip("'\""), env["UOM_PASSWORD"].strip("'\"")
    r = s.get(f"{PORTAL}/lectures/", timeout=30)
    for _ in range(6):
        if r.url.startswith(PORTAL) and r.status_code == 200:
            return True
        m = re.search(r'<form[^>]*action="([^"]*)"[^>]*>(.*?)</form>', r.text, re.S | re.I)
        if not m:
            break
        data = {}
        for tag in re.findall(r"<input[^>]*>", m.group(2), re.I):
            n, v = re.search(r'name="([^"]+)"', tag), re.search(r'value="([^"]*)"', tag)
            if n and not re.search(r'type="(checkbox|radio)"', tag, re.I):
                data[n.group(1)] = htmlmod.unescape(v.group(1)) if v else ""
        if "j_password" in data and data.get("j_username") == user:
            break  # password form came back again: bad credentials
        data.update({k: user for k in data if k == "j_username"})
        data.update({k: pw for k in data if k == "j_password"})
        if "shib_idp_ls_supported" in data:
            data["shib_idp_ls_supported"] = "false"
        data.setdefault("_eventId_proceed", "")
        r = s.post(urljoin(r.url, htmlmod.unescape(m.group(1))), data=data, timeout=30)
    return False


def portal_session():
    """Logged-in video portal session: cached cookies -> Shibboleth login with stored creds -> Firefox cookies."""
    s = requests.Session()
    s.headers["User-Agent"] = UA
    if PORTAL_COOKIES.exists():
        s.cookies.update(json.loads(PORTAL_COOKIES.read_text()))
        if _portal_ok(s):
            return s
        s.cookies.clear()
    if CREDS.exists() and _shib_login(s) and _portal_ok(s):
        PORTAL_COOKIES.write_text(json.dumps(requests.utils.dict_from_cookiejar(s.cookies)))
        PORTAL_COOKIES.chmod(0o600)
        return s
    try:
        s.cookies.update(firefox_cookies("video.manchester.ac.uk"))
        if _portal_ok(s):
            return s
    except Exception:
        pass
    raise RuntimeError(f"Video portal login failed: check {CREDS} (UOM_USERNAME/UOM_PASSWORD) "
                       "or log in at https://video.manchester.ac.uk/lectures in Firefox.")


def list_recordings(s):
    out, page = [], 1
    while True:
        r = s.get(f"{PORTAL}/weblounge-sites/manchester-videolounge/templates/video-list-page-json.jsp",
                  params=dict(subjects=",lecture_recording", listSkip=1, excludeunsecured="true",
                              pageNumber=page, pageSize=100), timeout=60)
        vids = r.json()["videos"]
        out += vids[1:]
        if len(out) >= vids[0]["itemsTotal"] or len(vids) <= 1:
            for v in out:
                v["uuid"] = v["path"].rstrip("/").split("/")[-1]
                v["code"] = recording_code(v["title"])
                v["date"] = recording_date(v["creationDate"])
            return out
        page += 1


def recording_code(title):
    m = re.match(r"\s*([A-Z]{3,5}\s?\d?[0-9A-Z]{3,6})", title)
    return re.sub(r"\s+", "", m.group(1)) if m else ""


def recording_date(created):
    return time.strftime("%Y-%m-%d", time.strptime(re.sub(r" [A-Z]{3,4} ", " ", created), "%a %b %d %H:%M:%S %Y"))


def video_course_dirs():
    """Course code -> archive dir. Without courses.json (server mode), UOM_VIDEO_COURSES=COMP1,COMP2 decides."""
    m = {}
    for code in filter(None, os.environ.get("UOM_VIDEO_COURSES", "").replace(" ", "").split(",")):
        m[code] = ROOT / "courses" / code
    for c in json.loads((ROOT / "courses.json").read_text()) if (ROOT / "courses.json").exists() else []:
        m[re.sub(r"\s+", "", c["code"] or "")] = ROOT / c["dir"]
    return m


def fetch_recording(s, v, mp4=True, base=None):
    """Download captions (+ mp4) for one recording dict from list_recordings. Returns its metadata."""
    base = base or video_course_dirs().get(v["code"]) or ROOT / "courses" / (v["code"] or "_other")
    stem = base / "videos" / safe(f"{v['date']} {v['title']}", 150)
    stem.parent.mkdir(parents=True, exist_ok=True)
    page = s.get(PORTAL + v["path"], timeout=60).text
    vid = re.search(r'const videoId = "([^"]+)"', page)
    vtt = re.search(r'const captions = "([^"]*)"', page)
    dur = re.search(r'Duration: ([\d:]+)', page)
    meta = {"title": v["title"], "date": v["date"], "code": v["code"], "url": PORTAL + v["path"],
            "creator": v.get("creator"), "duration": dur.group(1) if dur else None, "stem": str(stem)}
    if vtt and vtt.group(1) and not stem.with_suffix(".vtt").exists():
        r = requests.get(vtt.group(1).replace("&amp;", "&"), timeout=60)
        if r.ok:
            stem.with_suffix(".vtt").write_text(r.text)
    meta["captions"] = stem.with_suffix(".vtt").exists()
    if vid and mp4:
        dest = stem.with_suffix(".mp4")
        if not dest.exists():
            r = s.get(f"{PORTAL}/weblounge-files/{vid.group(1)}", stream=True, timeout=600)
            if r.ok:
                tmp = dest.with_suffix(".mp4.part")
                with open(tmp, "wb") as fh:
                    for chunk in r.iter_content(1 << 20):
                        fh.write(chunk)
                tmp.replace(dest)
    meta["mp4"] = stem.with_suffix(".mp4").exists()
    stem.with_suffix(".json").write_text(json.dumps(meta, indent=1))
    vstate = load_state("videos")
    vstate[v["uuid"]] = meta
    save_state("videos", vstate)
    return meta


def videos(args):
    s = portal_session()
    vstate = load_state("videos")
    cdirs = video_course_dirs()
    recs = list_recordings(s)
    log(f"{len(recs)} recordings on the portal")
    for v in recs:
        if v["code"] not in cdirs:
            continue
        if v["uuid"] in vstate and (args.no_mp4 or vstate[v["uuid"]].get("mp4")):
            continue
        meta = fetch_recording(s, v, mp4=not args.no_mp4, base=cdirs[v["code"]])
        log(f"   + {Path(meta['stem']).relative_to(ROOT)}")


# ---------------------------------------------------------------- text extraction
def vtt_to_md(vtt, url=""):
    out, cur, start = [], [], None
    for block in vtt.split("\n\n"):
        lines = [l for l in block.strip().splitlines() if l and l != "WEBVTT"]
        ts = next((l for l in lines if "-->" in l), None)
        if not ts:
            continue
        t = ts.split("-->")[0].strip().split(".")[0]
        if t.count(":") == 1:
            t = "0:" + t
        start = start or t
        cur += [l for l in lines if "-->" not in l and not l.isdigit()]
        if sum(len(x) for x in cur) > 600:
            out.append(f"[{start}] " + " ".join(cur)); cur, start = [], None
    if cur:
        out.append(f"[{start}] " + " ".join(cur))
    return (f"Source: {url}\n\n" if url else "") + "\n\n".join(out) + "\n"


def pdf_to_md(path):
    import fitz
    with fitz.open(path) as doc:
        return "".join(f"\n\n## Page {i}\n\n{p.get_text()}" for i, p in enumerate(doc, 1))


def extract(args):
    textroot = ROOT / "text"
    n = 0
    for src in (ROOT / "courses").rglob("*"):
        if not src.is_file() or src.suffix in (".part", ".mp4", ".json"):
            continue
        rel = src.relative_to(ROOT / "courses")
        dst = textroot / rel.with_name(rel.name + ".md")
        if dst.exists() and dst.stat().st_mtime >= src.stat().st_mtime:
            continue
        ext = src.suffix.lower()
        try:
            if ext == ".md":
                text = src.read_text(errors="replace")
            elif ext == ".pdf":
                text = pdf_to_md(src)
            elif ext == ".vtt":
                meta = src.with_suffix(".json")
                url = json.loads(meta.read_text())["url"] if meta.exists() else ""
                text = vtt_to_md(src.read_text(errors="replace"), url)
            elif ext in OFFICE_EXT:
                with tempfile.TemporaryDirectory() as td:
                    subprocess.run(["soffice", "--headless", "--convert-to", "pdf", "--outdir", td, str(src)],
                                   capture_output=True, timeout=300)
                    pdfs = list(Path(td).glob("*.pdf"))
                    if not pdfs:
                        raise RuntimeError("soffice conversion failed")
                    text = pdf_to_md(pdfs[0])
            elif ext in TEXT_EXT and src.stat().st_size < 2_000_000:
                text = src.read_text(errors="replace")
            else:
                continue
        except Exception as e:
            log(f"   ! {rel}: {e}")
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(f"<!-- {src} -->\n{text}")
        n += 1
    log(f"extracted {n} files into {textroot}")


# ---------------------------------------------------------------- search
DB = ROOT / "index.sqlite"
STOP = set("a an and are as at be by can do does for from how i in is it of on or the to what when where which who why with you my me this that".split())


def chunks(text):
    """Split on page/timestamp markers, then cap chunk size. Yields (location, text)."""
    loc, buf = "", []
    for line in text.splitlines():
        m = re.match(r"## Page (\d+)$", line)
        if m:
            if buf:
                yield loc, "\n".join(buf)
            loc, buf = f"p{m.group(1)}", []
            continue
        t = re.match(r"\[(\d+:\d\d:\d\d)\]", line)
        if t and sum(map(len, buf)) > 1200:
            yield loc, "\n".join(buf); buf = []
        if t and not buf:
            loc = t.group(1)
        buf.append(line)
        if sum(map(len, buf)) > 2500:
            yield loc, "\n".join(buf); buf = []
    if buf:
        yield loc, "\n".join(buf)


def index(args):
    tmp = DB.with_suffix(".tmp")
    tmp.unlink(missing_ok=True)
    db = sqlite3.connect(tmp)
    db.execute("create virtual table chunks using fts5(course, path, loc, body, tokenize='porter unicode61')")
    n = 0
    for f in (ROOT / "text").rglob("*.md"):
        rel = f.relative_to(ROOT / "text")
        text = re.sub(r"^<!--.*?-->\n", "", f.read_text(errors="replace"))
        merged = []
        for loc, body in chunks(text):
            if not body.strip():
                continue
            if merged and len(body) < 400:  # tiny tail chunks rank unfairly high under BM25
                merged[-1][1] += "\n" + body
            else:
                merged.append([loc, body])
        rows = [(rel.parts[0], str(rel)[:-3], loc, body) for loc, body in merged]
        db.executemany("insert into chunks values (?,?,?,?)", rows)
        n += len(rows)
    db.commit(); db.close()
    tmp.replace(DB)
    log(f"indexed {n} chunks -> {DB}")


def search(args):
    words = [w for w in re.findall(r"\w+", " ".join(args.query).lower()) if w not in STOP]
    if not words:
        sys.exit("empty query")
    q = " OR ".join(f'"{w}"' for w in words)
    sql = ("select course, path, loc, snippet(chunks, 3, '**', '**', ' … ', 40), bm25(chunks, 2.0, 4.0, 0, 1.0) as s "
           "from chunks where chunks match ?")
    params = [q]
    if args.course:
        sql += " and course like ?"; params.append(f"%{args.course}%")
    sql += " order by s limit ?"; params.append(args.n)
    for course, path, loc, snip, _ in sqlite3.connect(DB).execute(sql, params):
        src = ROOT / "courses" / path
        print(f"### {src}{'#' + loc if loc else ''}\n{' '.join(snip.split())}\n")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("sync"); p.add_argument("--course", nargs="*")
    p = sub.add_parser("videos"); p.add_argument("--no-mp4", action="store_true")
    sub.add_parser("extract"); sub.add_parser("index")
    p = sub.add_parser("search"); p.add_argument("query", nargs="+"); p.add_argument("-n", type=int, default=10)
    p.add_argument("-c", "--course")
    p = sub.add_parser("all"); p.add_argument("--course", nargs="*"); p.add_argument("--no-mp4", action="store_true")
    args = ap.parse_args()
    ROOT.mkdir(parents=True, exist_ok=True)
    if args.cmd == "all":
        sync(args); videos(args); extract(args); index(args)
    else:
        globals()[args.cmd](args)


if __name__ == "__main__":
    main()
