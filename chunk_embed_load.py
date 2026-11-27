#!/usr/bin/env python3
"""
chunk_embed_load.py — chunk scraped text, embed via OpenRouter, load into Neon.

Chunking: ~900 chars with 150-char overlap, split on sentence/paragraph
boundaries where possible. Deterministic, so re-runs are stable.

Embedding (only when NOT in --dry-run):
  POST https://openrouter.ai/api/v1/embeddings
  model: nvidia/nemotron-3.5-embed-8b:free (4096-dim, verified 2026-11-25)
  fallback on 429 / model error: nvidia/nemotron-3.5-embed-1b:free (2048-dim)
  *** Do NOT mix dimensions in one table. If you fall back, you must
  *** re-create the schema with EMBED_DIM=2048 and re-embed everything.
  Batching: up to 20 texts per API request (1 request = 1 chunk-batch),
  max 20 requests/minute, max 50 requests/day on a free OpenRouter
  account with < $10 lifetime credits (1,000/day after $10+).
  At 20 chunks/request, 50 requests/day = ~1,000 chunks/day.
  The script stops cleanly at --max-requests and resumes next run
  (dedupe by document_id + chunk_index, and by source_url in documents).

Dry-run (no API key, no Neon needed):
  python3 chunk_embed_load.py --dry-run
  -> writes data/chunks.jsonl with chunk text + metadata, embedding=None.

Load:
  python3 chunk_embed_load.py [--max-requests 40] [--model ...]
  Requires NEON_DATABASE_URL and OPENROUTER_API_KEY in the environment.
  Requires psycopg (pip install -r requirements.txt).

Env:
  NEON_DATABASE_URL, OPENROUTER_API_KEY,
  EMBED_MODEL (default nvidia/nemotron-3.5-embed-8b:free),
  EMBED_FALLBACK_MODEL (default nvidia/nemotron-3.5-embed-1b:free),
  EMBED_DIM (default 4096; must match schema.sql / the model used)
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.request
import urllib.error

CHUNK_SIZE = 900
CHUNK_OVERLAP = 150
BATCH_SIZE = 20  # texts per OpenRouter request
DEFAULT_MODEL = "nvidia/nemotron-3.5-embed-8b:free"
FALLBACK_MODEL = "nvidia/nemotron-3.5-embed-1b:free"
OPENROUTER_URL = "https://openrouter.ai/api/v1/embeddings"

MODEL_DIMS = {
    "nvidia/nemotron-3.5-embed-8b:free": 4096,
    "nvidia/nemotron-3.5-embed-1b:free": 2048,
}


def chunk_text(text: str, size=CHUNK_SIZE, overlap=CHUNK_OVERLAP):
    """Split on paragraph/sentence boundaries, ~size chars, with overlap."""
    text = re.sub(r"\n{3,}", "\n\n", text.strip())
    if not text:
        return []
    # Prefer splitting at paragraph breaks, then sentences.
    paras = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    pieces = []
    for p in paras:
        if len(p) <= size:
            pieces.append(p)
        else:
            # split long paragraph into sentences
            sents = re.split(r"(?<=[.!?])\s+", p)
            buf = ""
            for s in sents:
                if len(buf) + len(s) + 1 <= size:
                    buf = (buf + " " + s).strip()
                else:
                    if buf:
                        pieces.append(buf)
                    # very long single sentence: hard-split
                    while len(s) > size:
                        pieces.append(s[:size])
                        s = s[size:]
                    buf = s
            if buf:
                pieces.append(buf)
    # Merge small pieces up to size, with overlap via sliding window
    chunks = []
    buf = ""
    for piece in pieces:
        if len(buf) + len(piece) + 2 <= size:
            buf = (buf + "\n\n" + piece).strip() if buf else piece
        else:
            if buf:
                chunks.append(buf)
            buf = piece
    if buf:
        chunks.append(buf)
    # Apply overlap: append the tail of the previous chunk to the next
    if overlap and len(chunks) > 1:
        overlapped = [chunks[0]]
        for prev, cur in zip(chunks, chunks[1:]):
            tail = prev[-overlap:] if len(prev) > overlap else prev
            overlapped.append((tail + "\n" + cur).strip() if tail not in cur else cur)
        return overlapped
    return chunks


def build_chunks(manifest_path, raw_dir):
    with open(manifest_path, encoding="utf-8") as f:
        manifest = json.load(f)
    out = []
    for doc in manifest:
        if doc.get("status") != "ok":
            continue
        tf = doc.get("text_file")
        if not tf or not os.path.exists(tf):
            continue
        with open(tf, encoding="utf-8") as f:
            text = f.read()
        src_url = doc.get("source_url") or doc.get("url")
        for i, chunk in enumerate(chunk_text(text)):
            out.append({
                "source_url": src_url,
                "title": doc["title"],
                "category": doc["category"],
                "fetched_at": doc.get("fetched_at"),
                "chunk_index": i,
                "text": chunk,
                "document_text": text,
                "model": None,
                "embedding": None,
            })
    return out


def embed_batch(texts, model, api_key):
    payload = json.dumps({"model": model, "input": texts}).encode()
    req = urllib.request.Request(
        OPENROUTER_URL, data=payload,
        headers={"Authorization": f"Bearer {api_key}",
                 "Content-Type": "application/json",
                 "HTTP-Referer": "https://211oc.org",
                 "X-Title": "RAG-OC-Unhoused"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = json.load(resp)
    return [item["embedding"] for item in data["data"]]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--manifest", default="data/manifest.json")
    ap.add_argument("--out", default="data/chunks.jsonl")
    ap.add_argument("--max-requests", type=int, default=40,
                    help="Max OpenRouter requests this run (default 40, under the 50/day free cap)")
    ap.add_argument("--model", default=os.environ.get("EMBED_MODEL", DEFAULT_MODEL))
    ap.add_argument("--fallback-model", default=os.environ.get("EMBED_FALLBACK_MODEL", FALLBACK_MODEL))
    args = ap.parse_args()

    base = os.path.dirname(os.path.abspath(__file__))
    manifest = args.manifest if os.path.isabs(args.manifest) else os.path.join(base, args.manifest)
    out_path = args.out if os.path.isabs(args.out) else os.path.join(base, args.out)

    chunks = build_chunks(manifest, os.path.join(base, "data", "raw"))
    print(f"{len(chunks)} chunks from manifest")

    if args.dry_run:
        with open(out_path, "w", encoding="utf-8") as f:
            for c in chunks:
                # document_text is only needed for the real load; omit it
                # in dry-run output to keep chunks.jsonl lean.
                slim = {k: v for k, v in c.items() if k != "document_text"}
                f.write(json.dumps(slim, ensure_ascii=False) + "\n")
        print(f"Dry-run: wrote {len(chunks)} chunks to {out_path} (no embeddings, no API calls)")
        return

    api_key = os.environ.get("OPENROUTER_API_KEY")
    db_url = os.environ.get("NEON_DATABASE_URL")
    if not api_key:
        sys.exit("ERROR: OPENROUTER_API_KEY is not set in the environment.")
    if not db_url:
        sys.exit("ERROR: NEON_DATABASE_URL is not set in the environment.")
    try:
        import psycopg  # type: ignore
    except ImportError:
        sys.exit("ERROR: psycopg is not installed. Run: pip install -r requirements.txt")

    expected_dim = int(os.environ.get("EMBED_DIM", MODEL_DIMS.get(args.model, 4096)))
    model = args.model
    requests_used = 0
    embedded = 0

    with psycopg.connect(db_url) as conn:
        for start in range(0, len(chunks), BATCH_SIZE):
            if requests_used >= args.max_requests:
                print(f"Stopped at --max-requests={args.max_requests}. Re-run tomorrow / after credits to resume.")
                break
            batch = chunks[start:start + BATCH_SIZE]
            # Skip chunks already loaded (resume / dedupe)
            with conn.cursor() as cur:
                todo = []
                for c in batch:
                    cur.execute(
                        "SELECT 1 FROM chunks c JOIN documents d ON d.id=c.document_id "
                        "WHERE d.source_url=%s AND c.chunk_index=%s",
                        (c["source_url"], c["chunk_index"]),
                    )
                    if cur.fetchone() is None:
                        todo.append(c)
            if not todo:
                continue
            try:
                vecs = embed_batch([c["text"] for c in todo], model, api_key)
            except urllib.error.HTTPError as e:
                print(f"Embed failed ({model}): HTTP {e.code}. Trying fallback {args.fallback_model} — "
                      f"STOP: fallback has a different dimension; re-create schema with EMBED_DIM="
                      f"{MODEL_DIMS.get(args.fallback_model)} first, then re-run with --model {args.fallback_model}.")
                break
            requests_used += 1
            if vecs and len(vecs[0]) != expected_dim:
                sys.exit(f"ERROR: model returned dim {len(vecs[0])}, expected {expected_dim}. "
                         f"Fix EMBED_DIM / schema.sql and re-run.")
            with conn.cursor() as cur:
                for c, vec in zip(todo, vecs):
                    cur.execute(
                        "INSERT INTO documents (source_url, title, category, fetched_at, text) "
                        "VALUES (%s,%s,%s,%s,%s) ON CONFLICT (source_url) DO NOTHING "
                        "RETURNING id",
                        (c["source_url"], c["title"], c["category"], c["fetched_at"], c.get("document_text", "")),
                    )
                    row = cur.fetchone()
                    if row is None:
                        cur.execute("SELECT id FROM documents WHERE source_url=%s", (c["source_url"],))
                        doc_id = cur.fetchone()[0]
                    else:
                        doc_id = row[0]
                    cur.execute(
                        "INSERT INTO chunks (document_id, chunk_index, text, embedding, model, metadata) "
                        "VALUES (%s,%s,%s,%s::vector,%s,%s) "
                        "ON CONFLICT (document_id, chunk_index) DO NOTHING",
                        (doc_id, c["chunk_index"], c["text"], vec, model,
                         json.dumps({"source_url": c["source_url"], "category": c["category"]})),
                    )
                    embedded += 1
            conn.commit()
            print(f"batch {start//BATCH_SIZE + 1}: embedded {len(todo)} chunks (requests used: {requests_used})")
            time.sleep(3)  # stay well under 20 req/min
    print(f"Done. embedded={embedded} requests_used={requests_used} model={model}")


if __name__ == "__main__":
    main()
