#!/usr/bin/env python3
"""
scrape.py — fetch the public sources listed in sources.md.

- Parses sources.md for `- [Title](URL) — category: <slug>` lines.
- Fetches each URL with a polite User-Agent, 1.0s delay between requests,
  30s timeout, max 3 attempts.
- Saves raw HTML/PDF bytes under data/raw/<n>_<slug>.html|pdf
  and extracted plain text under data/raw/<n>_<slug>.txt
- Writes data/manifest.json with source_url, title, category,
  fetched_at, status, http_status, char_count, raw_file, text_file.
- Public service pages only. No HMIS client data, no personal data.
- Respects robots.txt only in the limited sense of: this script fetches
  public informational pages at a slow rate; if a site returns 403/429,
  it is recorded as failed and skipped, not retried aggressively.

Usage:
    python3 scrape.py [--sources sources.md] [--out data] [--limit N]
"""
import argparse
import hashlib
import html
import json
import os
import re
import sys
import time
import urllib.request
import urllib.error
from datetime import datetime, timezone
from html.parser import HTMLParser

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36 RAG-OC-Unhoused/0.1")
DELAY = 1.0
TIMEOUT = 30

SOURCE_RE = re.compile(
    r"^- \[(?P<title>[^\]]+)\]\((?P<url>https?://[^)]+)\) — category: (?P<category>[a-z0-9-]+)",
    re.MULTILINE,
)


class TextExtractor(HTMLParser):
    """Stdlib-only readable-text extractor: drops script/style/nav."""

    SKIP = {"script", "style", "noscript", "svg", "nav", "header", "footer"}

    def __init__(self):
        super().__init__()
        self.parts = []
        self._skip_depth = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self._skip_depth += 1
        if tag in ("p", "h1", "h2", "h3", "h4", "li", "tr", "br"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self._skip_depth:
            self._skip_depth -= 1

    def handle_data(self, data):
        if self._skip_depth:
            return
        text = html.unescape(data).strip()
        if text:
            self.parts.append(text + " ")


BOILERPLATE = (
    "skip to main content", "content block", "block-county",
    "alert: replace", "breadcrumb", "search this site",
)

def clean_text(raw: str) -> str:
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in raw.splitlines()]
    lines = [ln for ln in lines if ln and not any(b in ln.lower() for b in BOILERPLATE)]
    return "\n".join(lines)


def parse_sources(path: str):
    with open(path, encoding="utf-8") as f:
        md = f.read()
    sources = []
    for m in SOURCE_RE.finditer(md):
        sources.append(
            {
                "title": m.group("title").strip(),
                "url": m.group("url").strip(),
                "category": m.group("category").strip(),
            }
        )
    return sources


def slugify(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return s[:60] or "source"


def fetch(url: str):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/pdf,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    })
    last_exc = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return resp.status, resp.read(), resp.headers.get_content_type()
        except urllib.error.HTTPError as e:
            return e.code, b"", e.headers.get_content_type() if e.headers else "text/html"
        except Exception as e:  # timeout / DNS / connection
            last_exc = e
            time.sleep(2 * (attempt + 1))
    raise last_exc


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sources", default="sources.md")
    ap.add_argument("--out", default="data")
    ap.add_argument("--limit", type=int, default=0)
    args = ap.parse_args()

    base = os.path.dirname(os.path.abspath(__file__))
    sources_path = args.sources if os.path.isabs(args.sources) else os.path.join(base, args.sources)
    out_dir = args.out if os.path.isabs(args.out) else os.path.join(base, args.out)
    raw_dir = os.path.join(out_dir, "raw")
    os.makedirs(raw_dir, exist_ok=True)

    sources = parse_sources(sources_path)
    if args.limit:
        sources = sources[: args.limit]
    print(f"{len(sources)} sources from {sources_path}")

    manifest_path = os.path.join(out_dir, "manifest.json")
    manifest = []
    if os.path.exists(manifest_path):
        with open(manifest_path, encoding="utf-8") as f:
            manifest = json.load(f)
    done = {m["source_url"]: m for m in manifest if m.get("status") == "ok"}

    for i, src in enumerate(sources, 1):
        if src["url"] in done:
            print(f"[{i}/{len(sources)}] SKIP (already ok) {src['url']}")
            continue
        slug = f"{i:02d}_{slugify(src['title'])}"
        fetched_at = datetime.now(timezone.utc).isoformat()
        print(f"[{i}/{len(sources)}] {src['url']}")
        try:
            status, body, ctype = fetch(src["url"])
        except Exception as e:
            print(f"  FAILED: {e}")
            manifest.append({**src, "fetched_at": fetched_at, "status": f"error: {e}",
                             "http_status": None, "char_count": 0,
                             "raw_file": None, "text_file": None})
            time.sleep(DELAY)
            continue
        ext = "pdf" if "pdf" in (ctype or "") or src["url"].lower().endswith(".pdf") else "html"
        raw_file = os.path.join(raw_dir, f"{slug}.{ext}")
        with open(raw_file, "wb") as f:
            f.write(body)
        text = ""
        if ext == "html":
            parser = TextExtractor()
            try:
                parser.feed(body.decode("utf-8", errors="ignore"))
            except Exception:
                pass
            text = clean_text(" ".join(parser.parts))
            # re-split: TextExtractor already added newlines; clean again
            text = clean_text(text)
        else:
            # PDF text extraction needs pypdf (optional, see requirements.txt).
            # Without it we keep the raw PDF and record it as unparsed.
            try:
                from pypdf import PdfReader  # type: ignore
                import io
                reader = PdfReader(io.BytesIO(body))
                text = clean_text("\n".join((p.extract_text() or "") for p in reader.pages))
            except Exception:
                text = ""
        text_file = os.path.join(raw_dir, f"{slug}.txt")
        with open(text_file, "w", encoding="utf-8") as f:
            f.write(text)
        if text.strip():
            status_str = "ok"
        elif ext == "pdf":
            status_str = "pdf_unparsed"
        else:
            status_str = "empty_text"
        manifest.append({
            "source_url": src["url"],
            "title": src["title"],
            "category": src["category"],
            "fetched_at": fetched_at,
            "status": status_str,
            "http_status": status,
            "char_count": len(text),
            "raw_file": os.path.relpath(raw_file, base),
            "text_file": os.path.relpath(text_file, base),
            "sha256": hashlib.sha256(body).hexdigest(),
        })
        print(f"  -> {status} {ctype} chars={len(text)}")
        time.sleep(DELAY)

    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    ok_n = sum(1 for m in manifest if m.get("status") == "ok")
    print(f"Done. manifest={manifest_path} ok={ok_n}/{len(manifest)}")


if __name__ == "__main__":
    main()
