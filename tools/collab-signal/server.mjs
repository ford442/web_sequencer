#!/usr/bin/env node
/**
 * Signalling relay for collab rooms (#1785): passes sealed notes between the
 * browsers of one room until they are connected to each other.
 *
 * It keeps `room → sockets` in memory and nothing else. What a note says is
 * AES-GCM ciphertext made in the browser (src/collab/providers/webrtc/
 * signalling.ts); this file never opens it, never logs it, and sends it only
 * to the one socket it is addressed to. It logs no room id and no address.
 *
 * Messages (JSON text):
 *
 *   → { t: 'join', v: 1, room }          first, within JOIN_TIMEOUT_MS
 *   ← { t: 'joined', id, peers: [id] }   your id, and who is there already
 *   ← { t: 'peer', id } / { t: 'left', id }
 *   → { t: 'signal', to, data }          a note for one peer
 *   ← { t: 'signal', from, data }
 *   ← { t: 'error', code }               full | refused, then the socket closes
 *
 * Run it: see README.md next to this file.
 */

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const VERSION = 1;

export const SIGNAL_LIMITS = Object.freeze({
  /** One message. An SDP with its candidates is 2–6 KB sealed. */
  messageBytes: 24 * 1024,
  /** People in a room. */
  roomSize: 8,
  /** Sockets on this server. */
  connections: 2000,
  /** Enough to call seven people at once. */
  messageBurst: 400,
  messagesPerSecond: 20,
  /** Notes are small; this is not a way to move files. */
  byteBurst: 1024 * 1024,
  bytesPerSecond: 16 * 1024,
  /** Unsent data towards one slow socket. */
  bufferedBytes: 1024 * 1024,
});

const JOIN_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
const PEER_ID = /^[A-Za-z0-9_-]{16}$/;
const SEALED = /^[A-Za-z0-9_-]+$/;

/** Without a list, only pages served from this machine may connect. */
const isLocalOrigin = (origin) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);

function bucket(burst, perSecond) {
  let tokens = burst;
  let last = Date.now();
  return (n) => {
    const now = Date.now();
    tokens = Math.min(burst, tokens + ((now - last) / 1000) * perSecond);
    last = now;
    tokens -= n;
    return tokens >= 0;
  };
}

/** The message, or null for anything this version does not know. */
function parse(data, isBinary) {
  if (isBinary) return null;
  let message;
  try {
    message = JSON.parse(data.toString('utf8'));
  } catch {
    return null;
  }
  if (message === null || typeof message !== 'object') return null;
  if (message.t === 'join') {
    return message.v === VERSION && typeof message.room === 'string' && ROOM_ID.test(message.room)
      ? { t: 'join', room: message.room }
      : null;
  }
  if (message.t === 'signal') {
    return typeof message.to === 'string' && PEER_ID.test(message.to)
      && typeof message.data === 'string' && SEALED.test(message.data)
      ? { t: 'signal', to: message.to, data: message.data }
      : null;
  }
  return null;
}

/**
 * @param {object} [options] see server.d.mts
 * @returns {Promise<{ port: number, stats(): { rooms: number, sockets: number }, close(): Promise<void> }>}
 */
export async function startSignalServer(options = {}) {
  const { port = 8787, host = '127.0.0.1', origins = null, onFrame = null } = options;
  /** @type {Map<string, Map<string, import('ws').WebSocket>>} */
  const rooms = new Map();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: SIGNAL_LIMITS.messageBytes,
    perMessageDeflate: false,
  });

  const send = (ws, message) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > SIGNAL_LIMITS.bufferedBytes) {
      ws.terminate();
      return;
    }
    const frame = JSON.stringify(message);
    onFrame?.('out', frame);
    ws.send(frame);
  };
  const refuse = (ws, code) => {
    send(ws, { t: 'error', code });
    ws.close(1008, code);
  };

  wss.on('connection', (ws) => {
    const takeMessage = bucket(SIGNAL_LIMITS.messageBurst, SIGNAL_LIMITS.messagesPerSecond);
    const takeBytes = bucket(SIGNAL_LIMITS.byteBurst, SIGNAL_LIMITS.bytesPerSecond);
    const joinTimer = setTimeout(() => refuse(ws, 'refused'), JOIN_TIMEOUT_MS);
    let room = null;
    let roomId = '';
    let id = '';
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    // A protocol error or an oversized message; `close` follows.
    ws.on('error', () => {});
    ws.on('message', (data, isBinary) => {
      onFrame?.('in', data.toString('utf8'));
      const message = takeMessage(1) && takeBytes(data.length) ? parse(data, isBinary) : null;
      // One wrong message is enough: our own client sends none.
      if (!message || (message.t === 'join') !== (room === null)) {
        refuse(ws, 'refused');
        return;
      }
      if (message.t === 'signal') {
        const to = room.get(message.to);
        if (to) send(to, { t: 'signal', from: id, data: message.data });
        return;
      }
      const existing = rooms.get(message.room);
      if (existing && existing.size >= SIGNAL_LIMITS.roomSize) {
        refuse(ws, 'full');
        return;
      }
      clearTimeout(joinTimer);
      roomId = message.room;
      room = existing ?? new Map();
      rooms.set(roomId, room);
      id = randomBytes(12).toString('base64url');
      send(ws, { t: 'joined', id, peers: [...room.keys()] });
      for (const other of room.values()) send(other, { t: 'peer', id });
      room.set(id, ws);
    });
    ws.on('close', () => {
      clearTimeout(joinTimer);
      if (!room) return;
      room.delete(id);
      for (const other of room.values()) send(other, { t: 'left', id });
      if (room.size === 0) rooms.delete(roomId);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);

  const http = createServer((request, response) => {
    const healthy = request.method === 'GET' && request.url === '/healthz';
    response.writeHead(healthy ? 200 : 404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    response.end(healthy ? 'ok\n' : 'not found\n');
  });
  http.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    const origin = request.headers.origin ?? '';
    const allowed = origins ? origins.includes(origin) : isLocalOrigin(origin);
    if (!allowed || wss.clients.size >= SIGNAL_LIMITS.connections) {
      socket.end(`HTTP/1.1 ${allowed ? '503 Service Unavailable' : '403 Forbidden'}\r\nConnection: close\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  });
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, host, resolve);
  });

  return {
    port: http.address().port,
    stats: () => ({ rooms: rooms.size, sockets: wss.clients.size }),
    close: async () => {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origins = (process.env.HYPHON_SIGNAL_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  const server = await startSignalServer({
    port: Number(process.env.PORT ?? 8787),
    host: process.env.HOST ?? '127.0.0.1',
    origins: origins.length > 0 ? origins : null,
  });
  console.log(`collab-signal: port ${server.port}, ${origins.length > 0 ? `${origins.length} allowed origin(s)` : 'pages on this machine only'}`);
  const stop = () => void server.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
