# RAG — Orange County, CA unhoused services

A retrieval database of **public** service information for unhoused
people in Orange County, CA: services, opportunities, policies,
resources, HMIS / Coordinated Entry System (CES) providers, domestic
violence, criminal/legal help, food, health, shelter, and housing.

Target stack: **Neon Postgres + pgvector**, embeddings via the **free**
OpenRouter model `nvidia/nemotron-3.5-embed-8b:free`.

> **Public information only.** No HMIS client data, no shelter resident
> lists, no personal information. If a source ever contains personal
> data, do not load it.

## What is in this folder

| File | What it is |
|---|---|
| `sources.md` | 24 curated sources, grouped by category, URLs from search results |
| `schema.sql` | Neon pgvector schema (`documents`, `chunks`, HNSW index, `search_chunks()`) |
| `scrape.py` | Fetches `sources.md`, extracts readable text, writes `data/raw/` + `data/manifest.json` |
| `chunk_embed_load.py` | Chunks (~900 chars, 150 overlap), embeds via OpenRouter, loads into Neon; `--dry-run` writes `data/chunks.jsonl` with no API calls |
| `load_text_only.py` | Loads the 478 chunks into Neon as text only (`embedding=NULL`), no OpenRouter key needed; `--check` verifies counts with no DB |
| `query.py` | Embed a question, vector-search Neon, print top-k chunks with sources |
| `requirements.txt` | `psycopg[binary]` (Neon), optional `pypdf` (PDF text) |
| `.env.example` | Credential template — no real secrets in this repo |

## Embedding model — verified 2026-11-25

From OpenRouter model pages
(https://openrouter.ai/nvidia/nemotron-3.5-embed-8b:free,
https://openrouter.ai/nvidia/nemotron-3.5-embed-1b%3Afree):

- Primary: `nvidia/nemotron-3.5-embed-8b:free` — **4096-dim**, 32,768-token context, $0
- Fallback: `nvidia/nemotron-3.5-embed-1b:free` — **2048-dim**, 32,768-token context, $0

**Do not mix dimensions in one table.** If you fall back to the 1B
model, change `EMBED_DIM` in `schema.sql` to 2048, re-create the
tables, and re-embed everything.

## Free-tier limits (verified 2026-11-25, OpenRouter)

- Free `:free` models: **20 requests/minute, 50 requests/day** if the
  account has bought < $10 of credits in total; **1,000 requests/day**
  once lifetime purchases reach $10.
- Limits count **requests, not tokens** — so batching matters.
- This project batches **20 chunks per request**: 50 requests/day
  ≈ 1,000 chunks/day; 1,000 requests/day ≈ 20,000 chunks/day.
- `chunk_embed_load.py` defaults to `--max-requests 40` per run and
  resumes on the next run (dedupe by `source_url` + `chunk_index`).
  Check the counter with `GET https://openrouter.ai/api/v1/key`
  (`free_model_daily_requests`).

## How to run it

```bash
cd ~/workspace/rag-oc-unhoused
python3 -m pip install -r requirements.txt

# 1. Credentials — set these in your shell / .env. Never commit them.
export NEON_DATABASE_URL="postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require"
export OPENROUTER_API_KEY="sk-or-..."

# 2. Schema (edit the \set EMBED_DIM line in schema.sql first if not 4096)
psql "$NEON_DATABASE_URL" -f schema.sql

# 3. Scrape (already run once — see data/manifest.json)
python3 scrape.py

# 4. Chunk + embed + load (dry-run first, no API calls)
python3 chunk_embed_load.py --dry-run
#    then, for real (respects --max-requests, resumes):
python3 chunk_embed_load.py

# 5. Ask a question
python3 query.py "Where do I go for Coordinated Entry in Orange County?"
python3 query.py --category shelters "emergency shelter for families"
```

## What was actually collected (2026-11-25 run)

- Sources listed: **24** in `sources.md`
- Sources fetched successfully: see `data/manifest.json` (`status: "ok"`)
- Chunks produced (dry-run): see `data/chunks.jsonl` — count in the
  run log below; chunking is ~900 chars with 150-char overlap.
- Embeddings loaded into Neon: **0 — blocked, no credentials yet**
  (no `NEON_DATABASE_URL` / `OPENROUTER_API_KEY` were available;
  nothing was sent to Neon or OpenRouter).

Run log, 2026-11-25:
- `python3 scrape.py` — **24/24 sources OK** (359,809 chars total).
  Two fixes along the way: ochmis.org needed a browser User-Agent +
  Accept header (was 406), and the 211OC "About" page was a 404, so
  it was replaced with the verified 211OC Partner Network page.
  PDFs parsed with `pypdf` (installed locally for this run; listed
  in requirements.txt).
- `python3 chunk_embed_load.py --dry-run` — wrote `data/chunks.jsonl`:
  **478 chunks, 24 distinct sources**, avg ~895 chars/chunk.
  Categories: ces-hmis 151, legal-criminal 144, 211-oc 48, dv 43,
  food 35, housing-policy 25, shelters 23, health 9.
  At 20 chunks/request that is 24 OpenRouter requests to embed —
  inside one day's 50-request free cap.

## What is still blocked

**Short cut (added 2026-11-26):** the information can go into the
database with only the Neon connection string — no OpenRouter key
needed yet. `load_text_only.py` inserts all 478 chunks as text with
`embedding=NULL` (the schema already allows that); embeddings are
backfilled later. Verified with `python3 load_text_only.py --check`:
478 chunks from 24 sources, matching `data/chunks.jsonl`. Vector
search returns nothing until that backfill, but the text is in the
database and queryable with plain SQL meanwhile.

1. **Neon connection string** — copy it from the Connect widget in
   the Neon console (Safari on iPhone, where the passkey works), set
   `NEON_DATABASE_URL`, run `psql "$NEON_DATABASE_URL" -f schema.sql`,
   then `python3 load_text_only.py`.
   **Note (2026-11-26): direct `psql` / `psycopg` TCP is blocked on
   this machine, so use the serverless path instead:**
   `node apply_schema.mjs` (owner role) then
   `node load_text_only_serverless.mjs` — both use the Neon serverless
   driver over HTTPS. Fallback if no owner string is available:
   run `schema-sql-editor.sql` in the console SQL Editor (it creates
   the schema as owner and grants the `authenticator` role INSERT
   rights), then run the serverless loader with the authenticator
   connection string.
2. **OpenRouter API key** — only needed later, for the embedding
   backfill. Create a key at openrouter.ai, set `OPENROUTER_API_KEY`.
   Free models need no payment, but the 50-requests/day cap applies
   until $10 of credits are bought.
3. After (1) and (2): run the backfill, then `query.py` to verify
   retrieval.

## Notes / caveats

- Service hours, addresses, and eligibility change — re-run
  `scrape.py` periodically and re-embed changed documents.
- Some sites return 403 to plain scrapers or are JS-heavy; those are
  recorded as failed in the manifest rather than silently skipped.
- Text extraction is stdlib-only (`html.parser`), so some county
  pages still carry sidebar/menu boilerplate in their first chunks.
  The content chunks are usable, but swapping in trafilatura or
  BeautifulSoup later would clean this up noticeably.
  PDFs need `pypdf` for text extraction; without it they are saved
  raw and marked `pdf_unparsed`.
- Be polite: 1s delay between fetches, 3 attempts max, public pages only.
