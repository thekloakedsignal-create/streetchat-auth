#!/usr/bin/env python3
"""
load_text_only.py — load the scraped OC chunks into Neon WITHOUT embeddings.

Why this exists: Rose asked for the information to just be put in the
database. The main loader (chunk_embed_load.py) refuses to run without
both NEON_DATABASE_URL *and* OPENROUTER_API_KEY, because it embeds
every chunk first. But the schema already allows it: chunks.embedding
is nullable, and search_chunks() only returns rows where embedding
IS NOT NULL.

So this script loads all 478 chunks as text now, with embedding=NULL
and model=NULL. Once an OpenRouter key (or a working Neon AI Gateway
token) is available, a backfill run embeds the rows already in the
database — no re-scraping, no re-chunking.

What it needs (only one credential):
  NEON_DATABASE_URL — the Postgres connection string from the Neon
  console (Connect widget), e.g.
  postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require

What it does NOT need:
  OPENROUTER_API_KEY — embeddings are skipped, not faked.

Usage:
  python3 load_text_only.py --check      # no DB needed: rebuild chunks
                                          # from data/manifest.json +
                                          # data/raw/ and report counts
  python3 load_text_only.py              # load into Neon (needs
                                          # NEON_DATABASE_URL; run
                                          # schema.sql first)
  python3 load_text_only.py --dry-run   # same as --check

Dedupe / resume: same keys as the main loader — documents by
source_url, chunks by (document_id, chunk_index). Re-running is safe.

Limitation, stated plainly: vector search (query.py / search_chunks)
will return nothing until embeddings are backfilled, because it
filters on embedding IS NOT NULL. The text is in the database and
queryable with plain SQL (e.g. LIKE / full-text) in the meantime.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from chunk_embed_load import build_chunks  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true",
                    help="Rebuild chunks and report counts; no DB, no API calls.")
    ap.add_argument("--dry-run", action="store_true",
                    help="Alias for --check.")
    ap.add_argument("--manifest", default="data/manifest.json")
    ap.add_argument("--chunks", default="data/chunks.jsonl",
                    help="Only used to cross-check the count in --check mode.")
    args = ap.parse_args()

    base = os.path.dirname(os.path.abspath(__file__))
    manifest = args.manifest if os.path.isabs(args.manifest) \
        else os.path.join(base, args.manifest)

    chunks = build_chunks(manifest, os.path.join(base, "data", "raw"))
    sources = sorted({c["source_url"] for c in chunks})
    cats = {}
    for c in chunks:
        cats[c["category"]] = cats.get(c["category"], 0) + 1
    print(f"{len(chunks)} chunks from {len(sources)} sources")
    print("by category: " + ", ".join(f"{k} {v}" for k, v in sorted(cats.items())))

    if args.check or args.dry_run:
        # Cross-check against the dry-run file the main loader wrote.
        chunks_path = args.chunks if os.path.isabs(args.chunks) \
            else os.path.join(base, args.chunks)
        if os.path.exists(chunks_path):
            with open(chunks_path, encoding="utf-8") as f:
                n_file = sum(1 for _ in f)
            print(f"data/chunks.jsonl holds {n_file} chunks "
                  f"({'match' if n_file == len(chunks) else 'MISMATCH — re-run the dry-run first'})")
        print("Check OK: no database or API key needed for this step. "
              "Run without --check to load (needs NEON_DATABASE_URL).")
        return

    db_url = os.environ.get("NEON_DATABASE_URL")
    if not db_url:
        sys.exit("ERROR: NEON_DATABASE_URL is not set. "
                 "Paste the connection string from the Neon console "
                 "(Connect widget) and re-run. No OpenRouter key needed.")
    try:
        import psycopg  # type: ignore
    except ImportError:
        sys.exit("ERROR: psycopg is not installed. Run: pip install -r requirements.txt")

    loaded_docs = 0
    loaded_chunks = 0
    skipped_chunks = 0
    with psycopg.connect(db_url) as conn:
        with conn.cursor() as cur:
            for c in chunks:
                cur.execute(
                    "INSERT INTO documents (source_url, title, category, fetched_at, text) "
                    "VALUES (%s,%s,%s,%s,%s) ON CONFLICT (source_url) DO NOTHING "
                    "RETURNING id",
                    (c["source_url"], c["title"], c["category"], c["fetched_at"],
                     c.get("document_text", "")),
                )
                row = cur.fetchone()
                if row is None:
                    cur.execute("SELECT id FROM documents WHERE source_url=%s",
                                (c["source_url"],))
                    doc_id = cur.fetchone()[0]
                else:
                    doc_id = row[0]
                    loaded_docs += 1
                cur.execute(
                    "INSERT INTO chunks (document_id, chunk_index, text, embedding, model, metadata) "
                    "VALUES (%s,%s,%s,NULL,NULL,%s) "
                    "ON CONFLICT (document_id, chunk_index) DO NOTHING "
                    "RETURNING id",
                    (doc_id, c["chunk_index"], c["text"],
                     json.dumps({"source_url": c["source_url"],
                                 "category": c["category"],
                                 "embedding_pending": True})),
                )
                if cur.fetchone() is None:
                    skipped_chunks += 1
                else:
                    loaded_chunks += 1
        conn.commit()
    print(f"Done. documents inserted={loaded_docs} "
          f"chunks inserted={loaded_chunks} already-present={skipped_chunks} "
          f"(embeddings pending — backfill later with an OpenRouter key).")


if __name__ == "__main__":
    main()
