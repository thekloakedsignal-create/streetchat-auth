# StreetChat API Research — Free & Cheap Options

Researched 2026-11-27. Prices verified from provider pricing/docs pages or from roundups that cite them, checked Oct–Nov 2026. Prices move — re-check before committing budget. Nothing here was signed up for; no keys were created.

Zero-budget context: Node backend on Neon Postgres, demo on Render free tier (512 MB RAM, sleeps after 15 min idle, 750 hrs/mo). Mobile-first. The chat model is RoseG/StreetChat on Featherless via LangChain. $100 in Neon AI Gateway credits exists (embeddings draw on it).

---

## TOP PICKS (one line each)

| Category | Top pick | Price / free tier |
|---|---|---|
| TTS | **Web Speech API (browser) for $0, + OpenRouter Fish Audio S2.1 Pro Free as server fallback** | $0 in-browser; $0 via OpenRouter free model |
| STT | **Groq Whisper (free tier, no card)** | Free: 8 hrs audio/day; then $0.04/hr (turbo) |
| Image | **Pollinations (free, no key)** | $0, no key; runner-up Cloudflare Workers AI (~173 FLUX images/day free) |
| Music | **Google Lyria via Gemini API** | $0.08/song; runner-up MusicGen on Replicate ~$0.041/run (non-commercial) |
| Video | **MiniMax H3 Max Turbo via fal.ai** | $0.015/sec (~$0.075 per 5-sec clip). Nothing is genuinely free. |
| Calendar | **Local (Neon table) first; Google Calendar API if the user signs in with Google** | $0 either way |

---

## 1. TEXT-TO-SPEECH (TTS)

### The $0 option most people miss: the browser itself
- **Web Speech API (`speechSynthesis`)** — built into every mobile browser. $0, no key, no server, no data leaves the phone. Voices are the device's own (iOS/Android system voices). Quality is decent, not premium. Works on iOS Safari and Chrome Android. **For a mobile-first demo, this is the right default for reading StreetChat's replies aloud.**
- **Edge-TTS** (Python lib) — free, no key, but **unofficial**: it calls Microsoft's web TTS endpoint without a contract. Can break or be rate-limited at any time. Good for prototyping, not a dependency to build on.
- **gTTS** — free, unofficial (Google Translate TTS). Same caveat as Edge-TTS.

### OpenRouter TTS (checked FIRST, as asked)
OpenRouter has a real TTS collection, all through the standard OpenRouter API key (prepaid credits, no free tier for paid models — but free `:free` models exist). Prices found on openrouter.ai model pages, Nov 2026:
- **Fish Audio S2.1 Pro Free — $0 (FREE)**. Same synthesis as the paid S2.1 Pro, no production latency/availability guarantees. This is the cheapest server-side TTS that exists: free, through the one OpenRouter key.
- **Google Gemini 3.8 Flash TTS — $0.50/M input tokens + $9/M output tokens** (~$0.0135/min of speech). Top-used TTS on OpenRouter by volume. Intro pricing through Dec 31, 2026; doubles Jan 1, 2027.
- **Google Gemini 2.5 Flash TTS — $0.50/M in + $10/M out.**
- **Canopy Labs Orpheus 3B — $7.00/M characters.** Open, expressive English TTS.
- **Speechify Simba 3.5 — $11.25/M characters.**
- **Fish Audio S1 / S2 Pro — $15/M UTF-8 bytes.** S2 Pro has natural-language style direction.
- **AssemblyAI TTS 1 — $15/M characters.**
- **ByteDance Seed Audio 1.0 — $0.15/minute** of generated audio.
- Note: OpenRouter TTS uses the same API shape as its chat API; the audio endpoint returns MP3/WAV. One key covers TTS, STT, and image gen — worth having for that reason alone.

