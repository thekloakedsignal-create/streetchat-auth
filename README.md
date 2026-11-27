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

## StreetChat app server — TextBee webhook + SMS login (added 2026-11-26)

The RAG database above is the knowledge base. The app itself is the
server in this folder: one account per person, shared by web and SMS
(see `auth.mjs`, `sessions.mjs`, `sms.mjs`, `webhook.mjs`).

### How SMS login works

A person texts the gateway phone (Motorola Moto G Play 2024, TextBee
gateway, Verizon SIM). The phone number is a communication channel,
never identity: login is username (first + last name, case-insensitive)
plus a personally chosen phrase, checked against the same `users` table
as web login. The flow, per number, is:

1. First text → "Hi, this is StreetChat. Reply with your username
   (first and last name) to log in."
2. Username → "Thanks. Now reply with your personal phrase."
3. Phrase → verified by `loginUser` (Argon2id, 5-failure 15-min lockout,
   identical generic failure for unknown username and wrong phrase).
4. Logged in → a server-managed SMS session is created (30 min
   inactivity, 8 h absolute max; only a SHA-256 hash of the token is
   stored). While logged in: `HELP`, `STATUS`, `LOGOUT` work.

No personal data is disclosed before login. Phrases are never logged
or stored. TextBee is SMS-only: an RCS reply never reaches it, so RCS
is turned off on the gateway phone.

### Files

| File | What it is |
|---|---|
| `env.mjs` | Shared `.env.local` loader (never prints values) |
| `auth.mjs`, `auth_schema.sql` | Piece 1: unified identity (Argon2id users) |
| `sessions.mjs`, `sessions_schema.sql` | Piece 2: server-managed sessions (`sessions` table, web + SMS) |
| `sms.mjs`, `sms_schema.sql` | TextBee send client + SMS login state machine (`sms_conversations`) |
| `webhook.mjs` | Webhook receiver: `POST /webhooks/textbee`, `GET /health` |
| `webhook_schema.sql` | `webhook_deliveries` — idempotency keys for retried deliveries |
| `poll_textbee.mjs` | Polling fallback (see below) |
| `test_webhook.mjs` | 39 end-to-end tests (real server + real Neon, fake SMS transport) |
| `apply_sessions_schema.mjs` | Applies the three schemas above to Neon |

### Run the webhook server locally

```bash
cd ~/workspace/rag-oc-unhoused
npm start            # node webhook.mjs, PORT env (default 3000)
curl localhost:3000/health   # {"ok":true}
```

Required in `.env.local`: `DATABASE_URL`, `TEXTBEE_API_KEY`,
`TEXTBEE_WEBHOOK_SECRET` (generated with `openssl rand -hex 32`; the
same value must be entered as the signing secret when the subscription
is created), `TEXTBEE_DEVICE_ID` (the gateway phone).

Signature verification is exactly per the TextBee docs
(textbee.dev/docs/webhooks): `X-Textbee-Signature: t=<unix
seconds>,v1=<hex>`, where v1 is the lowercase-hex HMAC-SHA256 of
`<t>.<raw body>` keyed with the signing secret; timestamps more than
300 s out are rejected with 401; comparison is constant-time. The
legacy `X-Signature` header is not used. Deliveries are deduplicated
on `idempotencyKey` (`webhook_deliveries` table); the server answers
200 fast and does the reply work in the background.

### Polling fallback (before a public URL exists)

TextBee rejects localhost URLs, so until the app is deployed the
poller is how incoming texts reach the login flow:

```bash
node poll_textbee.mjs --once            # one sweep, then exit
node poll_textbee.mjs --interval 15     # keep polling every 15 s
```

It polls `GET /api/v1/gateway/messages?direction=received` with cursor
pagination and feeds each new message through the same handler the
webhook uses. State (cursor + `from`) lives in
`data/textbee_poll_state.json` (gitignored). Run the poller **or** the
webhook server, not both at once — both would process the same message.

### Deploy to Render + register the webhook (later step)

1. Push this folder to the `streetchat-auth` GitHub repo (already
   connected) and create a Render Web Service from it (free tier is
   fine for the demo; the service sleeps after 15 min idle).
   Start command: `npm start`. Set the environment variables in the
   Render dashboard: `DATABASE_URL`, `TEXTBEE_API_KEY`,
   `TEXTBEE_WEBHOOK_SECRET`, `TEXTBEE_DEVICE_ID` (same values as
   `.env.local`; never commit them).
2. Note the public URL, e.g. `https://<service>.onrender.com`.
3. Register the webhook subscription (the secret must match
   `TEXTBEE_WEBHOOK_SECRET` exactly):

```bash
curl -X POST https://api.textbee.dev/api/v1/webhooks \
  -H "x-api-key: $TEXTBEE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "deliveryUrl": "https://<service>.onrender.com/webhooks/textbee",
    "signingSecret": "<the same TEXTBEE_WEBHOOK_SECRET value>",
    "events": ["MESSAGE_RECEIVED"],
    "name": "StreetChat production"
  }'
```

   (Or do the same in the TextBee dashboard: Webhooks → Add Webhook.)
   Free plan allows 5 subscriptions. After registering, stop the
   poller — the webhook is the production path.
4. Test end to end: text the gateway number from another phone, log
   in with a real account, and check `GET /webhooks/notifications`
   in the TextBee API if a delivery ever looks lost.

## StreetChat brain — RAG retrieval, prompt, model, journals (added 2026-11-26)

