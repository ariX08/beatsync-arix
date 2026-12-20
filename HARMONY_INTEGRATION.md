# Harmony room server on Cloudflare

Harmony has a native listening-room UI and continues to play music through its
existing YouTube IFrame player. This package deploys only the room-coordination
service. The BeatSync Next.js client and its music-provider / upload pipeline
are not deployed.

## Architecture

- The Worker accepts `/health` and `/ws`.
- Each six-digit room code is routed to one named Durable Object.
- That Durable Object uses Cloudflare's hibernatable WebSocket API. Its sockets
  stay connected while the object is evicted from memory during idle periods.
- The existing BeatSync `RoomManager` continues to own queue validation,
  room permissions, chat history and scheduled playback state.
- The room backup is stored in the Durable Object's SQLite-backed storage and
  rehydrated after hibernation. Active WebSockets are reattached from their
  serialized connection attachments.
- Harmony performs initial clock calibration when joining, then sends steady
  NTP probes only while playback is active. A paused room becomes eligible
  for Durable Object hibernation after the initial calibration.

No Bun server, Render service, VM, R2 bucket, music provider, upload endpoint
or media storage is required for this deployment.

## Deploy from a terminal

Requirements: a Cloudflare account, Bun 1.3.8 or newer, Node.js 22
or newer, and access to this repository. Wrangler is pinned in the commands
below so the deployment is repeatable.

1. Open a terminal at the repository root.
2. Install this monorepo's workspace dependencies from the repository root:

   ```sh
   bun install --frozen-lockfile
   ```

3. Log in to Cloudflare:

   ```sh
   npx --yes wrangler@4.176.0 login
   ```

4. Move into the server package:

   ```sh
   cd apps/server
   ```

5. Run a local Worker preview:

   ```sh
   npx --yes wrangler@4.176.0 dev --config wrangler.jsonc
   ```

   Wrangler creates a local Durable Object simulation. Test
   `http://localhost:8787/health` before publishing.

6. Deploy:

   ```sh
   npx --yes wrangler@4.176.0 deploy --config wrangler.jsonc
   ```

   The first deployment applies the `v1` SQLite Durable Object migration.
   Keep the migration tag and class history in the config for future upgrades.

7. Verify the deployed health endpoint:

   ```text
   https://beatsync-harmony-rooms.<your-workers-subdomain>.workers.dev/health
   ```

   It should return JSON with `ok: true` and
   `runtime: "cloudflare-durable-objects"`.

8. The production WebSocket URL is:

   ```text
   wss://beatsync-harmony-rooms.<your-workers-subdomain>.workers.dev/ws
   ```

## Deploy using GitHub Actions

The repository includes `.github/workflows/cloudflare-rooms.yml`.

**Important while this PR is still open:** GitHub only enables
`workflow_dispatch` for workflow files that already exist on the repository's
default branch. Until this PR is merged, use the terminal deployment steps
above. After the workflow file is on the default branch:

1. In Cloudflare, create an API token with permission to deploy Workers and
   manage the account's Durable Objects. Use the narrowest permissions that
   allow Worker deployments and Durable Object namespace migrations.
2. In GitHub, open **Settings → Secrets and variables → Actions**.
3. Add repository secrets named `CLOUDFLARE_API_TOKEN` and
   `CLOUDFLARE_ACCOUNT_ID`.
4. Open **Actions → Cloudflare Harmony Rooms → Run workflow**.
5. Select `feat/harmony-youtube-room-mode` and run the workflow.

The verification job runs on pushes and pull requests. The deploy job runs
only when the workflow is manually dispatched.

## Optional origin allowlist

By default, the Worker accepts browser origins so that Vercel preview URLs can
be tested without editing the Worker for every preview deployment. For a
production deployment, set the Worker variable `ALLOWED_ORIGINS` to a
comma-separated list of exact browser origins, for example:

```text
https://auralmusic.vercel.app
```

