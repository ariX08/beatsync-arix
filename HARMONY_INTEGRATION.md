# Harmony room server on Cloudflare

Harmony has a native listening-room UI and continues to play music through its
existing YouTube IFrame player. This package deploys only the room-coordination
service. The BeatSync Next.js client and its music-provider / upload pipeline
are not deployed.

## Architecture

- The Worker exposes `/health`, protected room HTTP endpoints and `/ws`.
- A single registry Durable Object issues room codes and decides which rooms
  exist. The Worker checks this registry **before** it addresses a room
  Durable Object, so an arbitrary six-digit URL cannot allocate a room.
- Each issued room code is routed to one named SQLite-backed room Durable
  Object. Pending rooms expire after 15 minutes; empty rooms are retained for
  up to 24 hours before cleanup.
- A newly created room returns a random, one-time creator capability. Only
  that capability can make the first WebSocket connection and claim host
  permissions. The registry stores only its SHA-256 hash.
- The Worker verifies Cloudflare Turnstile for room creation and applies
  global, per-IP, per-room and per-action rate limits. A room accepts at most
  40 concurrent listeners.
- The room Durable Object uses Cloudflare's hibernatable WebSocket API. Its
  sockets stay connected while the object is evicted from memory during idle
  periods.
- The existing BeatSync `RoomManager` owns queue validation, permissions,
  chat history and scheduled playback state.
- Harmony performs initial clock calibration when joining, then sends steady
  NTP probes only while playback is active.

No Bun server, Render service, VM, R2 bucket, music provider, upload endpoint
or media storage is required for this deployment.

## Deploy the Worker

Requirements: a Cloudflare account, Bun 1.3.8 or newer, Node.js 22 or newer,
and access to this repository.

1. Open a terminal at the repository root and install the monorepo dependencies:

   ```sh
   bun install --frozen-lockfile
   ```

2. Authenticate Wrangler:

   ```sh
   npx --yes wrangler@4.176.0 login
   ```

3. Move into the server package and deploy:

   ```sh
   cd apps/server
   npx --yes wrangler@4.176.0 deploy --config wrangler.jsonc
   ```

   The config contains the SQLite Durable Object migrations. The registry
   class is added in migration `v2`; do not remove or rename historical
   migration tags/classes when deploying updates.

4. Verify the public health endpoint:

   ```text
   https://beatsync-harmony-rooms.<your-workers-subdomain>.workers.dev/health
   ```

   It should return JSON with `ok: true`. Health is intentionally public and
   does not expose room contents.

## Lock the Worker to your website's origin

This is the most important domain setting. The Worker fails closed unless an
exact `Origin` header matches `ALLOWED_ORIGINS`.

In **Cloudflare Dashboard → Workers & Pages → beatsync-harmony-rooms →
Settings → Variables and Secrets → Variables**, add:

| Variable | Value |
|---|---|
| `ALLOWED_ORIGINS` | `https://auralmusic.vercel.app` |

Use the actual canonical origin where Harmony is served. If you later use a
custom domain, replace the value with that exact origin, for example
`https://music.example.com`. If both origins are intentionally supported,
list both separated by a comma:

```text
https://auralmusic.vercel.app,https://music.example.com
```

Do not add a path, trailing slash, wildcard, or preview-domain pattern. Add a
specific preview origin only while you are actively testing that exact
deployment. Remove it before production use. Save the variable and redeploy
the Worker so the active version uses the allowlist.

**Important security note:** browser `Origin` validation is a useful
cross-site boundary, not identity or authentication. Non-browser clients can
forge an Origin header. Room creation therefore also requires Turnstile, and
room allocation/joining/actions have independent limits. A six-digit room code
is still a shareable invitation after the room has been opened.

## Protect room creation with Turnstile

1. In Cloudflare Dashboard, open **Turnstile** and create a widget for the
   Harmony website.
2. Choose the hostname(s) where Harmony is actually deployed. Use the exact
   production hostname; add a preview hostname only if you need to test it.
3. Use the managed challenge mode. The application sends the action
   `room_create`; the Worker verifies both the action and the hostname.
4. Copy the widget's **site key**. In the Harmony Vercel project, add this
   environment variable:

   ```env
   VITE_BEATSYNC_TURNSTILE_SITE_KEY=your-turnstile-site-key
   ```

