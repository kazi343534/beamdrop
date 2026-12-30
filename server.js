'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const ROOM_TTL_MS = 30 * 60 * 1000;
const MAX_ROOMS = 5000;
const MAX_PEERS = 2;

const rooms = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

function securityHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
    'Content-Security-Policy':
      "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...extra,
  };
}

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, securityHeaders({ 'Content-Type': 'text/plain' })).end('Bad request');
    return;
  }

  if (pathname === '/') pathname = '/index.html';

  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, securityHeaders({ 'Content-Type': 'text/plain' })).end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, securityHeaders({ 'Content-Type': 'text/plain' })).end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(
      200,
      securityHeaders({
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css'
          ? 'no-cache'
          : 'public, max-age=3600',
      }),
    );
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, securityHeaders({ 'Content-Type': 'application/json' })).end('{"ok":true}');
    return;
  }
  serveStatic(req, res);
});

// Both WebSocket endpoints share the HTTP server, so route upgrades manually.
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 128 * 1024,
  perMessageDeflate: false,
});

// Encrypted WebSocket fallback for networks where a direct WebRTC path is blocked.
// Frames are relayed only for paired members of an existing room and are never stored.
const relayWss = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024,
  perMessageDeflate: false,
});
const relayRooms = new Map();

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname === '/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  } else if (pathname === '/relay') {
    relayWss.handleUpgrade(req, socket, head, (ws) => relayWss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});

function makeCode() {
  for (;;) {
    const bytes = crypto.randomBytes(CODE_LENGTH);
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i += 1) {
      code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    if (!rooms.has(code)) return code;
  }
}

function send(ws, message) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function broadcast(room, message, except) {
  for (const peer of room.peers) {
    if (peer !== except) send(peer, message);
  }
}

function leaveRoom(ws) {
  const room = ws.room;
  if (!room) return;
  room.peers.delete(ws);
  room.relayRequested = false;
  ws.room = null;
  if (room.peers.size === 0) {
    rooms.delete(room.code);
    log(`room ${room.code} closed`);
  } else {
    broadcast(room, { t: 'peer-left' }, ws);
    log(`peer left room ${room.code} (${room.peers.size} left)`);
  }
}

function log(message) {
  const time = new Date().toISOString().slice(11, 19);
  console.log(`[beam ${time}] ${message}`);
}

// Very small per-IP rate limit for room creation / joining. Signaling only.
const rate = new Map();

// Hosted platforms (Render, Fly, Cloudflare, etc.) terminate TLS at a proxy,
// so the socket address is the proxy; prefer the first forwarded client hop.
function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  const entry = rate.get(ip) || { start: now, count: 0 };
  if (now - entry.start > 60_000) {
    entry.start = now;
    entry.count = 0;
  }
  entry.count += 1;
  rate.set(ip, entry);
  if (rate.size > 10_000) {
    for (const [key, value] of rate) {
      if (now - value.start > 60_000) rate.delete(key);
    }
  }
  return entry.count > 40;
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.room = null;
  const ip = clientIp(req);

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.t !== 'string') return;

    switch (msg.t) {
      case 'create': {
        if (ws.room) return;
        if (rateLimited(ip)) {
          send(ws, { t: 'error', error: 'Too many attempts. Wait a minute and try again.' });
          return;
        }
        if (rooms.size >= MAX_ROOMS) {
          send(ws, { t: 'error', error: 'Server is busy. Try again shortly.' });
          return;
        }
        const code = makeCode();
        const room = { code, peers: new Set([ws]), createdAt: Date.now(), relayRequested: false };
        rooms.set(code, room);
        ws.room = room;
        ws.peerRole = 'sender';
        send(ws, { t: 'room', code });
        log(`room ${code} created`);
        break;
      }

      case 'join': {
        if (ws.room) return;
        if (rateLimited(ip)) {
          send(ws, { t: 'error', error: 'Too many attempts. Wait a minute and try again.' });
          return;
        }
        if (typeof msg.code !== 'string') return;
        const code = msg.code.trim().toUpperCase();
        const room = rooms.get(code);
        if (!room) {
          send(ws, { t: 'error', error: 'Room not found. Check the code and try again.' });
          return;
        }
        if (room.peers.size >= MAX_PEERS) {
          send(ws, { t: 'error', error: 'That room already has two devices.' });
          return;
        }
        room.peers.add(ws);
        room.relayRequested = false;
        ws.room = room;
        ws.peerRole = 'receiver';
        send(ws, { t: 'joined', code });
        broadcast(room, { t: 'peer' }, ws);
        log(`room ${code} joined`);
        break;
      }

      case 'signal': {
        if (!ws.room || !msg.data || typeof msg.data !== 'object') return;
        broadcast(ws.room, { t: 'signal', data: msg.data }, ws);
        break;
      }

      case 'relay': {
        if (!ws.room || msg.action !== 'request') return;
        if (ws.room.peers.size < 2) return;
        if (!ws.room.relayRequested) {
          ws.room.relayRequested = true;
          broadcast(ws.room, { t: 'relay', action: 'start' });
          log(`room ${ws.room.code} relay requested`);
        }
        break;
      }

      case 'leave': {
        leaveRoom(ws);
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => leaveRoom(ws));
  ws.on('error', () => leaveRoom(ws));
});

