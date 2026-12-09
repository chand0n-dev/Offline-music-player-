# PulseDeck Security Guide

## 1. Server-Managed Mode vs. Personal Local-Key Mode
- **Server-Managed Mode (Recommended):** `GEMINI_API_KEY` is stored exclusively on the backend (Vercel Environment Variables or server `.env`) and is never transmitted to the frontend, HTML, JS bundles, or APK assets.
- **Personal Local-Key Mode:** Preserved for single-user personal devices. **Browser `IndexedDB` / `localStorage`, HTTPS, `<input type="password">` masking, and JavaScript obfuscation do NOT make a client-side API key secret.** Any script or browser extension running in that profile can read it. Never use Personal Local-Key Mode on a shared device or in a public distribution.

## 2. Vercel Deployment & Environment Variables
PulseDeck includes `vercel.json` and `api/index.js` so the hardened backend can run on Vercel over HTTPS.

Configure these **Vercel Project Environment Variables** (Production & Preview, never in `index.html`):
- `NODE_ENV=production`
- `HTTPS_COOKIES=true`
- `ENFORCE_HTTPS=true`
- `PULSEDECK_ACCESS_TOKEN=<random 32+ char secret>` (or `PULSEDECK_USERS=user1:<pass1>,user2:<pass2>`)
- `SESSION_SECRET=<random 32+ char secret>`
- `SESSION_VERSION=1`
- `GEMINI_API_KEY=<your restricted Gemini API key>`
- `GEMINI_MODEL=gemini-3.5-flash-lite`
- `ALLOWED_ORIGIN=https://<your-vercel-domain>` (exact origin, never `*`)
- `DAILY_QUOTA_PER_USER=200`
- `DAILY_TOKEN_QUOTA_PER_USER=100000`
- `DAILY_GLOBAL_QUOTA=1000`

Generate strong secrets locally with:
```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

## 3. Gemini API Key Restrictions (Google Cloud / AI Studio)
1. **Separate Keys per Environment:** Use separate keys for local development and production.
2. **API Restriction:** Restrict the key strictly to **Generative Language API** (`generativelanguage.googleapis.com`).
3. **Application / IP Restriction:**
   - For a fixed-IP Node server, restrict the server key by **IP address** (your server's egress IP).
   - For serverless platforms with dynamic egress IPs (such as Vercel), do **not** use HTTP referrer restrictions on a server key (server-to-server calls have no `Referer`); keep the key strictly server-side with **API restriction** + **billing/quota caps** in Google Cloud.
4. **Quota & Billing Caps:** Set daily request/token caps and billing budget alerts in Google Cloud Console as a hard backstop.

## 4. Key Rotation & Revocation
If a key or passcode is suspected of exposure:
1. **Revoke Immediately:** Delete or disable the exposed `GEMINI_API_KEY` in Google AI Studio / Google Cloud Console.
2. **Create & Deploy Replacement:** Generate a new restricted `GEMINI_API_KEY`, update `GEMINI_API_KEY` in Vercel Environment Variables (or `server/.env`), and redeploy/restart.
3. **Invalidate Active Sessions:** Rotate `SESSION_SECRET` and increment `SESSION_VERSION` (e.g. `1` -> `2`), and rotate `PULSEDECK_ACCESS_TOKEN` / `PULSEDECK_USERS`. All existing session tokens and cookies become invalid immediately.
4. **Personal Local-Key Mode:** Use **Remove key** in AI Music Manager and revoke the old key in Google AI Studio.

## 5. Abuse & Quota Monitoring
- Authenticated monitoring endpoint: `GET /api/metrics` (requires valid session) reports `metrics` (requests, cache hits, tokens, latency) and `security` (`authFailures`, `rateLimitHits`, `quotaHits`, `corsBlocked`, `csrfBlocked`, `invalidInputs`, `upstreamQuotaErrors`).
- `/health` intentionally returns only `{ ok: true, service: "PulseDeck AI" }` so unauthenticated callers cannot enumerate providers, models, or usage stats.
- The server emits `[SECURITY_ALERT]` log lines (without PII, keys, or prompts) when repeated auth failures, rate limits, quota exhaustion, CSRF blocks, or upstream `429` errors occur.
