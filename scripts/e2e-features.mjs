import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const qrcode = require('qrcode-generator');

const PORT = Number(process.env.PORT || 3222);
const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = path.join(ROOT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-features-'));

function makeQrY4m(text, target) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const W = 640;
  const H = 480;
  const modules = qr.getModuleCount();
  const quiet = 4;
  const cells = modules + quiet * 2;
  const scale = Math.floor((Math.min(W, H) * 0.84) / cells);
  const left = Math.floor((W - cells * scale) / 2);
  const top = Math.floor((H - cells * scale) / 2);
  const Y = Buffer.alloc(W * H, 235);
  const U = Buffer.alloc((W / 2) * (H / 2), 128);
  const V = Buffer.alloc((W / 2) * (H / 2), 128);
  for (let row = 0; row < modules; row += 1) {
    for (let col = 0; col < modules; col += 1) {
      if (!qr.isDark(row, col)) continue;
      const x0 = left + (col + quiet) * scale;
      const y0 = top + (row + quiet) * scale;
      for (let y = y0; y < y0 + scale; y += 1) {
        Y.fill(16, y * W + x0, y * W + x0 + scale);
      }
    }
  }
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Y, U, V]);
  const header = Buffer.from(`YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`);
  fs.writeFileSync(target, Buffer.concat([header, Buffer.concat(Array(60).fill(frame))]));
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const imagePath = path.join(TMP, 'gallery-photo.png');
  const textPath = path.join(TMP, 'notes.txt');
  // A real 1x1 PNG plus an extra byte pattern so size checking is meaningful.
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex'),
    Buffer.alloc(4096, 0x61),
  ]);
  fs.writeFileSync(imagePath, png);
  fs.writeFileSync(textPath, 'Beam feature test\n'.repeat(200));

  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (data) => { serverLog += data; });
  server.stderr.on('data', (data) => { serverLog += data; });

  let browserA;
  let browserB;
  try {
    await waitForServer(`http://127.0.0.1:${PORT}/healthz`);
    const headers = await fetch(`http://127.0.0.1:${PORT}/`).then((response) => ({
      csp: response.headers.get('content-security-policy') || '',
      permissions: response.headers.get('permissions-policy') || '',
    }));
    assert(headers.permissions.includes('camera=(self)'), `camera is not allowed by Permissions-Policy: ${headers.permissions}`);
    assert(headers.csp.includes("script-src 'self'"), 'CSP is missing');

    browserA = await chromium.launch({
      executablePath: CHROME,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const pageA = await browserA.newPage({ viewport: { width: 1280, height: 800 } });
    pageA.on('pageerror', (error) => console.log('[A pageerror]', error.message));
    await pageA.goto(`http://127.0.0.1:${PORT}/?debug=1`);
    await pageA.setInputFiles('#fileInput', [imagePath, textPath]);
    await pageA.waitForFunction(() => /^[A-Z2-9]{6}$/.test(document.querySelector('#codeDisplay')?.textContent || ''), null, { timeout: 15000 });
    const code = (await pageA.locator('#codeDisplay').textContent()).trim();
    console.log('room code:', code);
    assert(await pageA.locator('#qrBox svg').count() === 1, 'sender QR code was not rendered');

    const y4mPath = path.join(TMP, 'invite-qr.y4m');
    makeQrY4m(`http://127.0.0.1:${PORT}/#${code}`, y4mPath);

    browserB = await chromium.launch({
      executablePath: CHROME,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-video-capture=${y4mPath}`,
      ],
    });
    const contextB = await browserB.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await contextB.addInitScript(() => {
      Object.defineProperty(navigator, 'canShare', {
        configurable: true,
        value: (data) => Boolean(data && Array.isArray(data.files) && data.files.length > 0),
      });
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async (data) => {
          window.__shared = {
            title: data.title || '',
            files: (data.files || []).map((file) => ({ name: file.name, type: file.type, size: file.size })),
          };
        },
      });
    });
    const pageB = await contextB.newPage();
    pageB.on('pageerror', (error) => console.log('[B pageerror]', error.message));
    pageB.on('console', (msg) => { if (msg.type() === 'error') console.log('[B console]', msg.text()); });
    await pageB.goto(`http://127.0.0.1:${PORT}/?debug=1`);
    await pageB.waitForTimeout(400);
    await pageB.screenshot({ path: path.join(SHOTS, '07-mobile-home.png'), fullPage: true });

    assert(await pageB.locator('#btnScanQr').isVisible(), 'receiver scan button is not visible');
    const parsed = await pageB.evaluate(() => ({
      link: window.__beam.extractRoomCode('https://example.test/#ABC234'),
      query: window.__beam.extractRoomCode('https://example.test/?code=XYZ789'),
      raw: window.__beam.extractRoomCode('abc234'),
      bad: window.__beam.extractRoomCode('https://example.test/hello'),
    }));
    assert(parsed.link === 'ABC234' && parsed.query === 'XYZ789' && parsed.raw === 'ABC234' && parsed.bad === '', `extractRoomCode failed: ${JSON.stringify(parsed)}`);

    await pageB.click('#btnScanQr');
    await pageB.waitForSelector('#scanModal:not(.hidden)', { timeout: 5000 });
    await pageB.screenshot({ path: path.join(SHOTS, '09-mobile-scanner.png'), fullPage: true }).catch(() => {});
    await pageB.waitForFunction((expected) => {
      const s = window.__beam?.state;
      return s?.role === 'receiver' && s.code === expected;
    }, code, { timeout: 20000 });
    console.log('QR scanner joined room');
    await pageB.waitForFunction(() => window.__beam?.state.peerReady === true, null, { timeout: 30000 });
    await pageA.waitForFunction(() => window.__beam?.state.peerReady === true, null, { timeout: 30000 });
    await Promise.all([
      pageA.waitForFunction(() => window.__beam?.state.e2e?.ready === true, null, { timeout: 30000 }),
      pageB.waitForFunction(() => window.__beam?.state.e2e?.ready === true, null, { timeout: 30000 }),
    ]);
    const e2e = await Promise.all([pageA, pageB].map((page) => page.evaluate(() => ({
      code: window.__beam.state.e2e?.safetyCode || '',
      badgeVisible: !document.querySelector('#e2eBadge')?.classList.contains('hidden'),
      codeText: document.querySelector('#securityCode')?.textContent?.trim() || '',
    }))));
    assert(/^[A-HJ-NP-Z2-9]{6}$/.test(e2e[0].code), `bad security code on sender: ${e2e[0].code}`);
    assert(e2e[0].code === e2e[1].code, `security codes differ: ${e2e[0].code} !== ${e2e[1].code}`);
    assert(e2e.every((item) => item.badgeVisible && item.codeText === item.code), `E2E UI mismatch: ${JSON.stringify(e2e)}`);
    console.log('E2E ready, security code:', e2e[0].code);
    const scannerClosed = await pageB.evaluate(() => ({
      hidden: document.querySelector('#scanModal').classList.contains('hidden'),
      stream: window.__beam.scan.stream,
      running: window.__beam.scan.running,
      code: window.__beam.state.code,
    }));
    assert(scannerClosed.hidden && scannerClosed.stream === null && scannerClosed.running === false, `scanner did not release the camera: ${JSON.stringify(scannerClosed)}`);

    await pageA.click('#btnStart');
    await pageB.waitForSelector('#btnAccept:not([disabled])', { timeout: 15000 });
    await pageB.click('#btnAccept');
    await pageB.waitForSelector('#doneCard:not(.hidden)', { timeout: 60000 });
    await pageA.waitForSelector('#doneCard:not(.hidden)', { timeout: 30000 });

    const doneButtons = await pageB.locator('#doneList .file-action').allTextContents();
    console.log('mobile save buttons:', doneButtons);
    assert(doneButtons.length === 2, `expected two save buttons, got ${doneButtons.length}`);
    assert(doneButtons.some((label) => label === 'Save to Gallery'), `image row is missing Save to Gallery: ${doneButtons}`);
    assert((await pageB.locator('#btnSaveAll').textContent()).trim() === 'Save all', 'save-all label is wrong');
    assert((await pageB.locator('#saveHint').textContent()).includes('share sheet'), 'gallery hint is missing');

    await pageB.locator('#doneList .file-action', { hasText: 'Save to Gallery' }).click();
    const shared = await pageB.evaluate(() => window.__shared);
    console.log('share payload:', JSON.stringify(shared));
    assert(shared && shared.files.length === 1 && shared.files[0].type === 'image/png' && shared.files[0].size === png.length, 'Save to Gallery did not share the expected image file');
    await pageB.waitForTimeout(400);
    await pageB.screenshot({ path: path.join(SHOTS, '10-mobile-gallery.png'), fullPage: true });

    const sizes = await pageB.evaluate(() => window.__beam.state.recv.sinks.map((sink) => ({ name: sink.displayName, size: sink.size, received: sink.received, done: sink.done })));
    console.log('received:', JSON.stringify(sizes));
    assert(sizes[0].received === png.length && sizes[1].received === fs.statSync(textPath).size, 'file byte counts do not match');

    console.log('\nFEATURE E2E PASS');
  } finally {
    if (browserA) await browserA.close().catch(() => {});
    if (browserB) await browserB.close().catch(() => {});
    server.kill('SIGTERM');
    fs.rmSync(TMP, { recursive: true, force: true });
    if (process.exitCode) console.error(serverLog);
  }
}

main().catch((error) => {
  console.error('\nFEATURE E2E FAIL');
  console.error(error);
  process.exitCode = 1;
});
