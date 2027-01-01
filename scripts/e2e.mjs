import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.PORT || 3111);
const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SIZE_MB = Number(process.env.SIZE_MB || 200);
const MULTI = Boolean(process.env.MULTI);
const PHOTOS = Number(process.env.PHOTOS || 0);
const BATCHES = Math.max(1, Number(process.env.BATCHES || 1));
const RELAY = Boolean(process.env.RELAY);
const FAIL_RTC = Boolean(process.env.FAIL_RTC);
const NO_WRITABLE = Boolean(process.env.NO_WRITABLE);
const EXPECT_STORAGE = process.env.EXPECT_STORAGE || '';
const PHOTO_MIN_KB = Number(process.env.PHOTO_MIN_KB || 80);
const PHOTO_MAX_KB = Number(process.env.PHOTO_MAX_KB || 400);
const SHOTS = path.join(ROOT, 'shots');

fs.mkdirSync(SHOTS, { recursive: true });

function makeFile(name, sizeBytes) {
  const target = path.join(os.tmpdir(), name);
  const chunk = Buffer.alloc(1024 * 1024, 0x5a);
  const fd = fs.openSync(target, 'w');
  let written = 0;
  while (written < sizeBytes) {
    const take = Math.min(chunk.byteLength, sizeBytes - written);
    fs.writeSync(fd, chunk, 0, take);
    written += take;
  }
  fs.closeSync(fd);
  return { path: target, size: sizeBytes };
}

function makePhotoFiles() {
  // Simulates a mixed-size photo album (80–400 KB each by default).
  const min = Math.max(1, PHOTO_MIN_KB) * 1024;
  const span = Math.max(1, (Math.max(PHOTO_MIN_KB + 1, PHOTO_MAX_KB) - PHOTO_MIN_KB) * 1024);
  const files = [];
  for (let index = 0; index < PHOTOS; index += 1) {
    const size = min + ((index * 7919) % span);
    files.push(makeFile(`beam-photo-${String(index + 1).padStart(3, '0')}-${process.pid}.jpg`, size));
  }
  return files;
}

function makeTestFiles() {
  if (PHOTOS) return makePhotoFiles();
  if (MULTI) {
    return [
      makeFile(`beam-small-${process.pid}.txt`, 1024),
      makeFile(`beam-empty-${process.pid}.bin`, 0),
      makeFile(`beam-big-${process.pid}.bin`, SIZE_MB * 1024 * 1024),
    ];
  }
  return [makeFile(`beam-test-${process.pid}.bin`, SIZE_MB * 1024 * 1024)];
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
  const read = (page) => page.evaluate(() => ({
    code: window.__beam.state.e2e?.safetyCode || '',
    badgeVisible: Boolean(document.querySelector('#e2eBadge')) && !document.querySelector('#e2eBadge').classList.contains('hidden'),
    securityVisible: Boolean(document.querySelector('#securityWrap')) && !document.querySelector('#securityWrap').classList.contains('hidden'),
    codeText: document.querySelector('#securityCode')?.textContent?.trim() || '',
  }));
  const [a, b] = await Promise.all([read(pageA), read(pageB)]);
  const valid = /^[A-HJ-NP-Z2-9]{6}$/;
  if (!valid.test(a.code) || !valid.test(b.code)) throw new Error(`invalid security code: ${a.code} / ${b.code}`);
  if (a.code !== b.code) throw new Error(`security codes differ: ${a.code} !== ${b.code}`);
  if (!a.badgeVisible || !b.badgeVisible) throw new Error('E2E badge is not visible');
  if (!a.securityVisible || !b.securityVisible || a.codeText !== a.code || b.codeText !== b.code) {
    throw new Error(`security code block mismatch: ${JSON.stringify({ a, b })}`);
  }
  console.log(`E2E ready: security code ${a.code}`);
  return a.code;
}

