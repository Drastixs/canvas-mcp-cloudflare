---
name: uni-search
description: Answer questions about Jack's university modules (lectures, slides, notes, labs, assignments, announcements, lecture recordings) from the local Canvas archive. Use for any "in my <module>..." / "what did the lecturer say about..." / "when is X due" / exam-revision question, or when asked to refresh/download Canvas content or lecture videos.
---

# Uni search (local Canvas archive)

Everything from Canvas (all courses, years 1–2) plus every lecture recording on video.manchester.ac.uk is mirrored to `~/Documents/Uni/canvas/`:

- `courses/<CODE Name>/` — originals: `files/`, `pages/`, `assignments/`, `announcements/`, `discussions/`, `videos/*.mp4|.vtt`, `modules.md`, `links.md`, `syllabus.md`
- `text/<CODE Name>/` — searchable Markdown of all of the above (PDF/slides have `## Page N`, transcripts have `[h:mm:ss]`)
- `index.sqlite` — SQLite FTS5 index over `text/`
- `courses.json` — course id ↔ code ↔ folder

## Answering a question

1. Ranked search (fast, stemmed, BM25):
   `canvas-kb search "dijkstra negative edge weights" -n 8 [-c COMP26120]`
   Hits print as `path#p12` (PDF page) or `path#0:14:32` (lecture timestamp) plus a snippet.
2. For exact terms/regex or to read around a hit, use ripgrep on the text mirror:
   `rg -i -C3 "loop invariant" ~/Documents/Uni/canvas/text/COMP26120*`
3. Read the relevant `text/...md` sections, then answer concisely **with citations** (file + page, or lecture title + timestamp). Say so if the archive doesn't cover it.

Course codes: check `courses.json` or `ls ~/Documents/Uni/canvas/courses`.

## Refreshing

- `canvas-kb all` — sync Canvas, fetch new lecture recordings + captions, extract text, reindex (incremental; safe to re-run).
- `canvas-kb sync --course 86642` for one course; `canvas-kb videos --no-mp4` for captions only.
- Video portal uses the Firefox login. If it says the session expired, open https://video.manchester.ac.uk/lectures in Firefox, ask Jack to log in, wait ~15s, retry.
- Canvas API uses the MCP server's OAuth tokens in `~/.canvas-mcp/tokens.json` (never print them).

For live data (grades, submissions, anything not in the archive) use the Canvas MCP; its `canvas_api` tool can call any Canvas REST endpoint.