This is the piece that turns the RAG database into a talking peer.
Plain RAG — Retrieval-Augmented Generation, nothing more. One turn:
the message is embedded → vector search over the database with
metadata tag filters → retrieved chunks go into the prompt → the
chat model generates the answer FROM THE RETRIEVED CHUNKS ONLY.
The chat model does NOT search tags and does NOT read embeddings.
The "understanding" lives in (1) the tags/metadata on the data and
(2) a system prompt explaining the job and for whom — not in a
second model. There is no intent-classifier model and no other chat
model anywhere in the system.
Mobile first: the whole app is phone-first, thumb-reach layout, tap
targets at least 44px, no horizontal overflow.

### The models — exactly two, and only one of them talks

- **Chat model (the only one that talks): `RoseG/StreetChat`** —
  fine-tuned Qwen 9B base, 5,000-example SFT corpus (street smarts,
  on-the-level dialect, harm reduction, trauma-informed care, Housing
  First). It is a peer, not another voice of the system. Served on
  Featherless AI, OpenAI-compatible API at
  `https://api.featherless.ai/v1`, reached through LangChain's
  `ChatOpenAI` with that baseURL. Model ID confirmed by Rose
  2026-11-26; saved in `.env.local` as `FEATHERLESS_MODEL`, read
  from env at runtime — never hardcoded. **No other chat model is
  ever called: no small Qwen, no other provider, nothing else that
  talks.** (Code audit 2026-11-26: the only `ChatOpenAI` in the
  codebase is `model.mjs`, driven by `FEATHERLESS_MODEL`. The
  TTS/music helpers in `media.mjs` are voice synthesis and song
  generation, not chat models — they never generate conversational
  text.)
- **Tiny model (retrieval only, never generates text): the EMBEDDING
  model `qwen3-embedding-0-6b`** (0.6B parameters, via the Neon AI
  Gateway, 1024-dim). It turns the question into numbers and searches
  the vectors. That is the only other model in the system.
- **Featherless API key: VERIFIED WORKING 2026-11-26.** `POST
  /v1/chat/completions` with `RoseG/StreetChat` returns 200 and serves
  the model. The key is in `.env.local` as `FEATHERLESS_API_KEY`.
  Note: `GET /v1/models` returns 404 "Gone" on Featherless even for a
  good key — that endpoint is not a valid key check (see
  `verify_featherless.mjs`, which checks via a tiny chat completion
  instead). The live model test is UNBLOCKED and passing (below).
- Embeddings draw on the **$100 in model credits in Rose's Neon
  account** (Neon AI Gateway). Retrieval embeds one short query per
  turn; journal writes embed one short entry each.

### Files

| File | What it is |
|---|---|
| `rag.mjs` | RAG retrieval: embed the message (gateway, qwen3-embedding-0-6b, 1024-dim), call `search_chunks()`, re-rank with keyword + topic + hotline + money boosts, confidence bands, street-context defaults (free first, paid excluded); money-need variety + canonical-option guarantee (see below) |
| `gate.mjs` | Retrieval gate (hybrid, semantic-decides): embeds the message and compares it to NEED vs CHAT example sets; keywords only aid the score. Plain conversation skips retrieval entirely. See "Retrieval gate" below |
| `live.mjs` | Live-web leg: Tavily search (`tavilySearch`, `TAVILY_API_KEY`) + re-fetch/freshness check of the DB's source URLs (`liveCheckSources`); `retrieveRagWithLive()` runs RAG + Tavily in parallel. See "Live web" below |
| `cost_tiers.mjs` | Shared cost-tier classifier: `classifyChunk(text, category, metadata, title)` → `{ cost_tier, no_id_needed?, no_insurance_needed?, walk_in?, reason }`; `costMetadata()` strips `reason` for storage. Pattern matching + per-category defaults, no model calls |
| `backfill_cost_tiers.mjs` | Backfills `metadata.cost_tier` (+ access flags) on every chunk in Neon via the shared classifier; merges with JSONB `||` so existing keys survive; re-runnable; prints per-tier counts + a 10-chunk spot check |
| `prompt.mjs` | `buildChatPrompt()`: persona + journals + RAG chunks + live results + history as LangChain messages, token budget (default 6000, oldest history dropped first); `retrievalSkipped` omits the RAG block entirely for plain-conversation turns |
| `model.mjs` | Shared Featherless client factory (`getFeatherlessModel`, throws naming the missing env var) |
| `chat.mjs` | `chat()` / `chatStream()`: one turn — gate, then (when retrieval runs) RAG + Tavily in parallel, journals, prompt, model — returns `{ reply, sources, retrieved, gate, live }` |
| `query_live.mjs` | CLI: RAG + live leg for one question, `[DB]` vs `[LIVE]` labeled, `--no-live` to skip the live leg, `--json` for machine-readable output |
| `journals.mjs` | Dual autobiographical journals: `writeJournalEntry`, `summarizeToJournal`, `getJournalContext`, personal-data guard |
| `journals_schema.sql` | `journal_entries` table + `search_journal_entries()` (similarity + recency, per channel) |
| `apply_journals_schema.mjs` | Applies the journal schema (handles the dollar-quoted function body) |
| `test_rag.mjs` | Retrieval tests against live Neon (6 queries + weak spots + threshold) |
| `test_rag_street.mjs` | Street-context retrieval tests against live Neon (7 queries + override + tiebreak/fallback unit checks + prompt rule; no model calls) |
| `test_gate.mjs` | Retrieval-gate tests against the live gateway embedding model (28 probe messages with per-message semantic + keyword scores; no model calls) — 41 checks |
| `test_rag_money.mjs` | "I need money fast" multi-option retrieval + live-leg tests against live Neon (variety, prompt conditions, Tavily no-key failure, re-fetch fallback, stubbed Tavily, skipped-retrieval prompt; no model calls) — 47 checks |
| `test_journals.mjs` | Journal tests against live Neon (channels, isolation, guard, cleanup) |
| `test_chat.mjs` | Live turn through `chat()` (LangChain + Featherless); error-path test when the key is absent |
| `verify_featherless.mjs` | Key check via a tiny chat completion (NOT `GET /v1/models` — that endpoint 404s even for a good key) |
| `test_featherless_chat.mjs` | Raw-fetch live test (no LangChain): 1 short chat completion |