async function main() {
  const testFiles = makeTestFiles();
  const bytes = testFiles.reduce((sum, file) => sum + file.size, 0);
  console.log(`test files: ${testFiles.map((file) => `${file.size} B`).join(', ')} (${(bytes / 1048576).toFixed(1)} MB)`);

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
    // Separate browser process for the receiver, so the sender loop cannot starve it.
    browserB = await chromium.launch(launchOptions);

    const contextA = await browserA.newContext({ viewport: { width: 1280, height: 800 } });
    const contextB = await browserB.newContext({ viewport: { width: 1280, height: 800 } });
    if (FAIL_RTC) {
      await contextA.addInitScript(() => {
        RTCPeerConnection.prototype.createOffer = () => Promise.reject(new Error('Simulated blocked WebRTC'));
      });
    }
    if (NO_WRITABLE) {
      // Mimics Safari/iOS before 26: OPFS exists, but createWritable() is absent.
      await contextB.addInitScript(() => {
        if (typeof FileSystemFileHandle !== 'undefined') {
          Object.defineProperty(FileSystemFileHandle.prototype, 'createWritable', {
            value: undefined,
            configurable: true,
          });
        }
      });
    }
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    pageA.on('console', (msg) => console.log('[A]', msg.text()));
    pageB.on('console', (msg) => console.log('[B]', msg.text()));
    pageA.on('pageerror', (error) => console.log('[A pageerror]', error.message));
    pageB.on('pageerror', (error) => console.log('[B pageerror]', error.message));

    const query = [process.env.QUERY, RELAY ? 'relay=1' : ''].filter(Boolean).join('&');
    const extraQuery = query ? `&${query}` : '';
    await pageA.goto(`http://127.0.0.1:${PORT}/?debug=1${extraQuery}`);
    await pageA.waitForTimeout(700);
    await pageA.screenshot({ path: path.join(SHOTS, '01-home.png'), fullPage: true });

    const batchSize = Math.ceil(testFiles.length / BATCHES);
    const batches = Array.from({ length: BATCHES }, (_, index) => testFiles.slice(index * batchSize, (index + 1) * batchSize))
      .filter((batch) => batch.length > 0);
    await pageA.setInputFiles('#fileInput', batches[0].map((file) => file.path));
    await pageA.waitForFunction(() => /^[A-Z2-9]{6}$/.test(document.querySelector('#codeDisplay')?.textContent || ''), null, { timeout: 15000 });
    const code = (await pageA.locator('#codeDisplay').textContent()).trim();
    console.log('room code:', code);
    await pageA.waitForTimeout(700);
    await pageA.screenshot({ path: path.join(SHOTS, '02-sender-room.png'), fullPage: true });

    // Optionally add the rest in batches through the room's "Add more files" box,
    // the way a phone user works around a slow photo picker.
    let addedCount = batches[0].length;
    for (let index = 1; index < batches.length; index += 1) {
      const [chooser] = await Promise.all([
        pageA.waitForEvent('filechooser'),
        pageA.click('#roomDrop'),
      ]);
      await chooser.setFiles(batches[index].map((file) => file.path));
      addedCount += batches[index].length;
      await pageA.waitForFunction(
        (expected) => document.querySelectorAll('#fileList .file-row').length === expected,
        addedCount,
        { timeout: 15000 },
      );
    }
    if (BATCHES > 1) console.log(`added ${testFiles.length} files in ${BATCHES} batches`);

    await pageB.goto(`http://127.0.0.1:${PORT}/?debug=1${extraQuery}#${code}`);
    await pageA.waitForFunction(() => window.__beam?.state.peerReady === true, null, { timeout: 30000 });
    await pageB.waitForFunction(() => window.__beam?.state.peerReady === true, null, { timeout: 30000 });
    console.log('P2P connected');
    await waitForE2E(pageA, pageB);
    await pageA.waitForFunction(() => {
      const badge = document.querySelector('#pathBadge');
      return badge && !badge.classList.contains('hidden') && badge.textContent.trim().length > 0;
    }, null, { timeout: 15000 }).catch(() => {});
    const pathBadge = await pageA.locator('#pathBadge').textContent().catch(() => '');
    console.log('path badge:', pathBadge);
    if ((RELAY || FAIL_RTC) && !/Relay/i.test(pathBadge)) {
      throw new Error(`fallback relay test used the wrong path: ${pathBadge}`);
    }
    await pageB.waitForTimeout(700);
    await pageB.screenshot({ path: path.join(SHOTS, '03-receiver-room.png'), fullPage: true });

    const started = Date.now();
    await pageA.click('#btnStart');
    await pageB.waitForSelector('#btnAccept:not([disabled])', { timeout: 15000 });
    await pageB.waitForTimeout(400);
    await pageB.screenshot({ path: path.join(SHOTS, '04-offer.png'), fullPage: true });
    await pageB.click('#btnAccept');

    const donePromise = pageB.waitForSelector('#doneCard:not(.hidden)', { timeout: Number(process.env.DONE_TIMEOUT || 180000) });
    const dumpTimer = setTimeout(async () => {
      try {
        const [a, b] = await Promise.all([
          pageA.evaluate(() => {
            const s = window.__beam.state;
            return {
              role: s.role,
              peerReady: s.peerReady,
              channels: s.channels,
              transfer: { active: s.transfer.active, bytes: s.transfer.bytes, total: s.transfer.total, direction: s.transfer.direction },
              hasSend: Boolean(s.send),
              sendKeys: s.send ? Object.keys(s.send) : [],
              status: document.querySelector('#statusText')?.textContent,
              log: document.querySelector('#log')?.textContent,
            };
          }),
          pageB.evaluate(() => {
            const s = window.__beam.state;
            return {
              role: s.role,
              peerReady: s.peerReady,
              channels: s.channels,
              transfer: { active: s.transfer.active, bytes: s.transfer.bytes, total: s.transfer.total, direction: s.transfer.direction },
              recv: s.recv ? {
                storageMode: s.recv.storageMode,
                doneCount: s.recv.doneCount,
                allDone: s.recv.allDone,
                finished: s.recv.finished,
                sinks: s.recv.sinks.map((k) => ({ received: k.received, size: k.size, done: k.done, mode: k.mode, error: k.error?.message })),
              } : null,
              status: document.querySelector('#statusText')?.textContent,
              log: document.querySelector('#log')?.textContent,
            };
          }),
        ]);
        console.log('\n--- A state ---\n', JSON.stringify(a, null, 2));
        console.log('\n--- B state ---\n', JSON.stringify(b, null, 2));
      } catch (error) {
        console.log('dump failed', error.message);
      }
    }, 8000);
    dumpTimer.unref?.();

    await donePromise;
    clearTimeout(dumpTimer);
    const wallSeconds = (Date.now() - started) / 1000;
    await pageA.waitForSelector('#doneCard:not(.hidden)', { timeout: 30000 });

    const result = await pageB.evaluate(() => {
      const state = window.__beam.state;
      return {
        storageMode: state.recv.storageMode,
        sinks: state.recv.sinks.map((sink) => ({
          name: sink.displayName,
          size: sink.size,
          received: sink.received,
          done: sink.done,
          mode: sink.mode,
        })),
        doneMeta: document.querySelector('#doneMeta')?.textContent,
      };
    });

    console.log('storage:', result.storageMode);
    if (EXPECT_STORAGE && result.storageMode !== EXPECT_STORAGE) {
      throw new Error(`expected storage mode ${EXPECT_STORAGE}, got ${result.storageMode}`);
    }
    console.log('done meta:', result.doneMeta);
    console.log('wall time:', wallSeconds.toFixed(2), 's');
    console.log('wall speed:', (bytes / 1048576 / wallSeconds).toFixed(1), 'MB/s');

    if (result.sinks.length !== testFiles.length) {
      throw new Error(`file count mismatch: ${result.sinks.length} !== ${testFiles.length}`);
    }
    for (const [index, sink] of result.sinks.entries()) {
      if (!sink.done || sink.received !== sink.size) {
        throw new Error(`bad sink ${sink.name}: received ${sink.received}/${sink.size} done=${sink.done}`);
      }
      if (sink.size !== testFiles[index].size) {
        throw new Error(`size mismatch for ${sink.name}: ${sink.size} !== ${testFiles[index].size}`);
      }
      console.log(`ok ${sink.name}: ${sink.size} B via ${sink.mode}, received ${sink.received}`);
    }

    await pageA.waitForTimeout(700);
    await pageA.screenshot({ path: path.join(SHOTS, '05-sender-done.png'), fullPage: true });
    await pageB.screenshot({ path: path.join(SHOTS, '06-receiver-done.png'), fullPage: true });

    // Verify "Delete received files" removes the OPFS folder, not just the UI.
    const receivedDir = await pageB.evaluate(() => window.__beam.state.recv?.dirName || '');
    await pageB.click('#btnClearFiles');
    await pageB.waitForFunction(
      () => document.querySelector('#btnClearFiles')?.classList.contains('hidden'),
      null,
      { timeout: 15000 },
    );
    if (receivedDir) {
      const stillThere = await pageB.evaluate(async (name) => {
        const root = await navigator.storage.getDirectory();
        try {
          await root.getDirectoryHandle(name);
          return true;
        } catch {
          return false;
        }
      }, receivedDir);
      if (stillThere) throw new Error('OPFS directory was not removed');
      console.log(`cleanup: removed OPFS folder ${receivedDir}`);
    }

    const mobileContext = await browserB.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const mobilePage = await mobileContext.newPage();
    await mobilePage.goto(`http://127.0.0.1:${PORT}/?debug=1`);
    await mobilePage.waitForTimeout(600);
    await mobilePage.screenshot({ path: path.join(SHOTS, '07-mobile-home.png'), fullPage: true });
    await mobilePage.setInputFiles('#fileInput', testFiles.map((file) => file.path));
    await mobilePage.waitForFunction(() => /^[A-Z2-9]{6}$/.test(document.querySelector('#codeDisplay')?.textContent || ''), null, { timeout: 15000 });
    const mobileLayout = await mobilePage.evaluate(() => {
      const list = document.querySelector('#fileList');
      const actions = document.querySelector('#senderCard .card-actions');
      return {
        rows: list.children.length,
        clientHeight: list.clientHeight,
        scrollHeight: list.scrollHeight,
        overflowY: getComputedStyle(list).overflowY,
        actionsBottom: Math.round(actions.getBoundingClientRect().bottom),
        viewport: window.innerHeight,
      };
    });
    console.log('mobile sender layout:', JSON.stringify(mobileLayout));
    if (mobileLayout.rows > 8 && mobileLayout.overflowY !== 'auto') {
      throw new Error('the sender file list is not constrained for large albums');
    }
    if (testFiles.length > 8 && mobileLayout.actionsBottom > mobileLayout.viewport + 240) {
      throw new Error(`Start transfer is buried off-screen (bottom ${mobileLayout.actionsBottom} vs viewport ${mobileLayout.viewport})`);
    }
    await mobilePage.waitForTimeout(700);
    await mobilePage.screenshot({ path: path.join(SHOTS, '08-mobile-room.png'), fullPage: true });
    await mobileContext.close();

    console.log('\nE2E PASS');
  } finally {
    if (browserA) await browserA.close();
    if (browserB) await browserB.close();
    server.kill('SIGTERM');
    for (const file of testFiles || []) {
      try {
        fs.unlinkSync(file.path);
      } catch {}
    }
  }
}

main().catch((error) => {
  console.error('\nE2E FAIL');
  console.error(error);
  process.exitCode = 1;
});
