// End-to-end encryption checks.
//
// 1. Forced relay transfer while a Playwright WebSocket route sits between the
//    receiver and Beam's relay server. Everything the relay forwards is
//    inspected: only the public-key handshake ("eckey") and AES-GCM envelopes
//    ("enc") may appear in text frames, binary frames must be ciphertext, no
//    nonce may repeat, and no file name or plaintext marker may leak.
// 2. The same relay path is then tapped by flipping one bit in a binary frame.
//    Both peers must abort with an authentication error instead of saving
//    tampered data.
//
// Run with: npm run test:e2e:crypto   (PORT=3233, SIZE_MB=4)

import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.PORT || 3233);
const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SIZE_MB = Number(process.env.SIZE_MB || 4);
const SHOTS = path.join(ROOT, 'shots');
const E2E_OVERHEAD = 12 + 16;
const FRAME_HEADER = 24;

fs.mkdirSync(SHOTS, { recursive: true });

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-crypto-'));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function makeMarkerFile(name, sizeBytes, markerText) {
  const target = path.join(TMP, name);
  const marker = Buffer.from(markerText, 'utf8');
  const buffer = Buffer.alloc(sizeBytes);
  for (let offset = 0; offset < sizeBytes; offset += marker.length) {
    marker.copy(buffer, offset, 0, Math.min(marker.length, sizeBytes - offset));
  }
  fs.writeFileSync(target, buffer);
  return { path: target, name, size: sizeBytes, marker, markerText };
}

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Server did not start');
}

async function waitForE2E(pageA, pageB) {
  await Promise.all([
    pageA.waitForFunction(() => window.__beam?.state.e2e?.ready === true, null, { timeout: 30000 }),
    pageB.waitForFunction(() => window.__beam?.state.e2e?.ready === true, null, { timeout: 30000 }),
  ]);
  const [a, b] = await Promise.all([pageA, pageB].map((page) => page.evaluate(() => ({
    code: window.__beam.state.e2e?.safetyCode || '',
    badge: Boolean(document.querySelector('#e2eBadge')) && !document.querySelector('#e2eBadge').classList.contains('hidden'),
    codeText: document.querySelector('#securityCode')?.textContent?.trim() || '',
  }))));
  assert(/^[A-HJ-NP-Z2-9]{6}$/.test(a.code) && /^[A-HJ-NP-Z2-9]{6}$/.test(b.code), `invalid security codes: ${a.code} / ${b.code}`);
  assert(a.code === b.code, `security codes differ: ${a.code} !== ${b.code}`);
  assert(a.badge && b.badge, 'E2E badge hidden');
  assert(a.codeText === a.code && b.codeText === b.code, `security code UI mismatch: ${a.codeText} / ${b.codeText}`);
  console.log('security code on both peers:', a.code);
  return a.code;
}

async function openSender(page, baseUrl) {
  await page.goto(`${baseUrl}/?debug=1&relay=1`);
  await page.waitForTimeout(400);
}

async function startRoom(page, filePath) {
  await page.setInputFiles('#fileInput', [filePath]);
  await page.waitForFunction(() => /^[A-Z2-9]{6}$/.test(document.querySelector('#codeDisplay')?.textContent || ''), null, { timeout: 15000 });
  return (await page.locator('#codeDisplay').textContent()).trim();
}

// ── Test 1: inspect everything the relay forwards ──────────────────────────