### Retrieval (`rag.mjs`)

`retrieveRag({ query, topK = 8, threshold = 0.25, category, streetContext = true })`
returns `{ chunks, topSimilarity, sufficient, confidence,
hotlinesMatched, streetContext, paidFallback, paidFallbackNote }`.
Each chunk carries title, category, source URL, similarity, adjusted
similarity, and `costTier` (+ `noIdNeeded`, `noInsuranceNeeded`,
`walkIn`, `paidFallback` flags).

#### Cost-tier schema (`cost_tiers.mjs`, `backfill_cost_tiers.mjs`)

Every chunk carries `metadata.cost_tier` — `free` | `low-cost` |
`paid` | `private-pay` | `unknown` — plus access flags where the
text supports them: `no_id_needed`, `no_insurance_needed`,
`walk_in`. Classification is text-pattern matching + per-category
defaults (no model calls, so it is free and fast): the 82 chunks
already carrying `metadata.private_pay: true` become `private-pay`;
`free` / `no cost` / `no charge` → `free`; sliding scale and
Medi-Cal-accepted → `low-cost`; self-pay / out-of-pocket / private
insurance / PPO-accepted → `paid`; public programs (211, CES/HMIS,
shelters, food, benefits, gov-programs, …) default `free`; transit
and pets default `low-cost`; treatment categories (mental-health,
harm-reduction, health) default `unknown` rather than guessing a
paid facility is free. The document title is matched too (it often
carries "free"). New chunks get the same classification at load
time — every loader (`load_gateway.mjs`, the `load_*.mjs` round
loaders, `load_one.mjs`, `load_text_only_serverless.mjs`,
`refresh_housing_listings.mjs`) calls the shared classifier from
`cost_tiers.mjs`. Backfill counts, 2026-11-26 (7,096 chunks after the round-14 money load):
free 5,174, low-cost 554, paid 16, private-pay 90, unknown 1,262;
62 chunks carry an access flag. The `emergency-cash` category
(churches/funds giving emergency aid) defaults `free`, like other
public programs — the aid is free to the recipient.

#### Street context (standing rule, 2026-11-26)

The person asking is unhoused, likely has no money, no insurance,
possibly no ID and no phone. Offering a high-cost option is not
only useless, it's insulting — so the RAG enforces this in code on
every call, not by hoping the model figures it out (the query
embedding alone cannot know it):

- **Default exclusion:** `paid` and `private-pay` chunks are
  filtered out after `search_chunks()`, before the top-k slice.
  More candidates are fetched (up to 40) so the top-k stays full.
- **Free-first tiebreak:** among candidates within 0.03 adjusted
  similarity of each other (less than one keyword-hit step), free
  chunks come first, then walk-in / no-ID-needed ones
  (`sortStreetAware`). Deliberately a tiebreak, not a flat +0.15
  boost: a flat boost was tried first and broke two verified
  behaviors (bus directions lost transit from the top 3,
  pet-friendly shelters lost pets from the top 3), because most
  chunks are `free` and the boost swamped topic relevance.
- **Paid fallback:** only when NO free or low-cost option exists
  for the query may paid options appear — after the free/unknown
  ones, each flagged `paidFallback: true`, with the plain note
  "No free option was found in the database for this question. The
  options marked PAID below cost money — call 211 (dial 2-1-1) to
  ask about a free path to the same help." (`paidFallback` /
  `paidFallbackNote` on the result; the note is passed into the
  prompt via `buildChatPrompt({ paidFallbackNote })` and paid
  chunks are labeled `PAID, costs money` in the rendered context.)
- **Override:** `streetContext: false` is the explicit override
  for the rare case the person directly asks about paid/private
  options ("I have insurance, what private rehab takes PPO").
  With the default on, that same question still returns free
  options (Medi-Cal rehab, SSI) in the top 3.
- The existing boosts keep working alongside: hotline (+0.15),
  topic (+0.15 pets / +0.10 shelters), free-Narcan (+0.15),
  keyword (up to +0.16). Hotline-injected chunks bypass the paid
  filter on purpose — the number must reach the person.

- **Hotline boost:** safety/crisis phrasing (using alone, overdose,
  suicide, crisis, Narcan) boosts chunks containing the right number
  (+0.15) — Never Use Alone 800-484-3731, SafeSpot 1-800-972-0590,
  988, OC Links (855) 625-4657, 911 for overdose. If no returned
  chunk contains the number, the best matching chunk is looked up
  directly and injected. The number must reach the person.
- **Topic boost:** a question clearly about pets lifts `pets` chunks
  (+0.15); about shelters lifts `shelters` chunks (+0.10).
- **Keyword re-rank:** chunks containing the query's content words
  get up to +0.16.
- **Confidence bands** on the top similarity: `strong` ≥ 0.50,
  `weak` 0.25–0.50, `none` < 0.25. Real questions score 0.63–0.78 on
  strong categories; transit/mental-health questions legitimately
  score 0.24–0.44; pure gibberish still scores ~0.47, so a single
  cutoff cannot separate "weak but real" from nonsense — weak
  matches are answered from what was found, hedged plainly, with a
  number to call to confirm. Below 0.25 the answer says it doesn't
  know instead of guessing.
