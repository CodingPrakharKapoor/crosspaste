# Will the Render relay work for all Chrome Web Store users?

## Short answer

**Yes, but with caveats.** The relay URL you hardcoded
(`wss://crosspaste-relay.onrender.com`) will work for every user who
installs your extension from the Web Store — they all connect to the same
relay. But you need to understand the limits and plan for scale.

## How it works today

Every device (extension + phone) connects to the same Render-hosted relay:

```
User A's laptop  ──┐
User A's phone   ──┤
User B's laptop  ──┼──►  wss://crosspaste-relay.onrender.com  (one server)
User B's phone   ──┤
User C's phone   ──┘
```

Each pair joins a **different room** (the 6-char pairing code). The relay
routes messages only within a room, so User A's clips never reach User B.
The relay **cannot decrypt** anything (E2E encrypted) — it just forwards
opaque ciphertext blobs.

## What works fine

| Concern | Answer |
|---|---|
| **Privacy between users** | ✅ Each user pairs with a unique 6-char code. Different rooms = isolated. Relay sees only encrypted bytes. |
| **Reliability for a few users** | ✅ Render free tier handles ~100 concurrent WebSocket connections easily. If you have <50 users, zero issues. |
| **E2E encryption** | ✅ Each pair generates their own AES-256 key. No shared key across users. |
| **Catch-up buffer** | ✅ 60-second buffer per room. If a device reconnects within 60s, it gets missed clips. |

## What you need to watch

### 1. Render free tier limits

| Limit | Free tier | Impact |
|---|---|---|
| Concurrent connections | ~100 (soft) | If you exceed this, new connections get refused. Users see "Offline". |
| Hours/month | 750 | If the relay runs 24/7, that's ~720 hours — barely fits. Exceed = relay sleeps until next month. |
| Cold starts | 15-min idle → sleep | If no traffic for 15 min, Render sleeps the service. First connection takes ~30s to wake it. Subsequent connections are instant. |
| Memory | 512 MB | Each WebSocket uses ~50 KB. 100 connections = 5 MB. Fine. |

**Fix for cold starts:** the relay sleeps after 15 min of inactivity. When
a user connects, the first WebSocket handshake takes ~30s (Render wakes
the service). The extension already has reconnect-with-backoff, so it
will retry and succeed once the relay is awake. To **prevent** sleep,
upgrade to Render's paid tier ($7/month) which keeps the service always-on.

### 2. No authentication on the relay

Currently anyone who knows (or guesses) a 6-char room code can join that
room. With 6 characters from a 31-char alphabet, there are ~887 million
possible codes — guessing is impractical, but a determined attacker could
scan. Since all data is E2E encrypted, even if they join the room they
can't decrypt your clips (no key). They could only inject garbage.

**For a public Web Store release**, consider adding:
- Rate limiting per IP (already done: 60/min).
- Room expiry: rooms that have had no members for 5 min get deleted.
- Optional: a room password (separate from the encryption key).

### 3. No relay monitoring

Right now you have `/health` which returns `ok`. For a public release, add:
- `GET /stats` → active rooms, total connections, messages/minute.
- Alerting if the relay goes down (UptimeRobot, free).

### 4. Scaling beyond ~100 users

If the extension gets popular, the free Render tier won't cut it. Options:

| Option | Cost | Capacity |
|---|---|---|
| Render free | $0 | ~100 connections |
| Render paid (1 instance) | $7/mo | ~500 connections |
| Render paid (2 instances + load balancer) | $21/mo | ~1000 connections |
| Fly.io / Railway | ~$5–10/mo | similar |
| Self-hosted VPS (Hetzner, DigitalOcean) | $4–6/mo | ~1000+ connections |

The relay is stateless (rooms are in-memory, catch-up is 60s), so
horizontal scaling with a load balancer + sticky sessions works.

## Recommendation for Web Store launch

1. **Keep the hardcoded relay URL** (`wss://crosspaste-relay.onrender.com`)
   for now. It works for the first ~50 users with no issues.

2. **Upgrade to Render paid ($7/mo)** before you have >50 users. This
   removes cold starts and the 750h/month cap. The relay will be
   always-on.

3. **Add a privacy policy** (template in
   `docs/chrome-web-store-publishing.md`) that discloses:
   - Clips are E2E encrypted (AES-256-GCM).
   - The relay (Render, US region) sees only encrypted ciphertext + room
     code + timestamps.
   - No data is stored at rest. Catch-up buffer is 60 seconds max.

4. **Make the relay URL configurable** (it already is — the extension
   popup has a relay URL input). If you ever need to migrate the relay,
   users can update the URL without reinstalling the extension.

5. **For enterprise / privacy-conscious users:** add a note in the docs
   that they can self-host the relay (it's just `node server.js`) and
   point their extension + phone at their own URL.

## Bottom line

The Render relay **will work for all Web Store users** as long as you
stay under ~100 concurrent connections. The free tier is fine for
launching and testing. Upgrade to $7/mo paid when you have real traffic.
The E2E encryption means even the relay operator (you) can't read user
data — so hosting it on Render is not a privacy problem.