async function testRelayCiphertext(browserA, browserB, baseUrl) {
  const markerText = `BEAM-PLAINTEXT-LEAK-${process.pid}-MARKER`;
  const fileName = `beam-secret-album-${process.pid}.bin`;
  const contentBytes = SIZE_MB * 1024 * 1024 + 12345;
  const file = makeMarkerFile(fileName, contentBytes, markerText);
  const nameBytes = Buffer.from(fileName, 'utf8');

  const contextA = await browserA.newContext({ viewport: { width: 1280, height: 800 } });
  const contextB = await browserB.newContext({ viewport: { width: 1280, height: 800 } });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  pageA.on('pageerror', (error) => console.log('[A pageerror]', error.message));
  pageB.on('pageerror', (error) => console.log('[B pageerror]', error.message));

  const violations = [];
  const stats = {
    s2r: { text: 0, eckey: 0, enc: 0, binary: 0, bytes: 0 },
    r2s: { text: 0, eckey: 0, enc: 0, binary: 0, bytes: 0 },
  };
  const nonces = { s2r: new Set(), r2s: new Set() };
  const scanForLeaks = (direction, buffer) => {
    if (buffer.includes(file.marker) || buffer.includes(nameBytes)) {
      violations.push(`${direction} payload contains plaintext file name or marker`);
    }
  };
  const checkNonce = (direction, nonceBytes) => {
    const key = Buffer.from(nonceBytes).toString('hex');
    if (nonces[direction].has(key)) violations.push(`${direction} reused a nonce: ${key}`);
    nonces[direction].add(key);
  };
  const inspectText = (direction, message) => {
    if (typeof message !== 'string') return;
    stats[direction].text += 1;
    scanForLeaks(direction, Buffer.from(message, 'utf8'));
    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch {
      violations.push(`${direction} non-JSON text frame: ${message.slice(0, 60)}`);
      return;
    }
    if (direction === 's2r' && (parsed?.t === '_relay-ready' || parsed?.t === '_relay-peer-left')) {
      // Server-generated relay control frames are the only non-app text the
      // relay socket delivers to the page.
      stats[direction].text -= 1;
      return;
    }
    if (direction === 'r2s' && typeof parsed?.t === 'string' && parsed.t.startsWith('_relay-')) {
      violations.push(`relay control frame came from the page: ${message.slice(0, 60)}`);
      return;
    }
    if (parsed?.t === 'eckey') {
      stats[direction].eckey += 1;
      const keys = Object.keys(parsed).sort().join(',');
      if (keys !== 'alg,key,t,v') violations.push(`eckey has unexpected fields: ${keys}`);
      if (parsed.v !== 3 || parsed.alg !== 'ECDH-P256-AES-256-GCM') violations.push(`unexpected eckey header: ${message.slice(0, 80)}`);
      const raw = Buffer.from(String(parsed.key || ''), 'base64');
      if (raw.length !== 65 || raw[0] !== 0x04) violations.push(`eckey is not an uncompressed P-256 point (len ${raw.length})`);
      return;
    }
    if (parsed?.t === 'enc') {
      stats[direction].enc += 1;
      const keys = Object.keys(parsed).sort().join(',');
      if (keys !== 'd,n,t') violations.push(`enc envelope has unexpected fields: ${keys}`);
      checkNonce(direction, Buffer.from(String(parsed.n || ''), 'base64'));
      const nonce = Buffer.from(String(parsed.n || ''), 'base64');
      const data = Buffer.from(String(parsed.d || ''), 'base64');
      if (nonce.length !== 12) violations.push(`enc nonce is ${nonce.length} bytes`);
      if (data.length < 16) violations.push(`enc ciphertext is only ${data.length} bytes`);
      return;
    }
    violations.push(`${direction} plaintext app control message: ${parsed?.t}`);
  };
  const inspectBinary = (direction, message) => {
    if (typeof message === 'string') return;
    const buffer = Buffer.from(message);
    stats[direction].binary += 1;
    stats[direction].bytes += buffer.length;
    if (buffer.length < FRAME_HEADER + E2E_OVERHEAD) violations.push(`${direction} tiny binary frame (${buffer.length} B)`);
    if (buffer.length >= 4 && buffer[0] === 0x42 && buffer[1] === 0x4d && buffer[2] === 0x32 && buffer[3] === 0x01) {
      violations.push(`${direction} binary frame exposes the plaintext BM2 header`);
    }
    scanForLeaks(direction, buffer);
    checkNonce(direction, buffer.subarray(0, 12));
  };

  // Observe the receiver's relay socket: page → server is receiver→sender
  // (r2s), server → page is sender→receiver (s2r). Both directions of the
  // whole relay session therefore pass through this one route.
  await contextB.routeWebSocket(/\/relay\?/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      inspectText('r2s', message);
      inspectBinary('r2s', message);
      server.send(message);
    });
    server.onMessage((message) => {
      inspectText('s2r', message);
      inspectBinary('s2r', message);
      ws.send(message);
    });
  });

  try {
    await openSender(pageA, baseUrl);
    const code = await startRoom(pageA, file.path);
    console.log('relay room code:', code);

    await pageB.goto(`${baseUrl}/?debug=1&relay=1#${code}`);
    await pageA.waitForFunction(() => window.__beam?.state.peerReady === true, null, { timeout: 30000 });
    await pageB.waitForFunction(() => window.__beam?.state.peerReady === true, null, { timeout: 30000 });
    const transports = await Promise.all([pageA, pageB].map((page) => page.evaluate(() => window.__beam.state.transport)));
    assert(transports.every((value) => value === 'relay'), `expected forced relay, got ${transports}`);
    await waitForE2E(pageA, pageB);

    await pageA.click('#btnStart');
    await pageB.waitForSelector('#btnAccept:not([disabled])', { timeout: 15000 });
    await pageB.click('#btnAccept');
    await pageB.waitForSelector('#doneCard:not(.hidden)', { timeout: 60000 });
    await pageA.waitForSelector('#doneCard:not(.hidden)', { timeout: 30000 });

    // Give any trailing credit/complete frames a moment to cross the route.
    await pageA.waitForTimeout(300);

    const result = await pageB.evaluate(() => ({
      storageMode: window.__beam.state.recv.storageMode,
      sinks: window.__beam.state.recv.sinks.map((sink) => ({ size: sink.size, received: sink.received, done: sink.done })),
    }));
    console.log('received:', JSON.stringify(result.sinks), 'via', result.storageMode);
    assert(result.sinks.length === 1, `expected 1 sink, got ${result.sinks.length}`);
    assert(result.sinks[0].done && result.sinks[0].received === file.size && result.sinks[0].size === file.size, `size mismatch: ${JSON.stringify(result.sinks[0])} vs ${file.size}`);

    console.log('relay-visible traffic:', JSON.stringify(stats));
    if (violations.length) {
      throw new Error(`relay saw plaintext or malformed crypto traffic:\n  - ${violations.slice(0, 12).join('\n  - ')}`);
    }

    assert(stats.r2s.binary === 0, `receiver sent ${stats.r2s.binary} binary frames over the relay`);
    assert(stats.s2r.eckey >= 1 && stats.r2s.eckey >= 1, `missing key exchange: s2r=${stats.s2r.eckey} r2s=${stats.r2s.eckey}`);
    assert(stats.s2r.enc >= 1, `sender sent no encrypted control envelopes (manifest/errors): ${stats.s2r.enc}`);
    assert(stats.r2s.enc >= 2, `receiver sent too few encrypted control envelopes: ${stats.r2s.enc}`);
    assert(stats.s2r.binary >= 2, `expected multiple encrypted data frames, saw ${stats.s2r.binary}`);
    assert(stats.r2s.bytes === 0, 'unexpected binary bytes from receiver');
    assert(stats.s2r.bytes > file.size, `ciphertext (${stats.s2r.bytes}) should exceed plaintext (${file.size})`);
    const overhead = stats.s2r.bytes - file.size;
    assert(
      overhead === stats.s2r.binary * (FRAME_HEADER + E2E_OVERHEAD),
      `unexpected wire overhead: ${overhead} B for ${stats.s2r.binary} frames (expected ${stats.s2r.binary * (FRAME_HEADER + E2E_OVERHEAD)})`,
    );
    console.log(`relay ciphertext check: ${stats.s2r.binary} data frames, ${stats.r2s.enc + stats.s2r.enc} sealed control frames, unique nonces, zero plaintext leaks`);

    await pageA.waitForTimeout(500);
    await pageA.screenshot({ path: path.join(SHOTS, '11-crypto-relay-sender.png'), fullPage: true });
    await pageB.screenshot({ path: path.join(SHOTS, '12-crypto-relay-receiver.png'), fullPage: true });
  } finally {
    await contextA.close().catch(() => {});
    await contextB.close().catch(() => {});
  }
}