- **Per-category filter:** pass `category` to restrict to one
  `documents.category`.

Three known weak spots, all fixed and tested: "clean needles" now
ranks a harm-reduction chunk first (was an unrelated housing page);
"using alone" surfaces Never Use Alone at #1 (0.543 → 0.853
adjusted); "which shelters allow pets" now ranks a pets chunk first
(was a housing-policy page with no pets chunk in the top 3).

#### Retrieval gate (`gate.mjs`) — added 2026-11-26

The gate decides, per message, whether retrieval runs at all. A
person sometimes just chats with the model for company — no RAG
query and no web search is called for then. `chat()` runs the gate
first; plain conversation skips retrieval entirely and the model
just talks, with journals + history. When in doubt, retrieve: a
missed resource is worse than an extra search.

- **Hybrid, semantic-decides (Rose, 2026-11-26).** The message is
  embedded with the same tiny embedding model retrieval uses
  (qwen3-embedding-0-6b, no new model, no new key, no LLM call) and
  compared by cosine similarity (mean of top-3) to two small example
  sets — NEED examples and CHAT examples, embedded once per process
  and cached. The decision is on the MARGIN (needSim − chatSim):
  retrieve at adjusted margin ≥ +0.05, skip at adjusted margin
  ≤ −0.05 with chatSim ≥ 0.55, and the band in between is doubt,
  which retrieves. The absolute needSim is deliberately NOT a
  decision input — calibration showed short chat messages score high
  on it anyway ("hi" 0.607, "I need a good laugh" 0.553).
- **Keywords only AID the score.** A small boost (+0.03) to the
  margin, applied ONLY when the semantic side already leans need
  (margin ≥ 0) — i.e. the keyword agrees with the semantic read.
  Keywords alone NEVER force a retrieval: "I need a good laugh"
  contains "I need" but is semantically chat, gets no boost, and
  skips. Keywords absent NEVER block a retrieval: "My stomach has
  been empty since yesterday" has no need-keyword and still
  retrieves. Keywords NEVER veto a retrieval the semantic side
  wants (the MaXaM lesson: a keyword ban once blocked his tool
  calls — a keyword must never act as a ban on a capability).