### Hosted TTS providers
- **ElevenLabs** — Free plan: **$0, 10,000 credits/month (~10 min high-quality speech, ~20 min on Turbo/Flash models)**, API works on Free, 3 custom voices. Catches: **non-commercial use only, attribution required, no rollover**. Paid: Starter $6/mo (30k credits), Creator $22/mo. Best quality voices available; too small a free allowance for real use, and the non-commercial term matters for a public-facing app.
- **Deepgram Aura** — TTS via Deepgram: **Aura-1 $0.015/1k chars, Aura-2 $0.030/1k chars**. The $200 signup credit (below) covers TTS too.
- **Google Cloud TTS** — **Free every month: 4M chars Standard/WaveNet voices, 1M chars Neural2 and Chirp 3 HD.** Paid: $4/1M Standard, $16/1M Neural2, $30/1M Chirp 3 HD, $160/1M Studio. Catch: **billing must be enabled** (card on file); you are auto-charged past the free amount. The 4M free chars/month is the most generous recurring TTS free tier anywhere — roughly 4,000+ minutes of speech a month.
- **Azure AI Speech (F0 tier)** — **Free: 500,000 neural chars/month.** Paid: Neural $15/1M chars, Neural HD $22/1M. Smaller free tier than Google, but a real permanent free tier.
- **OpenAI TTS** — tts-1 $15/1M chars, tts-1-hd $30/1M, gpt-4o-mini-tts ~$0.0144/min. **No free tier. AVOID for new work: OpenAI announced tts-1, tts-1-hd and gpt-4o-mini-tts shut down Jan 6, 2027**, replaced by realtime-only models.
- **AssemblyAI TTS** — $15/M characters (same as OpenRouter listing). No separate free tier beyond the $50 signup credit (see STT).

### Self-hosted TTS (free, no per-use cost)
- **Kokoro-82M** — Apache 2.0 (commercial OK), 82M params, 54 preset voices, best-sounding open TTS. Runs on CPU (~6x real-time on Apple Silicon CPU, 2–4 GB RAM). Served via Kokoro-FastAPI (OpenAI-compatible endpoint).
- **Piper** — tiny (~50 MB/voice), real-time on a Raspberry Pi, clear but robotic. GPL-3.0 code.
- **Kitten TTS** — 25 MB model, edge-device friendly, newer.
- **Render free-tier reality check:** Render free gives 512 MB RAM and sleeps after 15 min idle. Kokoro + faster-whisper together will not fit comfortably in 512 MB (Kokoro wants 2–4 GB; faster-whisper large-v3-turbo ~1.5 GB). A small Whisper `tiny`/`base` + Piper might squeeze in, but it is fragile. Self-hosting is a **later, paid-hosting** option (a $5–7/mo VPS or Fly.io 1 GB machine), not a Render-free option. The browser Web Speech API is the zero-server answer for the demo.

### TTS ranking
1. **Web Speech API (browser) — $0.** Top pick for the demo: no key, no server, no cost, works on the phones users actually have.
2. **OpenRouter Fish Audio S2.1 Pro Free — $0.** Runner-up: server-side, free, one key already in the stack.
3. Google Cloud TTS — best recurring free allowance (4M chars/mo) if a card can go on file.
4. ElevenLabs Free — best quality, but 10 min/mo and non-commercial.

---

## 2. SPEECH-TO-TEXT (STT)

### OpenRouter STT (checked FIRST, as asked)
All through the standard OpenRouter API key, priced per second of audio:
- **OpenAI Whisper Large V3 Turbo — $0.000003/sec ($0.011/hr)** via DeepInfra/Prime Intellect/Groq. Cheapest hosted transcription found anywhere.
- **Whisper Large V3 — $0.000008/sec ($0.029/hr).**
- **OpenAI whisper-1 — $0.0001/sec ($0.36/hr)** (served by OpenAI).
- **Fish Audio Transcribe 1 / Transcribe 1 Pro — $0.0001/sec**, with speaker labels and emotion cues on Pro.
- **NVIDIA Parakeet TDT 0.6B v3 — $0.0015/min ($0.09/hr).**
- OpenRouter STT is pay-as-you-go on prepaid credits; no free tier, but at $0.011/hr the cost is negligible for a demo.

