#!/usr/bin/env python3
"""
query.py — ask a question against the Neon pgvector RAG database.

Embeds the question with the same OpenRouter model used at load time,
runs the search_chunks() SQL function, and prints the top-k chunks
with source URL / title / category / similarity.

Usage:
    python3 query.py "Where do I go for Coordinated Entry in Orange County?"
    python3 query.py --top-k 8 --category shelters "emergency shelter for families"
    python3 query.py --dry-run "test"   # no API/DB: prints what it would do

Requires NEON_DATABASE_URL and OPENROUTER_API_KEY in the environment
(unless --dry-run). Model/dimension must match the loaded data:
default nvidia/nemotron-3.5-embed-8b:free, 4096-dim.
"""
import argparse
import json
import os
import sys
import urllib.request

OPENROUTER_URL = "https://openrouter.ai/api/v1/embeddings"
DEFAULT_MODEL = "nvidia/nemotron-3.5-embed-8b:free"


def embed(text, model, api_key):
    payload = json.dumps({"model": model, "input": [text]}).encode()
    req = urllib.request.Request(
        OPENROUTER_URL, data=payload,
        headers={"Authorization": f"Bearer {api_key}",
                 "Content-Type": "application/json",
                 "HTTP-Referer": "https://211oc.org",
                 "X-Title": "RAG-OC-Unhoused"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.load(resp)
    return data["data"][0]["embedding"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("question")
    ap.add_argument("--top-k", type=int, default=5)
    ap.add_argument("--category", default=None)
    ap.add_argument("--model", default=os.environ.get("EMBED_MODEL", DEFAULT_MODEL))
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    if args.dry_run:
        print(f"[dry-run] would embed with {args.model}, top_k={args.top_k}, "
              f"category={args.category}, question={args.question!r}")
        print("[dry-run] no API or database call was made.")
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

    vec = embed(args.question, args.model, api_key)
    with psycopg.connect(db_url) as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM search_chunks(%s::vector, %s, %s)",
                        (vec, args.top_k, args.category))
            rows = cur.fetchall()
    if not rows:
        print("No results — is the database loaded yet? Run chunk_embed_load.py first.")
        return
    for i, (chunk_id, doc_id, url, title, category, idx, text, sim) in enumerate(rows, 1):
        print(f"\n--- [{i}] similarity={sim:.3f} | {title} ({category})")
        print(f"    {url}  (chunk {idx})")
        print(f"    {text[:600]}")


if __name__ == "__main__":
    main()