function relaySocketOpen(ws) {
  return Boolean(ws) && ws.readyState === ws.OPEN;
}

relayWss.on('connection', (ws, req) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    ws.close(1008, 'Bad request');
    return;
  }

  const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
  const role = url.searchParams.get('role');
  const room = rooms.get(code);
  const validRole = role === 'sender' || role === 'receiver';
  const roleInRoom = validRole && room && [...room.peers].some((peer) => peer.peerRole === role);
  if (!room || !validRole || !roleInRoom) {
    ws.close(4004, 'Room not found');
    return;
  }

  let pair = relayRooms.get(code);
  if (!pair) {
    pair = { sender: null, receiver: null };
    relayRooms.set(code, pair);
  }
  if (relaySocketOpen(pair[role])) {
    ws.close(4009, 'Relay role already connected');
    return;
  }

  pair[role] = ws;
  ws.relayCode = code;
  ws.relayRole = role;
  ws.isAlive = true;
  const otherRole = role === 'sender' ? 'receiver' : 'sender';
  const partnerOpen = () => (relaySocketOpen(pair[otherRole]) ? pair[otherRole] : null);

  const announceReady = () => {
    if (!relaySocketOpen(pair.sender) || !relaySocketOpen(pair.receiver)) return;
    const ready = JSON.stringify({ t: '_relay-ready' });
    pair.sender.send(ready);
    pair.receiver.send(ready);
  };

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data, isBinary) => {
    const other = partnerOpen();
    if (!other) return;
    // Client-side flow control normally keeps this tiny. Drop a wedged peer rather than buffer forever.
    if (other.bufferedAmount > 64 * 1024 * 1024) {
      ws.close(1013, 'Relay peer is congested');
      return;
    }
    other.send(data, { binary: isBinary });
  });

  ws.on('close', () => {
    if (pair[role] !== ws) return;
    pair[role] = null;
    const other = partnerOpen();
    if (other) other.send(JSON.stringify({ t: '_relay-peer-left' }));
    if (!relaySocketOpen(pair.sender) && !relaySocketOpen(pair.receiver)) relayRooms.delete(code);
  });

  ws.on('error', () => {});
  announceReady();
});

// Drop dead sockets so rooms do not linger after network drops.
const heartbeat = setInterval(() => {
  for (const ws of [...wss.clients, ...relayWss.clients]) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);
heartbeat.unref();

// Expire abandoned rooms.
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (now - room.createdAt > ROOM_TTL_MS && room.peers.size < MAX_PEERS) {
      for (const peer of room.peers) {
        send(peer, { t: 'error', error: 'Room expired. Start a new transfer.' });
        peer.room = null;
      }
      room.peers.clear();
      rooms.delete(room.code);
      log(`room ${room.code} expired`);
    }
  }
}, 60_000);
sweeper.unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  Beam is running`);
  console.log(`  local:   http://localhost:${PORT}`);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const addr of addresses || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        console.log(`  network: http://${addr.address}:${PORT}   (needs HTTPS for OPFS on real devices)`);
      }
    }
  }
  console.log('');
});