### Hosted STT providers
- **Groq Whisper — TOP PICK.** Free plan, **no card required**: 20 requests/min, 2,000 requests/day, **7,200 audio seconds/hour and 28,800 audio seconds/day (8 hours/day)** for both `whisper-large-v3` and `whisper-large-v3-turbo`. 25 MB file cap on free. Paid (Developer plan): **turbo $0.04/audio hour, v3 $0.111/audio hour**. OpenAI-compatible endpoint (`api.groq.com/openai/v1/audio/transcriptions`). 8 free hours a day is more than a demo will ever use.
- **Deepgram** — **$200 one-time signup credit, no card, no expiry** — about 43,000 min of Nova-3 pre-recorded at the promotional $0.0043/min (regular $0.0077/min streaming; pre-recorded $0.0043/min promo). Nova-3 is the most accurate general model. One-time credit, not recurring — but $200 lasts a very long time at these rates.
- **AssemblyAI** — **$50 one-time signup credit, no card, no expiry.** Universal-2 $0.15/hr ($0.0025/min), Universal-3.5 Pro $0.21/hr ($0.0035/min), streaming $0.15–$0.45/hr. Cheapest full-featured paid STT per minute. $50 ≈ 200+ hours.
- **Cloudflare Workers AI** — **10,000 Neurons/day free** (see §3): Whisper $0.0005/audio min (41.14 neurons/min) → **~243 min/day free**; Whisper-large-v3-turbo same price. Deepgram Nova-3 also available there at $0.0052/min. No card needed for the free daily allowance.
- **Google Cloud STT** — V1: **first 60 min/month free**, then $0.016/min (standard) or $0.003/min dynamic batch. V2 has no free tier. Billing must be enabled.
- **Azure AI Speech (F0)** — **5 audio hours/month free** (real-time; batch not included). Paid: real-time $1/hr, fast $0.36/hr, batch $0.18/hr.
- **OpenAI transcription** — gpt-4o-mini-transcribe $0.003/min, gpt-transcribe $0.0045/min, Whisper $0.006/min. No free tier. **Avoid for new work: whisper-1, gpt-4o-transcribe, gpt-4o-mini-transcribe and the diarize variant all shut down Feb 26, 2027**; replacements are gpt-transcribe and gpt-live-transcribe ($0.017/min).
- **ElevenLabs Scribe** — STT draws from the same 10k free credits (330 credits/min ≈ 30 min/month on free). Not a good STT value.

### Self-hosted STT
- **faster-whisper** — open source, runs Whisper locally, CPU-friendly for small models. `base`/`small` fit in modest RAM; `large-v3-turbo` ~1.5 GB. Same Render-free caveat as TTS: tight in 512 MB, fine on a small VPS later.
- **whisper.cpp** — same, C++ port, very light for `tiny`/`base`.

### STT ranking
1. **Groq Whisper — free, no card, 8 hrs/day.** Top pick. Zero cost, generous, OpenAI-compatible.
2. **OpenRouter Whisper Large V3 Turbo — $0.011/hr.** Runner-up: cheapest paid rate, one key already in the stack, no separate signup.
3. Deepgram — $200 one-time credit, best accuracy.
4. Cloudflare Workers AI — 243 free min/day, same account as image gen.

---

## 3. CREATIVE STUDIO — IMAGE GENERATION

