# Harmony room server mode

This is a server-only integration. The Next.js app in `apps/client` is not
needed for Harmony.

## What runs

- BeatSync `apps/server`: existing room membership, participant presence,
  admin permissions, chat, NTP probes, scheduled play/pause and late-join sync.
- Harmony Hub: room UI, shared queue metadata and playback through its existing
  YouTube IFrame player.

The BeatSync server sends only room state and playback commands. It does not
download, store, proxy or stream music in this mode.

## Deployment

Deploy the existing BeatSync server (root Dockerfile) to a host that supports
Bun and long-lived WebSockets. Keep a single server process/instance because
the existing `GlobalManager` stores live rooms in process memory.

Set:

```env
HARMONY_MODE=1
DEMO=0
```

No `apps/client` deployment, `PROVIDER_URL`, R2 bucket, S3 credentials or
music-upload configuration is required. Expose port `8080` and route
WebSockets to `/ws`.

Configure Harmony with the public WebSocket endpoint:

```env
VITE_BEATSYNC_WS_URL=wss://rooms.example.com/ws
```

For local development, use `ws://localhost:8080/ws`.

## Protocol

Harmony queue entries are normal BeatSync `AudioSourceType` objects whose
`url` contains an opaque `aural:` metadata token. The server stores and
broadcasts these tokens without fetching them. The existing `PLAY`,
`PAUSE`, `SYNC`, `NTP_REQUEST`, `REORDER_AUDIO_SOURCES`, chat and presence
messages remain the transport contract.

In Harmony mode, `PLAY` skips BeatSync's audio-load barrier and immediately
uses the existing room scheduler. Each Harmony client decodes the queue
metadata and schedules its own YouTube IFrame. The queue is limited to 100
entries and is ephemeral.

## Limitations

Room state is in memory. A server restart clears active rooms, and multiple
independent server instances would not share rooms. Do not horizontally scale
this server without adding shared room routing/state.