5. In Cloudflare's Worker settings, add the Turnstile **secret key** as a
   secret named `TURNSTILE_SECRET_KEY`. Never put the secret key in a
   `VITE_*` variable, GitHub source, or browser code.

Room creation intentionally returns a configuration error until the secret
key and frontend site key are both configured.

## Connect Harmony in Vercel

In **Vercel → Harmony Hub project → Settings → Environment Variables**, add:

```env
VITE_BEATSYNC_WS_URL=wss://beatsync-harmony-rooms.<your-workers-subdomain>.workers.dev/ws
VITE_BEATSYNC_TURNSTILE_SITE_KEY=your-turnstile-site-key
```

Use Preview while testing the Harmony PR, and Production only when you intend
to publish it. Set the matching Worker `ALLOWED_ORIGINS` value for each
origin you test. Vite embeds `VITE_*` values at build time, so save and
redeploy the Harmony frontend after changing them.

The Harmony YouTube IFrame players also set `origin` to
`window.location.origin` and use YouTube's privacy-enhanced host. This
identifies the embedding origin to the IFrame API; the Worker allowlist is the
server-side control for room coordination. It does not bypass YouTube's own
embed, availability, autoplay or mobile-background policies.

## Layered room-abuse limits

The registry currently applies fixed-window limits:

| Operation | Limit |
|---|---:|
| Room creation, all visitors | 25 per 10 minutes |
| Room creation, per IP | 3 per 10 minutes |
| Room joins, all visitors | 240 per minute |
| Room joins, per IP | 15 per minute |
| Same IP joining the same room | 5 per minute |
| Room lookups, per IP | 90 per minute |

Each connected participant has additional per-action limits (per minute):
chat 10, add-song 12, queue reorder 20, play/pause 30, admin/permission
changes 10, and sync 20. NTP clock probes and liveness responses are excluded
from the human-action limits so synchronization continues normally. A room
also has a 40-listener cap.

These are abuse-reduction limits, not a promise that a public endpoint can
never be attacked. Monitor Worker errors, Durable Object usage and Turnstile
analytics. Tighten thresholds if the site receives abuse. IP limits can be
less precise for visitors behind shared carrier or school networks.

## Test the complete flow

1. Open the deployed Harmony preview and visit `/rooms`.
2. Complete the Turnstile check and create a room. The server returns the
   code and one-time creator capability; only that browser tab can claim the
   first host connection.
3. Open the same code in another browser or device after the host has entered.
4. Confirm the participants appear, then test chat, queue changes, play,
   pause, seeking and late joining.
5. Try a made-up code such as `000000`. The server should return
   `Room not found` and must not create a room Durable Object.
6. Try opening a pending code from a second browser before its creator. The
   server must reject it.
7. Pause playback and leave both room tabs connected. After initial clock
   calibration, the room object should be eligible to hibernate. Chat or resume
   playback wakes it.

YouTube may require a user gesture in each browser before playback can start.
That is a browser autoplay restriction, not a room-server failure.

## Operational notes

- The room registry is the only place that can issue codes. Guessing a
  six-digit number cannot create a room object.
- Room codes become joinable once the creator's first connection succeeds.
  This feature does not implement account-based membership.
- Queue, chat, participant identity/admin flags and playback state are saved
  to Durable Object storage and restored after hibernation.
- A fully empty room is retained for up to 24 hours, then the registry entry
  and room storage are removed.
- Server-side liveness timer reaping is disabled in the Cloudflare runtime
  because timer callbacks prevent WebSocket hibernation.
- No audio bytes or direct media URLs are relayed through this Worker. Every
  listener plays the video in their own browser's YouTube IFrame.
- Background audio is ultimately controlled by the browser, operating system
  and YouTube's embed policies. Media Session metadata and controls improve
  supported browsers, but a web page cannot force every mobile browser to keep
  a YouTube IFrame playing after the app is backgrounded or the screen locks.

## Local development

From `apps/server`:

```sh
npx --yes wrangler@4.176.0 dev --config wrangler.jsonc
```

For local Harmony development, use:

```env
VITE_BEATSYNC_WS_URL=ws://localhost:8787/ws
VITE_BEATSYNC_TURNSTILE_SITE_KEY=the-local-test-site-key
```

Keep local development origins separate from production. Do not set production
secrets in local source files or commit them.