- **Pollinations — TOP PICK. $0, no API key, no signup.** `GET https://gen.pollinations.ai/image/{prompt}?model=flux&width=1024&height=1024` returns an image; also OpenAI-compatible (`/v1/images`). Models include FLUX, Turbo, Kontext, Seedream, Nano Banana. Free models cost nothing with no rate limit tied to auth; anonymous use has a rate limit. For browser use, register the app domain once at enter.pollinations.ai (free) so requests are auto-authed by referer; server-side calls need no registration. Also does text, audio and video via the same host. Catches: **FLUX's licence restricts commercial use**; no SLA, no uptime guarantee; it is a community-funded free service, so treat it as a demo dependency with a fallback. Zero-auth also means no usage tracking per user — add your own per-user limits.
- **Cloudflare Workers AI — RUNNER-UP. 10,000 Neurons/day free** (official pricing page, updated 2026-11-18), $0.011/1,000 Neurons beyond. FLUX.1-schnell costs 4.80 neurons per 512×512 tile + 9.60 per step → a 1024×1024 4-step image ≈ 58 neurons → **~173 images/day free**. Also FLUX.2-dev, FLUX.2-klein, Leonardo Phoenix/Lucid Origin. Needs a Cloudflare account + API token; no card for the free allowance. This is the only recurring, SLA-backed free image allowance from a major vendor.
- **OpenRouter image models — yes, OpenRouter offers image generation** (50+ models, `GET /api/v1/images/models`). Real billed costs measured by OpenRouter, Sep 2026: **gpt-image-2 $0.006/image (cheapest measured), FLUX.2-klein-4B $0.014, Riverflow v2.5 Fast $0.0176, FLUX.2-pro $0.03, Qwen Image 3 $0.03, Seedream 5.5 $0.02, Recraft V4.1 $0.035**. No free tier — prepaid credits. One key for text, TTS, STT and images.
- **fal.ai** — pay-per-use, no subscription, no permanent free tier (reported ~$10–20 signup credits, not advertised on their pricing page; credits expire). FLUX.1 schnell **$0.003/megapixel (~$0.003 per 1024×1024 image)**, FLUX.2 klein 4B $0.005/MP, FLUX.2 pro $0.03, Nano Banana $0.0398/image, Nano Banana Pro $0.15/image. 1,000+ models behind one key. New accounts limited to 2 concurrent requests.
- **Replicate** — pay-per-use, no free tier (granted credit allows a few requests/min without a payment method). FLUX schnell ~$0.003/image, FLUX dev/pro a few cents. Best async job API (submit → poll/webhook).
- **Hugging Face Inference Providers** — **free accounts now get effectively NO monthly inference credits** (HF's own pricing page lists free = "None"; one source still lists $0.10/mo — either way, not a usable free tier). PRO is $9/mo and includes $2/mo credits. Image gen is billed at the underlying provider's rate with no markup. Not a free route anymore.
- **Stability AI / Ideogram / Leonardo** — all paid/subscription; Stability offers signup credits (amount not verified on their page — not relied on here). Leonardo is also available through Cloudflare Workers AI (above) and fal.ai.
- **Black Forest Labs FLUX (direct API)** — ~$0.008/image (schnell) via their own API; fal.ai and Cloudflare are cheaper routes to the same models.

### Image ranking
1. **Pollinations — $0, no key.** Top pick for a zero-budget demo.
2. **Cloudflare Workers AI — ~173 FLUX images/day free.** Runner-up: recurring, reliable, one account also covers Whisper + MeloTTS.
3. OpenRouter gpt-image-2 — $0.006/image, best quality-per-cent if paying.
4. fal.ai FLUX schnell — $0.003/image, cheapest paid.

---

## 4. CREATIVE STUDIO — MUSIC GENERATION

Honest headline: **there is no good free music-generation API.** The two best-known services (Suno, Udio) have no public self-serve API and no downloads on free plans. The workable routes are Google Lyria and open models.

- **Google Lyria (Gemini API) — TOP PICK. $0.08 per song** (Lyria 3.5 / Lyria 3 Pro, full song with vocals; Lyria 3 Clip, 30 sec, $0.04). Official, pay-as-you-go API through Google's Gemini API / Vertex AI, one API key. This is the only official, affordable, per-song API with vocals. Needs a Google Cloud account with billing enabled.
- **MusicGen (Meta, open weights) via Replicate — RUNNER-UP. ~$0.041/run** (~$0.498/min of audio). Text- or melody-conditioned, stereo, up to ~30 sec per run typically. **Licence catch: weights are CC-BY-NC 4.0 — non-commercial use only.** Fine for a nonprofit demo; not for anything sold. No free tier on Replicate, but an account with granted credit can run a few predictions/min without a payment method. Also runnable free on Hugging Face Spaces demos (queue delays, not an API) or self-hosted (needs a GPU with 8 GB+ VRAM — not Render free).
- **ElevenLabs Music — $0.15/min of music.** API works on paid plans only; the Free plan's music (3 min) is web-app only, no API access. Paid Starter $6/mo unlocks the API. Good quality, commercial licence on paid plans.
- **Stable Audio 3.0 (Stability AI) — $0.08/track**, up to 6 minutes, instrumental only (no vocals).
- **Suno — NO public API.** Developer platform (platform.suno.com) is invite-only beta since July 2026, no public docs/prices. Suno MCP (Oct 2026) connects an assistant to your own Suno account — not a backend API. Consumer plans: Free 50 credits/day (~10 songs), **no downloads**; Pro $10/mo, 2,500 credits (~500 songs) but only **20 downloads/month** → $0.50 per downloadable song. Do not plan the studio around Suno.
- **Udio — NO public API** (unofficial wrappers only). Free: 100 credits/mo, 10/day cap, 3 full-length songs/day. **Downloads are gone entirely** (since Oct 2025) — songs stay in Udio's player. Standard $10/mo, 2,400 credits. Not usable as an app backend.
- **Mubert API — NO free tier.** Trial $49/mo for 100 generations ($0.49 each); Startup $199/mo. The free Mubert Render web plan (25 tracks, 5 MP3 downloads/mo) is a website, not an API. Too expensive; skip.
- **Soundraw / Beatoven.ai** — subscription tools with no published API price; Beatoven's model is resold on fal.ai at $0.10/request. Not recommended as a primary.
- **AIVA** — subscription-based, no API pricing found; skip.

### Music ranking
1. **Google Lyria — $0.08/song.** Top pick: official API, vocals, per-song pricing.
2. **MusicGen on Replicate — ~$0.041/run.** Runner-up: cheapest, but non-commercial licence and no vocals.
3. ElevenLabs Music — $0.15/min, needs a paid plan for API access.

---

## 5. CREATIVE STUDIO — VIDEO GENERATION

Honest headline: **nothing is genuinely free.** The cheapest real prices are $0.015–$0.03/sec; a 5-second clip costs $0.075–$0.15 at the cheapest, $0.40–$2+ at the premium end. Budget video as a capped feature (e.g. a few clips per user per day), not unlimited.

Cheapest per-second rates (verified Oct–Nov 2026):
- **MiniMax H3 Max Turbo via fal.ai — $0.015/sec — TOP PICK.** A 5-sec clip ≈ **$0.075**. Text- or image-to-video. Cheapest production-quality route found.
- **Luma Ray 3.2 (Luma API) — $0.012/sec at 360p draft** (pre-release rates, Luma says they may change), 540p $0.03, 720p $0.06, 1080p $0.24. The 360p draft rate is the cheapest published number anywhere, but it is a low-res draft and provisional.
- **Pika 2.5 (Pika API) — $0.02/sec at 480p**, $0.04 at 720p, from $0.06 at 1080p. Catch: requires a **$10/month membership, which returns $10 of API credits** — so effectively $10 buys 500 sec of 480p video.
- **Grok Imagine 1.5 Lite via Runway API — $0.02/sec at 480p**, 720p $0.03, 1080p $0.14.
- **Runway Gen-4 Turbo — $0.05/sec; Gen-4.5 — $0.12/sec.** Runway's API also resells ~20 model families at $0.01/credit (one key reaches most of the cheap end).
- **Wan 2.5 via fal.ai — $0.05/sec** (open model, good quality). Wan 2.1 on Replicate $0.09/sec at 480p, $0.25 at 720p.
- **Kling** — fal.ai is the cheapest no-subscription route: Kling 3.0 Standard **$0.084/sec silent / $0.126/sec with audio**, Pro $0.112/$0.168; Kling 4.0 ~$0.157/sec (≈$0.79 per 5-sec 720p clip). Kling's own Standard plan ($8.80/mo, 660 credits) is ~$0.67 per 5-sec 720p clip.
- **Google Veo 3.1** — **$0.40/sec with native audio, Fast $0.12/sec, Lite $0.08/sec** (via Gemini API / Vertex AI). Best quality + dialogue + native audio; premium price. $300 GCP trial credit exists for new accounts.
- **Luma Ray 3.2 at 1080p — ~$0.24/sec.** **Runway Gen-4.5 — $0.12/sec.**
- **Pollinations video** — Pollinations' unified API also lists video generation (same free endpoint family as its image API). Specific models/pricing were not verified on their pages — treat as a possible $0 fallback to test, not a committed route.
- **Sora — NO API.** OpenAI removed the Sora Videos API on Sep 24, 2026. Do not plan around it.
- **HunyuanVideo (Tencent, open weights)** — available on Replicate/fal.ai as a hosted model; no verified per-second price found in this pass — check live before budgeting. Self-hosting needs a strong GPU; not Render-free.
- **Hailuo/MiniMax Video-01** — via fal.ai/Replicate at roughly MiniMax rates above.

### Video ranking
1. **MiniMax H3 Max Turbo via fal.ai — $0.015/sec.** Top pick: cheapest real production clip (~$0.08 per 5 sec).
2. **Pika 2.5 — $0.02/sec at 480p.** Runner-up: cheapest with a simple flat membership.
3. Luma Ray 3.2 360p draft $0.012/sec — cheapest number, but draft quality and provisional pricing.
4. Veo 3.1 Fast $0.12/sec — quality pick when it matters.

### Video cost control (important for the build)
Video is the only studio feature that can eat a budget in minutes. Recommend: server-side per-user daily cap (e.g. 2–3 short clips/day), lowest resolution by default, async job queue (submit → poll → notify), and a hard monthly spend cap on the fal.ai account.

---

## 6. SIDE-MENU FEATURES — APIs or local?

Most of these are **local features — no third-party API needed or wanted.** The data already lives (or should live) in Neon, under the user's own account, which is also the privacy-correct answer for this population.

| Menu item | API needed? | Answer |
|---|---|---|
| **Starred resources** | No | Local. A `starred_resources` table in Neon: user_id + RAG document_id + note. Starring a RAG entry is a one-row write. |
| **Journal** | No | Local. Already exists: the dual journals (per-user + general) in Neon. |
| **Goals & progress** | No | Local. A `goals` table in Neon: user_id, title, target date, steps, status. Progress is computed from its own rows. |
| **Address book** | No | Local. A `contacts` table in Neon: user_id, name, phone, role (case worker, clinic, shelter...), notes. Phone numbers are user data — they stay in the private user folder, never in the public RAG. |
| **Calendar & reminders** | Optional | Local first: an `appointments`/`reminders` table in Neon (date, time, address, case worker, notes) + SMS reminders via the existing TextBee gateway. **Google Calendar API** is the only free external option: free, generous quota (~1M queries/day default), but it needs the user to sign in with a Google account (OAuth) — many StreetChat users won't have one, and the spec forbids requiring an external account. So: build local calendar/reminders, offer Google sync as an opt-in later. |
| **Creative studio** | Yes | Covered in §3–5 above. Generated files go in the user's private folder (`users/<id>/creations/` in the `uploads` bucket), never in the public RAG. |

No API was invented for any of these. Local-first is the correct architecture here.

---

## 7. WHAT TO WIRE FIRST (recommended order)

1. **Voice in the chat (free):** Web Speech API TTS in the browser (read replies aloud) + Groq Whisper STT (mic button → transcribe → send as text). Both $0, no new billing, no server load. Groq key is the only new key.
2. **Images (free):** Pollinations, with Cloudflare Workers AI as fallback when Pollinations is slow/down. Both $0.
3. **Music ($0.08/song):** Google Lyria via Gemini API, capped per user per day.
4. **Video ($0.075/clip):** MiniMax H3 Max Turbo via fal.ai, capped hard (2–3 clips/user/day), async.
5. **Side menu:** all local Neon tables; Google Calendar sync only as a later opt-in.

### Keys the build will need (one per provider)
| Provider | Key / signup | Cost to start |
|---|---|---|
| Groq | console.groq.com API key | $0, no card |
| OpenRouter | openrouter.ai API key (prepaid credits) | $0 to create; pay-as-you-go (Fish S2.1 Pro Free TTS + Whisper Turbo STT are ~$0) |
| Pollinations | none (register domain at enter.pollinations.ai for browser use) | $0 |
| Cloudflare | Cloudflare account + API token (Workers AI) | $0 for 10k neurons/day |
| Google (Lyria + Veo) | Google Cloud / Gemini API key | billing enabled; $0.08/song Lyria |
| fal.ai | fal.ai API key (`FAL_KEY`) | pay-as-you-go; ~$10–20 signup credits reported |
| Google Calendar (later, optional) | Google Cloud OAuth client | $0 |

### Things NOT to build on
- **OpenAI audio models** (tts-1/whisper-1/gpt-4o-mini-tts): shutting down Jan–Feb 2027.
- **Suno / Udio as backends**: no public API; Udio has no downloads at all.
- **Sora API**: removed Sep 2026.
- **Hugging Face Inference Providers free tier**: effectively $0 now — not a free route.
- **Self-hosted Kokoro/faster-whisper on Render free tier**: won't fit in 512 MB RAM; revisit on a small VPS.
- **Mubert API**: $49/mo minimum, no free tier.
- **ElevenLabs free plan for anything user-facing**: 10 min/mo, non-commercial, attribution required.

---

## Sources (checked 2026-11-27)
- openrouter.ai model pages: TTS collection, Whisper-1 / Whisper-Large-V3-Turbo / Whisper-Large-V3, Fish Audio S1, AssemblyAI TTS-1, image-generation comparison (Sep 2026, real billed costs)
- developers.cloudflare.com/workers-ai/platform/pricing (read directly; updated 2026-11-18)
- groq.com rate limits / models (via reviews verified Oct–Nov 2026): Whisper free tier 28,800 audio-sec/day, $0.04/hr turbo
- deepgram.com/pricing (via reviews, Nov 2026): $200 credit, Nova-3 $0.0043/min promo
- assemblyai.com/pricing (via reviews, Nov 2026): $50 credit, Universal-2 $0.15/hr
- elevenlabs.io/pricing (via reviews, Nov 2026): Free 10k credits/mo, non-commercial
- cloud.google.com text-to-speech + speech-to-text pricing (via reviews, Oct–Nov 2026): 4M free TTS chars, 60 free STT min
- azure.microsoft.com/en-us/pricing/details/speech (F0: 5 hrs STT, 500k TTS chars)
- pollinations.ai / github.com/pollinations + enter.pollinations.ai (free, no key; gen.pollinations.ai)
- fal.ai pricing (via reviews, Nov 2026): FLUX schnell $0.003/MP, MiniMax H3 Max Turbo $0.015/s, Kling rates
- techsy.io, aibizhub.io, 8frame.co, forasoft.com (video per-second comparisons, Oct–Nov 2026)
- genmagic.co/blog/suno-api (Oct 2026): Suno invite-only; Lyria $0.08/song; Stable Audio $0.08/track; ElevenLabs Music $0.15/min
- anchorterminal.com (MusicGen on Replicate ~$0.041/run, CC-BY-NC; Mubert API $49/mo, no free tier; Beatoven no published price)
- udio.com/pricing, suno.com/pricing (via reviews, Oct–Nov 2026)
- openai.com pricing/deprecations (via reviews, Nov 2026): audio shutdown dates Jan 6 / Feb 26, 2027; Sora API removed Sep 24, 2026
- github.com/will-assistant/open-speech, devhandbook.io, whateverfi.com (Kokoro-82M/Piper/faster-whisper self-hosting)

## Correction (2026-11-26, verified by the parent against OpenRouter's own docs)

**TTS primary is HeyGen Voice Turbo (free) on OpenRouter, not Fish Audio.** Model `heygen/heygen-voice-1-turbo:free`, endpoint `POST https://openrouter.ai/api/v1/audio/speech` with `OPENROUTER_API_KEY`. Free ($0), 10 default voices, 39 languages, 44.1 kHz mono PCM output only (no mp3, no speed control), up to 5,000 characters per request, audio tags supported (`[sad]`, `[whispers]`, `[laughs]` etc.). **Free variant ends November 30, 2026** — rate-limited, no uptime guarantee. After that, paid model `heygen/heygen-voice-1-turbo` at ~$4 per million characters. Fish Audio drops to fallback. Note: TTS models live in OpenRouter's separate speech-models catalog, not the general `/v1/models` list — a general catalog check will not show them. The browser Web Speech API remains the client-side $0 TTS path (no key).