Set it in **Cloudflare Dashboard → Workers & Pages → beatsync-harmony-rooms →
Settings → Variables and Secrets**. Include any production custom domain and
the specific Vercel preview origin you are testing. Do not include URL paths
or trailing slashes. Leave the variable unset only when you intentionally
want to permit all origins.

The current room protocol uses six-digit room codes and generated client IDs;
it does not implement account authentication. Treat room codes as shareable
access links, not as private accounts or a security boundary.

## Connect Harmony

In the Harmony Hub Vercel project, open **Settings → Environment Variables**.

Add this variable for the environment you are testing:

```env
VITE_BEATSYNC_WS_URL=wss://beatsync-harmony-rooms.<your-workers-subdomain>.workers.dev/ws
```

Select Preview while testing the Harmony PR deployment. Add the same variable
to Production when you are ready to publish the room feature. Save and
redeploy Harmony because Vite embeds `VITE_*` values at build time.

Do not set `HARMONY_MODE`, `DEMO`, `PORT`, `PROVIDER_URL` or R2/S3
credentials in Cloudflare. Those variables belong to the previous Bun-hosted
server path and are not used by this Worker.

## Test the complete flow

1. Open the Harmony preview and visit `/rooms`.
2. Create a room. The first connected participant receives host permissions.
3. Open the same six-digit room code in another browser profile or device.
4. Confirm both participants appear and chat messages are shared.
5. Add YouTube-supported tracks to the shared queue.
6. Start playback from the host and verify the second device schedules the
   same track. Test pause, seek, queue changes and a late join.
7. Pause playback and leave both room tabs connected. After the initial NTP
   calibration completes, the client stops its steady NTP messages. The
   Durable Object should become eligible to hibernate while its WebSockets
   remain connected. Send a chat message or resume playback to wake it.

YouTube may require a user gesture in each browser before playback can start.
That is a browser autoplay restriction, not a room-server failure.

## Operational notes

- A room is isolated to one Durable Object, so different room codes do not
  share process memory or broadcast traffic.
- Queue, chat, participant identity/admin flags and playback state are saved
  to Durable Object storage after state-changing actions and restored when the
  object wakes.
- A fully empty room is retained for up to 24 hours after its last socket
  closes. The alarm then clears the Durable Object's entire SQLite database
  and resets the room manager. Rejoining before that cleanup reuses the same
  room state.
- Hibernation discards in-memory state, not the durable room snapshot or
  healthy WebSocket connections. Cloudflare documents that an eligible,
  hibernated object does not accrue duration charges.
- Current Workers Free Durable Object allowances include 100,000 requests
  and 13,000 GB-seconds per day, plus 5 million SQLite row reads, 100,000 row
  writes per day and 5 GB total SQLite storage. Exceeding a Free allowance can
  cause further operations to fail rather than automatically switching to
  pay-as-you-go.
- Cloudflare counts incoming WebSocket messages at a 20:1 ratio for request
  billing; outgoing WebSocket messages are not charged as requests. During
  playback, each Harmony client sends two incoming NTP probes per 2.5-second
  interval, equivalent to about 144 billed request units per active
  listener-hour before joins, chat and playback commands. Those messages still
  execute JavaScript and contribute to duration usage, so monitor the
  dashboard if rooms become busy.
- Server-side liveness timer reaping is intentionally disabled in this
  runtime because timer callbacks prevent hibernation. Cloudflare delivers
  close/error events for disconnected sockets; browser clients reconnect with
  exponential backoff.
- This implementation deliberately keeps the existing BeatSync room protocol
  and room engine. It does not add media streaming or copy YouTube audio to
  Cloudflare.

## Local development

From `apps/server`:

```sh
npx --yes wrangler@4.176.0 dev --config wrangler.jsonc
```

For the Harmony frontend, use:

```env
VITE_BEATSYNC_WS_URL=ws://localhost:8787/ws
```