// ── Test 2: a flipped bit must abort the transfer ──────────────────────────

async function testTamperRejected(browserA, browserB, baseUrl) {
  const fileName = `beam-tamper-${process.pid}.bin`;
  const file = makeMarkerFile(fileName, 3 * 1024 * 1024 + 777, 'TAMPER-FODDER');
  const contextA = await browserA.newContext({ viewport: { width: 1280, height: 800 } });
  const contextB = await browserB.newContext({ viewport: { width: 1280, height: 800 } });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  pageA.on('pageerror', (error) => console.log('[A pageerror]', error.message));
  pageB.on('pageerror', (error) => console.log('[B pageerror]', error.message));

  let tampered = 0;
  let forwardedBinary = 0;
  await contextB.routeWebSocket(/\/relay\?/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== 'string') {
        forwardedBinary += 1;
        if (tampered === 0 && Buffer.from(message).length > 1024) {
          const corrupted = Buffer.from(message);
          corrupted[corrupted.length - 1] ^= 0x01;
          tampered += 1;
          ws.send(corrupted);
          return;
        }
      }
      ws.send(message);
    });
  });

  try {
    await openSender(pageA, baseUrl);
    const code = await startRoom(pageA, file.path);
    console.log('tamper room code:', code);

    await pageB.goto(`${baseUrl}/?debug=1&relay=1#${code}`);
    await pageA.waitForFunction(() => window.__beam?.state.peerReady === true, null, { timeout: 30000 });
    await pageB.waitForFunction(() => window.__beam?.state.peerReady === true, null, { timeout: 30000 });
    await waitForE2E(pageA, pageB);

    await pageA.click('#btnStart');
    await pageB.waitForSelector('#btnAccept:not([disabled])', { timeout: 15000 });
    await pageB.click('#btnAccept');

    await pageB.waitForFunction(() => /authentication/i.test(document.querySelector('#statusText')?.textContent || ''), null, { timeout: 30000 });
    await pageA.waitForFunction(() => /authentication/i.test(document.querySelector('#statusText')?.textContent || ''), null, { timeout: 30000 });
    assert(tampered === 1, `expected exactly one tampered frame, got ${tampered}`);

    const snapshot = (page) => page.evaluate(() => {
      const state = window.__beam.state;
      return {
        status: document.querySelector('#statusText')?.textContent || '',
        hint: document.querySelector('#roomHint')?.textContent || '',
        waitingText: document.querySelector('#waitingText')?.textContent || '',
        role: state.role,
        recvNull: state.recv === null,
        sendNull: state.send === null,
        active: state.transfer.active,
        doneHidden: document.querySelector('#doneCard').classList.contains('hidden'),
        progressHidden: document.querySelector('#progressCard').classList.contains('hidden'),
        e2eReady: state.e2e?.ready === true,
      };
    });
    const [a, b] = await Promise.all([snapshot(pageA), snapshot(pageB)]);
    console.log('sender after tamper:', JSON.stringify(a));
    console.log('receiver after tamper:', JSON.stringify(b));

    assert(/authentication/i.test(a.status) && /authentication/i.test(b.status), `authentication error not shown: ${a.status} / ${b.status}`);
    assert(a.sendNull && a.recvNull && b.sendNull && b.recvNull, 'transfer session state was not cleared');
    assert(!a.active && !b.active, 'transfer is still marked active after tampering');
    assert(a.doneHidden && b.doneHidden, 'done card appeared after tampering');
    assert(a.progressHidden && b.progressHidden, 'progress card still visible after tampering');
    assert(a.hint.includes('stopped'), `sender transfer-stopped hint missing: ${a.hint}`);
    assert(/authentication/i.test(b.waitingText), `receiver waiting box does not explain the failure: ${b.waitingText}`);
    console.log(`tamper check: flipped 1 bit in binary frame ${forwardedBinary}, both peers rejected it with an authentication error`);

    await pageB.waitForTimeout(400);
    await pageB.screenshot({ path: path.join(SHOTS, '13-crypto-tamper.png'), fullPage: true });
  } finally {
    await contextA.close().catch(() => {});
    await contextB.close().catch(() => {});
  }
}

async function main() {
  console.log(`crypto test file: ${SIZE_MB} MB + 12345 B`);
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (data) => process.stdout.write(String(data)));
  server.stderr.on('data', (data) => process.stderr.write(String(data)));

  let browserA;
  let browserB;
  try {
    await waitForServer(`http://127.0.0.1:${PORT}/healthz`);
    const launchOptions = {
      executablePath: CHROME,
      headless: process.env.HEADFUL ? false : true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    };
    browserA = await chromium.launch(launchOptions);
    browserB = await chromium.launch(launchOptions);
    const baseUrl = `http://127.0.0.1:${PORT}`;

    console.log('\n[1/2] relay sees ciphertext only');
    await testRelayCiphertext(browserA, browserB, baseUrl);

    console.log('\n[2/2] tampered ciphertext is rejected');
    await testTamperRejected(browserA, browserB, baseUrl);

    console.log('\nCRYPTO E2E PASS');
  } finally {
    if (browserA) await browserA.close().catch(() => {});
    if (browserB) await browserB.close().catch(() => {});
    server.kill('SIGTERM');
    fs.rmSync(TMP, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('\nCRYPTO E2E FAIL');
  console.error(error);
  process.exitCode = 1;
});
