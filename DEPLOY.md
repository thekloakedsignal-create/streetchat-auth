# Deploy StreetChat to Render

The code is ready to deploy. The Render service itself is **not** created
yet — that step happens in the Render dashboard (it needs a human to pick
the repo and confirm). Everything below is exact; follow it in order.

## 0. What you need first

- The `streetchat-auth` GitHub repo is up to date (push this folder first
  if the latest files are not pushed yet — see the repo's push procedure
  in the project README / snapshot-push reference).
- A Render account (free tier is fine for the demo).

## 1. Create the Web Service

1. In the Render dashboard: **New → Web Service → Build and deploy from
   a Git repository** → pick `thekloakedsignal-create/streetchat-auth`.
2. Settings (these match `render.yaml` in this folder):
   - **Name:** `streetchat`
   - **Region:** Oregon (or nearest; the Neon database is us-east-2, so
     US East is closest if offered)
   - **Branch:** `main`
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start` (runs `node webhook.mjs`)
   - **Plan:** Free
   - **Health Check Path:** `/health`
3. Click **Create Web Service**. Note the public URL, e.g.
   `https://streetchat.onrender.com`.

## 2. Set the environment variables

In the service's **Environment** tab, add these (copy the values from
`.env.local` — never commit them, never paste them anywhere public):

### Required now — the app does not boot or answer without these

| Variable | Value (from `.env.local`) |
|---|---|
| `DATABASE_URL` | Neon pooled connection string (owner role) |
| `TEXTBEE_API_KEY` | TextBee API key |
| `TEXTBEE_WEBHOOK_SECRET` | Webhook signing secret (same value used when registering the webhook below) |
| `TEXTBEE_DEVICE_ID` | Gateway phone device id (`6b08d28696bbd64a70f31d14`) |
| `FEATHERLESS_API_KEY` | Featherless API key (verified working) |
| `FEATHERLESS_MODEL` | `RoseG/StreetChat` |
| `OPENROUTER_API_KEY` | Server TTS (HeyGen Voice Turbo) + image (Meta Muse) + video (HeyGen video-1) |
| `TAVILY_API_KEY` | Live web search (free Researcher plan, 1,000 credits/month) |

### Needed later — add when the key exists

| Variable | What it unlocks | Where to get the key |
|---|---|---|
| `GROQ_API_KEY` | Speech-to-text (Groq Whisper, free tier, no card) | console.groq.com |
| `GEMINI_API_KEY` | Music generation (Google Lyria, $0.08/song, billing-enabled) | aistudio.google.com |
| `FAL_KEY` | Video generation fallback (MiniMax via fal.ai, ~$0.08/sec at 768p — re-check fal's pricing before budgeting; the research file's $0.015/sec is stale) | fal.ai |
| `POLLINATIONS_API_KEY` | Image generation fallback (Pollinations — **now requires a key**; anonymous calls return 401 since 2026-11-27) | enter.pollinations.ai/keys (free secret key) |

### Optional

| Variable | Notes |
|---|---|
| `OPENROUTER_TTS_MODEL` | Overrides the TTS model (default: free HeyGen `heygen/heygen-voice-1-turbo:free`; set to `heygen/heygen-voice-1-turbo` once the free tier ends Nov 30, 2026) |
| `TEXTBEE_PHONE_NUMBER` | Gateway SMS number, informational (`+14242673552`) |
| `PORT` | Render sets this automatically; do not set it yourself |

The server fails clearly (naming the missing variable) if a required-now
var is absent. Media clients fail clearly naming their own missing key
and never fake an image, song, or clip.

## 3. Register the TextBee webhook

After the first deploy, register the subscription so incoming texts reach
the server (the secret must match `TEXTBEE_WEBHOOK_SECRET` exactly):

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

Replace `<service>` with the real service name from step 1. (Or do the
same in the TextBee dashboard: Webhooks → Add Webhook.) Free plan allows
5 subscriptions.

**After registering, stop the poller** (`poll_textbee.mjs`) — the webhook
is the production path. Running both would process the same message twice.

## 4. Test end to end

1. `curl https://<service>.onrender.com/health` → `{"ok":true}`.
2. Text the gateway number `(424) 267-3552` from another phone, log in
   with a real account (username + personal phrase), and ask something
   (e.g. where to get free Narcan). RCS must stay off on the gateway
   phone — TextBee is SMS-only.
3. Web: open the landing page, log in, ask a question; check the reply
   comes back with sources.
4. Check `GET /webhooks/notifications` in the TextBee API if a delivery
   ever looks lost.

## 5. Reminders + housing-listings refresh (already scheduled)

- The weekly OCHA housing-listings refresh runs Fridays 10:30 PT
  (`oc-housing-listings-refresh` cron) — it runs from this machine, not
  from Render.
- Appointment SMS reminders are sent by `node send_reminders.mjs --once`
  — run it on a schedule (cron) once the service is live; it is not an
  always-on process.

## 6. What is NOT live yet

- The Render service itself (steps 1–3 above).
- Live model turns are held until Rose says to test (build first).
  The test suites use stubbed model boundaries; the live-turn commands
  are in the README.
- Music/video generation need their keys (table above) and are capped
  per user per day (2 songs, 2 clips) even once keyed.
