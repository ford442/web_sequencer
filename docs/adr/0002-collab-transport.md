# ADR 0002: Collaboration transport between machines

**Status:** Accepted for the `webrtc` provider (#1597 P3, issue #1785)
**Date:** 2026-12-25
**Builds on:** the `CollabProvider` interface and the `local` provider ([docs/collab.md](../collab.md))
**Threat model:** [docs/collab.md § Threat model](../collab.md#threat-model-rooms-between-machines)

## Context

Two tabs already share one Yjs document over BroadcastChannel. The next step is two machines. The
transport has to carry Yjs updates and presence between browsers without a server that can read the
song, treat every peer as possibly hostile, and cost nothing to people who never open a room.

The project is GPL-3.0-or-later and is hosted as static files plus one small backend
(`storage.noahcohn.com`), so whatever signalling it needs has to be something one person can run.

## Decision

1. **WebRTC data channels in a full mesh**, for up to 8 people. No server holds the document.
2. **A provider in this repo** (`src/collab/providers/webrtc.ts`, `providers/webrtc/`) on the
   browser's own `RTCPeerConnection`, `WebSocket` and WebCrypto. Neither `y-webrtc` nor
   `y-protocols` is used, and no runtime dependency is added.
3. **A signalling relay in this repo** (`tools/collab-signal/`): one Node file on `ws`, in memory,
   that passes sealed SDP/ICE blobs between the sockets of one room.
4. STUN by default. TURN is configuration (`VITE_COLLAB_ICE_SERVERS`), not a shipped service.

### Options

| | `y-webrtc` 10.3.0 | `y-protocols` 1.0.7 on our own channels | In-repo provider (chosen) |
|---|---|---|---|
| Licence | MIT (fine with GPL-3.0-or-later) | MIT | GPL-3.0-or-later, ours |
| Bundle, without Yjs | 174 KB raw / 37.8 KB brotli | 9.8 KB raw / 3.0 KB brotli, plus our own channel, crypto and limits code | its own lazy chunk; size and budget in `dist-budget.json` (`collabWebrtcChunkMaxBytes`) |
| Dependencies | `simple-peer` 9.11.1 (Feb 2022), `lib0`, `y-protocols`; last release Dec 2023 | `lib0` (Yjs already has it) | none |
| Sealing with the room key | signalling and BroadcastChannel messages only. Document updates on the data channel rely on DTLS alone | none, by design | signalling and every data-channel frame |
| Room name | sent to the signalling server in clear | n/a | the server sees a hash |
| Limits on a peer | none: no size cap, no rate limit, no way to drop a peer for bad data | none; `readSyncStep2` applies an update directly and swallows the error | all of them, see the threat model |
| Presence | any peer can set or remove any other peer's state, JSON of any size | same | a peer can only set its own, at most 1 KiB |
| Read-only peers | no | message type only, no way to know who may write | editors prove it with a signature |

Measured with this repo's Vite (minified, `yjs` external) on the published packages; behaviour read from
their source.

The deciding points are the two rows in the middle. The threat model asks for a size cap, a rate
limit and validation on each message, for updates sealed with the room key, and for a role a peer
cannot claim falsely. In `y-webrtc` each of those is a change inside the library (its message
handler is not a public extension point), so we would own a fork of it and of `simple-peer`.
`y-protocols` is small and sound, but what it offers beyond the Yjs functions we already call is
the message framing we have to replace and an awareness protocol that lets peers speak for each
other.

### Why not

- **A relay that stores documents** (`y-websocket`, Hocuspocus): simpler for clients, but it is a
  service with storage and accounts to run, and either it can read songs or it cannot merge them.
  That is P5 proper.
- **WebTransport / WebSocket fan-out of sealed updates**: works without STUN/TURN, but every byte
  of every edit goes through the server. It stays possible: the link code (`PeerLink`) needs only a
  message channel.
- **MLS or another group-key protocol**: gives key rotation when somebody leaves. A room here is a
  link shared between friends; "make a new room" is the revocation story, and it is documented.

## Signalling: what it takes to run

The relay keeps `room → sockets` in memory and nothing else. There is no database, no account, no
state to back up, and a restart only interrupts people who are joining at that moment (open peer
connections do not go through it). It needs one TCP port behind the TLS proxy that already serves
the backend. `tools/collab-signal/README.md` has the systemd unit and the nginx location.

If the app is ever served with the CSP of [ADR 0001](0001-wam2-host.md) (`connect-src 'self'`), the
relay's `wss:` origin has to be added to `connect-src`.

## STUN and TURN

STUN tells a browser its public address. The default is two public STUN servers, which see the
address of everybody who joins a room, and nothing else. Most home networks connect with that. Two
people behind symmetric NATs (some mobile and company networks) do not; they need TURN, which relays
the encrypted traffic and costs bandwidth, so none is shipped. `VITE_COLLAB_ICE_SERVERS` takes a JSON
array of `RTCIceServer` for a deployment that has one.

## Consequences

- We maintain the protocol code: about 2,000 lines, comments included. It is covered by unit
  tests over an in-memory channel, a fuzz test, and an end-to-end test with real connections.
- Ed25519 in WebCrypto is required (Chrome 137, Firefox 129, Safari 17). An older browser gets a
  message in the panel; the rest of the app is unaffected.
- A full mesh sends each edit once per peer. At 8 people that is fine for song edits; it is the
  reason for the room size limit.
- `ws` is a development dependency of the app (tests run the relay) and the one production
  dependency of the relay.