- **Calibrated 2026-11-26** on 28 probe messages (see
  `test_gate.mjs`, which prints the per-message table): every NEED
  probe scored margin ≥ +0.066, every CHAT probe ≤ −0.076.
  Statements of need count as requests ("I'm cold and have nowhere
  to sleep" is a shelter request, not small talk). The gate returns
  the message embedding too, so a retrieving turn reuses it for the
  RAG search instead of embedding twice. If the embedding call
  itself fails, the gate falls back to retrieve (doubt default) —
  a gate failure never drops a resource request.
- Bilingual (EN + ES example sets and keyword patterns).

#### Live web (`live.mjs`, Tavily) — added 2026-11-26

When retrieval runs, the live-web leg runs WITH it, in parallel
(`retrieveRagWithLive()` starts the Tavily search at the same time
as the RAG embedding + vector search, so the reply isn't slowed
down by running them one after another). Every part is labeled
[DB] vs [LIVE] in the prompt; nothing is ever invented.

- **Tavily** (tavily.com, Rose's pick — built for AI agents/RAG):
  `POST https://api.tavily.com/search`, `Authorization: Bearer
  $TAVILY_API_KEY`, `search_depth: 'basic'` (1 credit),
  `max_results: 5`. Free Researcher plan: **1,000 credits/month,
  no credit card**, resets on the 1st — about 33 basic searches a
  day, one per retrieving chat turn. Key: sign in at
  https://app.tavily.com, copy the key (starts with `tvly-`), set
  `TAVILY_API_KEY` in `.env.local`. **The key does not exist yet.**
- **Without the key** the live leg falls back to re-fetching the
  DB's own source URLs live (`liveCheckSources`) and says so
  plainly: the stored chunk text is compared with the live page by
  checking up to 3 long sentences from the chunk (a single long
  probe fails when the live page puts its nav menu between the
  title and the body). If neither works, the result says what could
  not be searched. `tavilySearch()` fails clearly naming
  `TAVILY_API_KEY` when the key is missing, and names
  credits-exhausted / rate-limited (402/429/432) when the free
  plan runs out.
- `query_live.mjs` is the operator CLI for the same path
  (`--no-live` skips the live leg, `--json` for machine output).

#### "I need money fast" — variety with conditions (added 2026-11-26)

Rose: the answer is a RANGE of options, each with its conditions —
never one answer, never an assumption about the person's situation.
A GR application is ONE resource (they may or may not already
receive GR, and may or may not have already spent the monthly
allowance); gig work is another (depends on car, ID, phone, bank
account); churches/funds with emergency cash are another. Built
as three layers in `rag.mjs` + `prompt.mjs`:

1. **Marker lift:** for a money-need query, chunks whose text names
   a money option (General Relief, cash aid, emergency cash, gig
   work, the OC charities) get a lift (up to +0.10), so they surface
   instead of drowning under blank-form boilerplate (SAWS 1 /
   SSA-8000).
2. **Category diversity:** the returned top-k is diversified by
   category (`diversifyByCategory`) — best chunk per distinct
   category first, then fill by score — so the prompt context
   carries the range.
3. **Canonical-option guarantee** (`MONEY_GUARANTEES`, same pattern
   as the hotline guarantee): for each option type not already in
   the top-k, the closest chunk is looked up directly and injected.
   This is required, not optional — verified 2026-11-26 that NO
   General Relief chunk ranks in the top 100 by vector similarity
   for "I need money fast" (formal program language vs a colloquial
   urgent query), so no boost or diversity step could surface it.
   The GR lookup matches on the document TITLE (a text match pulls
   the closest chunk that merely mentions GR in passing — a CalFresh
   doc, the TAY guide — not the program itself). Injected: up to 2
   GR chunks (what it is + how to apply, with the 800-281-9799
   number), 1 gig-work chunk, 1 emergency-cash chunk. Paid chunks
   are never injected as a guarantee.
4. **Prompt rule** (terse, in the persona): give the RANGE, each
   with its conditions; never assume GR status or allowance spent;
   gig work needs a car or bike, ID, phone, bank account, background
   check; emergency cash is limited funds, one-on-one interview,
   usually needs an eviction or shut-off notice.

Round 14 load (2026-11-26, `sources_money.md` / `data_money/`):
9 docs / 75 chunks — 4 gig-work sources (DoorDash Dasher
requirements, Uber driver requirements LA, Wonolo vs Instawork,
JoRoute delivery/rideshare guide) and 5 emergency-cash sources
(CAP OC, South County Outreach, Share Our Selves, Salvation Army
OC and St. Vincent de Paul OC directory summaries — the
needhelppayingbills pages return 403 to this VM and were recovered
via a page-text fetch, noted in the manifest). New category
`emergency-cash` (34 chunks). Verified in Neon: 293 docs, 7,096
chunks, 7,096 embedded. **Still missing, stated plainly:** no
current monthly GR allowance amount is in the loaded text — the
only figure found is $355 (Oct 2016, via a third-party modeling
PR, stale, not loaded). The model must not state an amount; the
prompt tells it to have the person call 800-281-9799 to check.

### Prompt (`prompt.mjs`)

`buildChatPrompt({ user, journalUser, journalGeneral, ragChunks,
history, userFacts, message, ragConfidence, paidFallbackNote })` returns LangChain
messages. The system prompt encodes the peer voice and the standing
rules: on-the-level plain language; harm reduction without stigma,
lectures, or abstinence agendas; trauma-informed; Housing First;
**lead with free, always — never recommend a paid or private-pay
option; if one is in the sources, say the price plainly and who it
is actually for, never as if someone on the streets can use it**
(added 2026-11-26, alongside the free-Narcan-first rule); phone numbers and intake steps first, directions before map markers;
employment ONLY when the user asks — never pushed; forms are read
from its own database and walked through field by field, never
accessing an agency's systems, never submitted; never names case
workers in reviews, never verbatim reports; never a dealer
directory; and time-sensitive answers are dated — the BeWell
Orange sobering center has been closed since 2024, so it must NOT
send anyone there tonight (current route: Phoenix House Santa Ana
(714) 953-9373 business hours / (714) 752-0854 after hours, or OC
Links (855) 625-4657). Only numbers from the retrieved sources are
used; anything not in the sources is stated as unknown.

### Journals (`journals.mjs`, `journals_schema.sql`)

Two channels in one table, `journal_entries` (id UUID, user_id UUID
NULL, entry_text TEXT, entry_type session | learning | preference |
milestone, created_at, embedding vector(1024)):

- **Personal** (`user_id` = the user's UUID): the model's own
  journal of that person — what happened, what matters, what to
  remember. Readable plain language, first person, a few sentences,
  warm, no jargon, never clinical, never judgmental. The person can
  read their own journal.
- **General** (`user_id IS NULL`): what the model learned that is
  generally true — a service detail, a process, a pattern. NEVER
  personal data: no names, no phone numbers, no addresses, no case
  details. The writer refuses to put personal data in the general
  journal (programmatic guard in code + model instruction). General
  entries carry facts, not numbers — phone numbers live in the RAG,
  not in the journal.

`search_journal_entries(query_embedding, user_id, top_k)` returns
the top_k personal and top_k general entries, each scored
0.8 × similarity + 0.2 × recency (recency halves roughly every 30
days). `getJournalContext({ userId, queryEmbedding, limit })`
returns both channels labeled, for the prompt builder.
`summarizeToJournal({ userId, transcript, model })` asks the model
to write the personal entry, and separately a general entry ONLY
when something generally true was learned (otherwise it writes
nothing general).

Personal data NEVER goes in the public RAG chunks. Journal entries
are per-user (enforced in SQL: `user_id = p_user_id OR user_id IS
NULL`) and deleted with the user (`ON DELETE CASCADE`).

### Run the tests

```bash
cd ~/workspace/rag-oc-unhoused

# Retrieval — live Neon, 21 checks (6 queries + 2 weak spots + threshold)
node test_rag.mjs

# Street context — live Neon, 49 checks (7 queries + override +
# topic-relevance guards + tiebreak/fallback unit checks + prompt rule)
# No model calls: gateway embeddings + search_chunks() only.
node test_rag_street.mjs

# Journals — live Neon, 9 checks + 1 model-dependent (skipped without key)
node test_journals.mjs

# Chat error path (no key yet) — verifies chat() refuses instead of faking
node test_chat.mjs
# Live turn once the key lands:
node test_chat.mjs "where can I get Narcan in Orange County?"
# or: node chat.mjs "where can I get Narcan in Orange County?"
```

Test results, 2026-11-26 (all against real Neon): `test_rag.mjs`
**21 passed, 0 failed**; `test_rag_street.mjs` **49 passed, 0 failed**
(drug treatment, rehab with no money, shelter, Narcan, vet care, free
phone, job help — every top hit free or low-cost, no paid/private-pay
chunk in any top 3; the PPO/private-rehab question returns
private-pay Gratitude Lodge chunks only via the explicit
`streetContext: false` override, and free Medi-Cal rehab options
with the default on; bus/pets topic ranking survives street context);
`test_journals.mjs` **11 passed, 0 failed,
0 skipped** (the live model summarize test runs now that the key is
set — the model wrote a personal entry and a general entry with no
personal data in it); `test_chat.mjs` **live turns pass** (see below).
Journal tests create two test users and three test entries, then
delete all of them and verify 0 remain.

### Live model test — passing, with known model behaviors (2026-11-26)

```bash
node test_chat.mjs "where can I get Narcan in Orange County?"
node test_chat.mjs "how do I get into an emergency shelter in Orange County"
node test_chat.mjs "how do I take the bus from Santa Ana to Anaheim"
```

Each exercises the whole brain end to end: retrieval → journals →
prompt → Featherless model → reply with sources. Observed results:

- **Retrieval works:** Narcan top hit 0.711 (District Recovery
  Community guide), shelter top hit Illumination Health + Home,
  bus top hit OCTA Route 53. Sources returned with every reply.
- **The model thinks out loud in-band.** It emits reasoning before
  the answer, usually in `<think>...</think>` blocks — and the
  Featherless server drops the opening `<think>` tag, so the block
  arrives as thinking text ending in a lone `</think>`. `chat.mjs`
  strips both shapes (`stripThinkBlocks` + `stripThinking`) and the
  user only sees the answer. When the model *only* thinks and never
  answers, `chat()` retries once at a warmer temperature and flags
  `thinkingOnly` in the result.
- **A long, rule-heavy system prompt makes the thinking worse.**
  Verified live: the same question with a one-sentence system prompt
  and the RAG chunks in the human message got a direct one-sentence
  answer, while the long system prompt produced thinking-only replies
  4 times running. So `prompt.mjs` keeps the system message SHORT
  (compressed persona, all rules kept but terse) and puts the
  retrieved context in the final human message, next to the question.
- **maxTokens is 2048, not 1024:** the hidden think block eats
  tokens too, and at 1024 the visible answer was cut off
  mid-phone-number.
- **Grounding slips remain — the model invents specifics.** Observed
  live: an invented URL path (`fentanylisforeveroc.org/get-naloxone`
  — the real source is `/finding-help`), a claim that OC syringe
  services programs give Narcan away free (no authorized SEP operates
  in OC — verified), a CalRx price of $24 (the loaded text says
  $17.50), a wrong OCTA number (714-667-8900; the real one is
  (714) 636-7433), "RTA light rail", and OC snow shutting down bus
  lines. The prompt already says to use only numbers from the
  sources, but the model paraphrases loosely anyway. Mitigation in
  `chat.mjs`: every phone-like string in the reply is checked against
  the retrieved chunks (digit-normalized) plus the persona's safety
  numbers; an unverified number gets a plain "couldn't verify this
  number — double-check before you call" note appended to the reply
  and is listed in `unverifiedNumbers`. That is a guard, not a cure —
  the durable fix is grounding-focused examples in the SFT corpus
  (answer only from provided sources, quote numbers verbatim, say "I
  don't know" when the source lacks the detail).
- **One transient crash** in ~10 live calls (a Node crash right
  after a previous call; error text not captured, next call worked).
  Treat as flaky until seen again; the live path has no retry on
  transport errors yet.

### What is still blocked

Nothing is blocked on credentials for the core brain anymore — the
Featherless key and model ID are both set. Remaining work:

1. **Grounding in the SFT corpus** (above) — the biggest open item.
2. **Render deploy** — the server is built and boots locally
   (`npm start`, `GET /health` → `{"ok":true}`), but the Render Web
   Service is NOT created yet (needs the dashboard — see `DEPLOY.md`
   and the "App server" section below). Nothing is live on Render
   until the service is created and the TextBee webhook subscription
   is registered.
3. **Keys for the media clients** — Groq (STT), Gemini (Lyria
   music), fal.ai (video), Pollinations (images), OpenRouter (server
   TTS). Placeholders are in `.env.example`; each client fails
   clearly naming its missing env var until the key exists.
4. **Live model tests are held** — Rose said build first, no live
   model turns until she says so. The live-turn paths in
   `test_server.mjs` / `test_chat.mjs` / `test_sms_chat.mjs` are
   stubbed and ready; see "App server" below for the exact commands.
5. **SMS go-live blockers** — RCS-off retest on the gateway phone
   (Rose has not confirmed she turned RCS off); the gateway phone's
   battery was 13% and not charging as of 2026-11-26 ~18:55 PT.
6. **Peer-review system** — anonymous, optional, aggregated,
   moderated reviews of agencies (never naming case workers, never
   verbatim). Not started; only the official complaint processes are
   loaded in the RAG.

## App server — web login, chat, side-menu data, media (added 2026-11-26)

Everything below runs in the same server (`webhook.mjs`, `npm start`,
PORT env, default 3000). The webhook + health routes are unchanged
(see the "StreetChat app server" section above); these are the new
routes. Sessions are server-managed: the session token is a SHA-256
hash stored in Neon, sent as an HttpOnly `streetchat_session` cookie
(Secure only over HTTPS), never in `localStorage`. Web sessions last
30 days; SMS sessions 30 min inactivity / 8 h absolute max.

### Endpoints

| Route | What it does |
|---|---|
| `POST /api/auth/login` `{username, phrase}` | `loginUser` (Argon2id) → web session → HttpOnly cookie, returns the user (never the phrase or hash). Failures return the same generic message as `auth.mjs`: `Invalid username or personal phrase.` |
| `POST /api/auth/logout` | Revokes the session, clears the cookie |
| `GET /api/me` | Session check; 401 without a valid cookie |
| `POST /api/chat` `{message}` | Session required → `chat()` (RAG + journals + prompt → RoseG/StreetChat) → `{reply, sources, journalUsed, sufficient, confidence, topSimilarity, unverifiedNumbers}`. Fire-and-forget `summarizeToJournal` after the turn |
| `POST/GET/DELETE /api/stars` | Starred RAG resources: `{document_id or chunk_id, note?}` |
| `GET/POST/PATCH /api/goals` | Goals + progress entries. Goal: `title`, `kind` (housing-plan / short-term / long-term), `target`, `status`, `created_at` |
| `GET/POST/DELETE /api/contacts` | Address book: `name`, `phone`, `role` (e.g. case worker), `notes` |
| `GET/POST /api/appointments` | Appointments: `title`, `address`, `datetime`, `contact_id`, `notes`, `remind_via` (sms/web), `remind_at` |
| `GET /api/journal` | The calling user's own `journal_entries` only (personal channel). Never another user's, never the general journal mixed in unlabeled |
| `POST /webhooks/textbee`, `GET /health` | Unchanged (see above) |

All per-user rows are looked up by id AND `user_id` (ownership
enforced in SQL, like `storage.mjs`): another user's id returns 404.
Every endpoint returns 401 without a session.

### Tables (Neon `neondb`)

| Table | What it holds |
|---|---|
| `users` | Identity (Argon2id `password_hash`, lowercase `username`, disambiguator). No email/phone columns |
| `sessions` | Server-managed sessions (SHA-256 `token_hash` only, `channel` web\|sms, `channel_key` = phone for SMS) |
| `starred_resources`, `goals`, `goal_progress`, `contacts`, `appointments` | Side-menu data, all `user_id` FK with cascade (`menu_schema.sql`) |
| `journal_entries` | Dual journals (`user_id` NULL = general channel) |
| `user_files` | Per-user private folders in the `uploads` S3 bucket (`users/<user-id>/documents/`, `users/<user-id>/images/`) |
| `media_usage` | Per-user daily usage counts (`UNIQUE(user_id, kind, day)`) — the caps below |
| `media_jobs` | Async video jobs (status polling) |
| `sms_conversations`, `webhook_deliveries` | SMS login state machine; webhook idempotency keys |

### Reminders

`reminders.mjs` + `send_reminders.mjs --once`: sends due SMS
reminders via TextBee (reuses the `sms.mjs` send path) using the
user's latest SMS session `channel_key`. It is an exported function
plus a `--once` runner, not an always-on process — run it from cron
or on demand.

### SMS chat

`sms.mjs`: once a user is logged in by SMS, their message goes
through `chat()` (RAG + journals + prompt → RoseG/StreetChat) and
the reply is sent back by SMS, split into ≤150-char word-boundary
segments (max 5, overflow ends "… (more on the web)"). The login
state machine (greeting → username → phrase → session) is
untouched; only the logged-in message handling changed. Chat errors
return a short sorry fallback. Tests stub the send at the `sms.mjs`
boundary — no real SMS sends in tests.

### Journaling in production

`webhook.mjs` calls `summarizeToJournal()` fire-and-forget after a
web chat turn (and the SMS path does the same after a logged-in
exchange). The personal-data guard in `journals.mjs` is kept: personal
data never goes to the general journal.

### Media clients (`media.mjs`, `media_schema.sql`)

Caps are enforced BEFORE any paid call, and usage is recorded in
`media_usage` so they hold. Every client fails clearly naming the
exact missing env var when its key is absent — never a fake
image/audio/video, never a placeholder file presented as real.

| Client | Pick | Key | Cap / notes |
|---|---|---|---|
| TTS (server) | **HeyGen Voice Turbo on OpenRouter** — `heygen/heygen-voice-1-turbo:free`, `POST https://openrouter.ai/api/v1/audio/speech` | `OPENROUTER_API_KEY` | $0, 10 voices, 39 languages, 44.1 kHz mono PCM only (no mp3, no speed control), ≤5,000 chars/request, audio tags supported (`[sad]`, `[whispers]`, `[laughs]`). **Free variant ENDS Nov 30, 2026** — after that the paid model `heygen/heygen-voice-1-turbo` (~$4/M chars) takes over automatically (`OPENROUTER_TTS_MODEL` env override, defaults to the free ID; on 404/429 the paid model is tried). Fish Audio S2.1 Pro Free is the fallback, not the primary. Browser Web Speech API is the client-side $0 path (no server code). **Voices: Voice 1 = vincent, Voice 2 = noelle** (verified real HeyGen voice IDs; the UI shows only "Voice 1"/"Voice 2", never the names). Bilingual: Spanish and English, voice toggle + language work together |
| STT | **Groq Whisper** (free tier, no card) | `GROQ_API_KEY` | Client built; a tiny real transcription is tested ONLY if a key is present, otherwise reported untested-pending-key |
| Image | **Meta Muse Image on OpenRouter** — `meta/muse-image`, `POST https://openrouter.ai/api/v1/images` | `OPENROUTER_API_KEY` | **Per-user daily cap: 10 images ($0.01/image flat, max $0.10/user/day).** Agentic image generation from Meta (reasons before it renders); aspect ratios 1:1/16:9/9:16, png/jpeg/webp. Verified live 2026-11-27: real PNG bytes back, $0.01/image per the live endpoint record. **Fallback: Pollinations** (keyed, `POLLINATIONS_API_KEY`) — anonymous GET returns 401 since 2026-11-27; free secret key at enter.pollinations.ai/keys; generation draws on the account's Pollen balance. `generateImage(prompt)` tries Muse first, then Pollinations; the returned `model` field says which provider served it. Cloudflare Workers AI fallback (~173 FLUX images/day free) is NOT wired |
| Music | **Google Lyria via Gemini API** (`lyria-3.5`), $0.08/song | `GEMINI_API_KEY` | **Per-user daily cap: 2 songs.** Billing-enabled key required |
| Video | **HeyGen video-1 on OpenRouter** — `heygen/heygen-video-1`, async Videos API (`POST https://openrouter.ai/api/v1/videos`, poll `GET /api/v1/videos/{id}`, download `GET /api/v1/videos/{id}/content`) | `OPENROUTER_API_KEY` | **Hard per-user daily cap: 2 clips.** 5–30 s, 480p/768p/1080p/2K, 16:9/9:16/1:1/4:3/3:4/21:9, first-frame image-to-video, audio generated natively (no `generate_audio` parameter exists for this model). Pricing (live catalog SKUs, 2026-11-27): 480p $0.02/s, 768p $0.036/s, 1080p $0.10/s; a 5 s 480p clip costs $0.10. Verified live 2026-11-27: submit → done on first poll → real MP4 bytes downloaded. Completed videos are saved into the user's private files when an s3 client is passed to `getVideoJob` (result_url `user-file:<id>`); otherwise result_url holds the signed download URL, which expires. **Fallback: fal.ai MiniMax H3 Max Turbo**, async queue — price discrepancy flagged 2026-11-27: research said $0.015/sec (~$0.075 per 5-sec clip), but fal's own guide prices H3 Max at $0.08/sec at 768p ($0.40 per 5-sec clip); the Turbo variant's price was not separately confirmed — re-check fal's pricing before budgeting video |

Suno and Udio have NO public API (Suno invite-only beta, Udio
none); Sora has no API. Do NOT build on OpenAI audio models shutting
down (tts-1 etc. end Jan 6, 2027; whisper-1 Feb 26, 2027).

### What still needs keys (exact env vars + where to get them)

| Env var | Status | Get it at |
|---|---|---|
| `DATABASE_URL` | **Required now** — set | Neon owner connection string (in `.env.local`) |
| `TEXTBEE_API_KEY`, `TEXTBEE_WEBHOOK_SECRET`, `TEXTBEE_DEVICE_ID` | **Required now** — set | TextBee dashboard / `.env.local` |
| `FEATHERLESS_API_KEY`, `FEATHERLESS_MODEL` | **Required now** — set | Featherless dashboard; model `RoseG/StreetChat` |
| `GROQ_API_KEY` | Later (STT) | console.groq.com — free tier, no card |
| `OPENROUTER_API_KEY` | **Set** — covers server TTS + Muse image + HeyGen video-1 | openrouter.ai — prepaid |
| `GEMINI_API_KEY` | Later (Lyria music) | aistudio.google.com — billing-enabled |
| `FAL_KEY` | Later (video fallback) | fal.ai — pay-as-you-go |
| `POLLINATIONS_API_KEY` | Later (image fallback) | enter.pollinations.ai/keys — free secret key |

### Tests (all against real Neon; model boundary stubbed, no live model calls)

```bash
node test_server.mjs     # 35 passed: register test user, login over HTTP,
                         # stubbed chat turn (Narcan, sources returned),
                         # bad phrase fails generically, cleanup (revoke + delete)
node test_menu.mjs       # 78 passed: stars/goals/contacts/appointments/journal
                         # + reminders send-once, ownership at both layers,
                         # cleanup 0 rows remain
node test_sms_chat.mjs   # 28 passed: logged-in SMS → chat() (stubbed),
                         # segmentation, sorry fallback on chat error
node test_webhook.mjs    # 39 passed (re-run with stub chatFn)
node test_media.mjs      # 63 passed, 2 skipped (2026-11-27): caps enforced
                         # (music 2/day, video 2/day, image 10/day),
                         # missing-key errors name the env var; Muse image +
                         # HeyGen video-1 stubbed (request shapes, fallback,
                         # poll transitions, save-to-user-files) + ONE real
                         # Muse image ($0.01, real PNG bytes) and ONE real
                         # 5 s 480p HeyGen clip ($0.10, real MP4 bytes);
                         # Pollinations + Groq live paths skipped pending keys
node test_rag_street.mjs # 49 passed, 0 failed (see Brain section)
node test_rag.mjs        # 21 passed, 0 failed (regression)
node test_journals.mjs   # 11 passed, 0 failed
node test_auth.mjs       # 14 passed, 0 failed
```

**Live model tests — held until Rose says so.** When authorized:
`node test_server.mjs` live-turn path (currently stubbed),
`node test_chat.mjs "where can I get Narcan in Orange County?"`,
the SMS live turn in `test_sms_chat.mjs`. Note: Featherless 429s
("RoseG/StreetChat is temporarily at capacity") were seen
2026-11-26 ~19:43–19:44 PT — a 429 is a hard stop, do not retry.

### Render deploy — steps left (service NOT created)

Full detail in `DEPLOY.md` and `render.yaml` (Web Service, node,
free tier, `npm start`, healthCheckPath `/health`). Short version:

1. Push this folder to `thekloakedsignal-create/streetchat-auth`
   (last push predates the server pieces — push again first).
2. Render dashboard → New Web Service → from the repo. Start
   command `npm start`. Set the required-now env vars above.
3. Note the public URL, register the TextBee webhook subscription
   (deliveryUrl `https://<service>.onrender.com/webhooks/textbee`,
   events `["MESSAGE_RECEIVED"]` — exact curl in `DEPLOY.md`).
4. Stop the poller (`poll_textbee.mjs`) and test end to end with a
   real phone: web login → chat → SMS login → chat.

Do not claim anything is live on Render — it is not until the
service is created.
