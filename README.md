# Beam

Beam moves files directly between browsers over WebRTC. No app install, no account, no cloud storage, and no application-level file-size limit. A tiny Node server introduces the two devices and, when a direct WebRTC path is blocked or times out, falls back to an encrypted WebSocket relay that forwards bytes without storing them.

Pairing is one step on the receiver too: enter the 6-character code, open the invite link, or tap **Scan QR** and point the camera at the sender's QR code.

![Beam home](docs/screenshots/home.png)

## Why

Services like AlterSend move files peer-to-peer but top out around 6–8 MB/s. Beam is built around that use case with a tuned WebRTC data-channel pipeline: large chunks, buffered-amount backpressure, read-ahead, and direct streaming to disk. On a good Wi-Fi link it is designed for roughly 10–20 MB/s, with the real number set by the devices and the network.

## Quick start

```bash
npm install
npm start
# open http://localhost:3000
```

On one device: pick files, then share the 6-character code, invite link, or QR code. On the other: enter the code, tap **Scan QR** to scan the sender's QR code, or open the invite link, then accept.

### Real devices need HTTPS

Browsers only allow the camera (QR scanner), streaming to disk (OPFS), clipboard access, and some other APIs in a **secure context**. `http://localhost` counts as secure; `http://192.168.x.x` does not. For phone-to-laptop transfers, put Beam behind HTTPS:

```bash
# easiest: a temporary public HTTPS URL
cloudflared tunnel --url http://localhost:3000
# or
ngrok http 3000
```

Paste the printed `https://…` URL into the other device. Signaling, the QR scanner camera, and the WebRTC handshake use that origin; file bytes travel directly between the two browsers unless the relay fallback is needed.

Other options:

- **Caddy** with automatic TLS:

  ```caddyfile
  beam.example.com {
    reverse_proxy 127.0.0.1:3000
  }
  ```

- **Any container host** (Fly.io, Render, Railway, a VPS) that supports WebSockets. A `Dockerfile` is included:

  ```bash
  docker build -t beam .
  docker run --rm -p 3000:3000 beam
  ```

- **Your own TLS certificates** in front of `server.js`. The app uses `wss://` automatically when the page is served over HTTPS.

## Deploy on Render (always online)

Beam needs a small server with WebSocket support, so the laptop does not have to stay on. Render runs `server.js` unchanged, terminates HTTPS for you (so the QR camera and OPFS disk streaming work on phones), and supports WebSockets for signaling and the relay fallback.

**One-click Blueprint deploy:** open this link while signed in to Render with GitHub, approve access to the repository, and click **Apply**:

```
https://render.com/deploy?repo=https://github.com/kazi343534/beamdrop
```

Render reads `render.yaml` from the repo and creates a free Node web service named `beamdrop` in the **Singapore** region (closest to Bangladesh), with health check `/healthz` and auto-deploy on every push to `main`.

**Manual setup instead:** in the Render dashboard choose **New → Web Service**, connect the GitHub repo `kazi343534/beamdrop`, then use:

| Setting | Value |
| --- | --- |
| Language / Runtime | Node |
| Region | Singapore (or the closest to you) |
| Branch | `main` |
| Build Command | `npm ci --omit=dev` |
| Start Command | `npm start` |
| Instance Type | Free |
| Health Check Path | `/healthz` |
| Environment variables | `NODE_VERSION=22.11.0`, `NODE_ENV=production` |

When the deploy finishes, Render gives you an HTTPS URL like `https://beamdrop-xxxx.onrender.com`. Use that URL on both devices from anywhere; no ngrok, no laptop needed.

Good to know about the free plan:

- A free service **sleeps after 15 minutes without traffic** (no page loads and no WebSocket messages). The next visit wakes it in roughly 30–60 seconds, so the very first page load may look slow; after that it stays awake while a room is open. A paid instance (or a scheduled ping) avoids the cold start.
- Rooms live in the instance's memory, so a restart or sleep ends open rooms; simply start a new room.
- Free instances include 100 GB/month of outbound bandwidth and 512 MB RAM. Direct P2P transfers do not use server bandwidth, only the relay fallback does.
- Each push to `main` redeploys automatically.

**Why not Vercel?** Vercel Functions cap a WebSocket connection's lifetime (5 minutes on Hobby, even with the newer WebSocket support) and do not keep an in-memory room map shared across invocations. Beam's room TTL (30 minutes) and `/relay` fallback need longer-lived connections and shared state, so deploying there means rewriting signaling and relay around an external store, and long relay transfers would still be cut off. Render, Railway, Fly.io, or any container host (the included `Dockerfile` works) run the existing server without changes.

## How it works

```
 Browser A (sender)                     Browser B (receiver)
 ┌──────────────────┐                   ┌──────────────────┐
 │ file picker      │                   │ QR scan / code   │
 │ framed chunks ───┼── WebRTC SCTP ───▶│ OPFS / memory    │
 │ data channel     │   (DTLS encrypted)│ data channel     │
 └────────┬─────────┘                   └────────┬─────────┘
          │  blocked / timed out?                │
          └──────────────┬───────────────────────┘
                         ▼
             ┌─────────────────────────┐
             │ signaling server        │
             │ /ws  SDP + ICE, rooms   │
             │ /relay  fallback relay  │
             │ max 2 peers, no storage │
             └─────────────────────────┘
```

- **Signaling** (`server.js`): static file server plus a WebSocket endpoint at `/ws`. Rooms live in memory for 30 minutes, hold at most two peers, and use codes drawn from a 32-character alphabet (no ambiguous `0/O/1/I`). Room creation and joining are rate-limited per IP. A heartbeat drops dead sockets; no file data is accepted on `/ws`.
- **Transport** (`public/app.js`): two SCTP data channels. `ctrl` carries JSON control messages (`manifest`, `accept`, `decline`, `credit`, `file-start`, `file-done`, `file-received`, `all-done`, `transfer-complete`, `cancel`, `error`). `data` carries binary protocol-v2 frames: a 24-byte header (4-byte magic `BM2\x01`, 16-bit file index, 16-bit flags, 64-bit byte offset, 32-bit payload length, 32-bit CRC32) followed by up to 256 KB of payload. Read-ahead, `bufferedAmount` high/low watermarks, and a receiver-advertised credit window (16 MB) keep the pipe full without exhausting memory on either side. The sender pipelines up to four files at once (`TUNE.fileWindow`) while the receiver confirms files asynchronously, so albums of hundreds of photos do not pay a full round trip of dead air per file.
- **Reliability**: every chunk is offset-checked and CRC32-verified on arrival. A receiver confirms each file with its byte count, then confirms the whole transfer after all files are flushed to storage. Timeouts cover accept, per-file completion, and final confirmation; both sides can cancel and propagate the reason. If WebRTC negotiation fails or no direct channel opens within 8 seconds, both peers automatically switch to the `/relay` WebSocket endpoint.
- **Relay fallback** (`/relay?code=…&role=…`): the server only accepts paired members of an existing two-peer room, relays string control messages and binary frames verbatim to the other peer, and never stores them. A 64 MB per-peer backpressure cap drops wedged peers. Relay sockets are covered by the same heartbeat.
- **QR pairing**: the sender shows a QR code containing the invite link. The receiver's **Scan QR** opens the camera (`getUserMedia`, rear camera preferred); decoding uses the native `BarcodeDetector` when available and the vendored `jsQR` otherwise. On success the room code is filled in and the room is joined automatically. Camera tracks are stopped as soon as the scanner closes.
- **Receiving**: the receiver creates an Origin Private File System folder (`beam-<room>-<timestamp>`) and streams each file to disk in 2 MB batches. Browsers with `FileSystemFileHandle.createWritable()` use it directly (`opfs`). Safari and iOS versions that only expose `createSyncAccessHandle()` use a dedicated worker (`public/opfs-worker.js`, `opfs-sync`) that opens, writes, flushes, and closes each file without blocking the page. Handles are opened lazily one file at a time and closed when that file completes, so selecting a 200-photo album does not create 200 open writers. Memory (`memory`) is only the last resort when no OPFS write API exists, with a warning when the batch exceeds 256 MB. Credit is returned to the sender only after bytes are written (or fit inside the receive window), so RAM stays bounded. While a transfer is active, Beam also requests a Screen Wake Lock where supported so the phone does not sleep mid-transfer.
- **Saving to the gallery / share sheet**: on phones and tablets, each image or video gets a **Save to Gallery** button that opens the system share sheet (`navigator.share` with files). Choose **Save Image** / **Save Video** on iOS or **Save to Photos** / **Gallery** on Android. Browsers cannot write to the OS gallery silently; this is the closest supported flow. Other files show **Save**. **Save all** shares the whole batch when the share sheet accepts the files; on touch devices where batch sharing is unsupported it is hidden, because mobile browsers block repeated automatic downloads after the first file, so use the per-file buttons instead. When the share sheet is unavailable, buttons fall back to normal downloads. On desktop every file offers **Download**. Files written to OPFS stay in browser storage until **Delete received files** is pressed or site data is cleared; in-memory fallbacks disappear when the tab closes.

## Performance

The sender uses 256 KB chunks, an 8 MB high-water mark, a 4 MB low-water mark, 2 MB OPFS write batches, two frames of read-ahead, and a 16 MB receiver credit window with 1 MB credit refills. These live in `TUNE` at the top of `public/app.js` and can be overridden for experiments:

```
http://localhost:3000/?debug=1&chunk=128&hw=4&lw=2&read=2&win=8&mem=1
```

- `chunk` — chunk size in KB (16–256)
- `hw` / `lw` — high/low buffered-amount watermarks in MB
- `read` — read-ahead frames
- `win` — receiver credit window in MB (2–64)
- `fw` — files allowed in flight on the sender (1–32, default 4)
- `storage=sync` — force the worker-based OPFS write path
- `storage=writable` — force `createWritable()` (falls back to memory if unavailable)
- `storage=memory` — force in-memory receiving
- `mem=1` — same as `storage=memory` (requires `?debug=1`)

Force the relay path with `?relay=1` (handy for testing or when a network blocks WebRTC without clearly failing). `?debug=1` also exposes `window.__beam` for inspection.

Measured on a loaded 8 GB M1 with both peers running as separate Chrome processes on the **same machine**:

| Test | Throughput |
| --- | --- |
| Raw WebRTC data channel, 128 KB chunks | 10.7 MB/s |
| Raw WebRTC data channel, 256 KB chunks | 10.4 MB/s |
| Beam, 100 MB single file, OPFS | 9.3 MB/s |
| Beam, 100 MB single file, memory mode | 7.2 MB/s |

The raw channel ceiling on that machine was about 10.7 MB/s, and Beam reached 87% of it while handling UI, framing, and disk writes. A real two-device test does not share one CPU between sender and receiver, so expect better results on a clean Wi-Fi LAN. Throughput still depends on the wireless link, browser SCTP implementation, storage speed, and CPU.

These numbers move with system load. Repeated runs on the same machine ranged from about 3 to 12.4 MB/s app-reported as other applications competed for CPU; a 20 MB run reached 12.4 MB/s (7.9 MB/s including room setup and handshake). If a transfer looks slow, close heavy apps and re-test before changing tuning values.

## Getting to 20 MB/s

The room header shows a path badge once the peers connect:

- **Local · N ms** — direct on your LAN. Good.
- **Internet · N ms** — the peers found each other through STUN, so bytes are crossing your internet connection. A typical home upload link limits this to 3–5 MB/s. Put both devices on the same Wi-Fi and start a new room.
- **Relay** — no direct path was available (or `?relay=1` was used), so bytes are going through Beam's `/relay` WebSocket fallback. It works on restrictive networks but is limited by the server/tunnel link and is not end-to-end encrypted beyond the TLS connection to the server.

If the badge says **Internet** while both devices appear to be on the same Wi-Fi, the router is blocking direct client-to-client traffic. Common causes:

- Guest network or "AP isolation" / "client isolation" enabled.
- Phone on cellular instead of Wi-Fi.
- A VPN active on either device.
- Two different networks (for example, laptop on Ethernet behind one router, phone on a repeater that isolates clients).

If the badge says **Local** but speed is still low:

- 20 MB/s needs about 160 Mbps sustained. A 2.4 GHz Wi-Fi link often tops out at 4–8 MB/s; use 5 GHz and stay near the router.
- Test whether disk writes are the limit by adding `&mem=1` to the receiver's URL (requires `?debug=1`). If memory mode is much faster, the device's storage is the bottleneck.
- Try larger buffers on the sender: `?debug=1&chunk=256&hw=16&lw=8&read=3`.
- iPhone browsers all use WebKit and generally sustain less WebRTC throughput than Chromium on Android. Compare with an Android/Chrome device if possible.

When the path badge says **Local** or **Internet**, the ngrok/Cloudflare tunnel only relays the handshake and does not limit speed. On the **Relay** path, bytes do pass through the tunnel, so free ngrok bandwidth and latency become the limit (local same-machine tests still reached ~18 MB/s).

## Screenshots

| Room | Incoming offer |
| --- | --- |
| ![Sender room](docs/screenshots/room.png) | ![Incoming offer](docs/screenshots/incoming.png) |

| Received files | Mobile |
| --- | --- |
| ![Received files](docs/screenshots/received.png) | ![Mobile home](docs/screenshots/mobile.png) |

## Browser support

Chrome, Edge, and other Chromium browsers are the primary target. Firefox and Safari support the core WebRTC flow. For disk writes Beam uses `createWritable()` where available and otherwise the worker-based `createSyncAccessHandle()` path that Safari and iOS use, so photos still stream to disk instead of RAM; memory is the fallback only when neither OPFS write API exists. Persistent-storage quotas vary by browser and device, and large transfers need enough free space. Backgrounding a tab may throttle or interrupt a transfer; the Screen Wake Lock only keeps the screen awake while the tab stays in front.

## Limitations

- **Relay is not end-to-end encrypted.** Direct WebRTC transfers use DTLS end-to-end. When Beam falls back to `/relay`, traffic is encrypted in transit by WSS/TLS between each browser and the server, and the server forwards frames without storing them, but the server process can see relayed bytes. Use direct mode (Local/Internet badge) when the server itself must not be trusted with content.
- **Gallery saving goes through the share sheet.** Mobile browsers do not let a web page write directly into Photos/Gallery; **Save to Gallery** opens the system share sheet where the user confirms the save. The exact wording varies by OS and browser. For a large album on a phone, save files one at a time with the per-file buttons; browsers block scripted batch downloads and most share targets reject hundreds of files at once.
- **Two peers per room.** It is a one-to-one transfer, not a group share.
- **iPhone photo picker batches.** When photos are chosen from the iPhone Photo Library, iOS downloads any iCloud originals and converts them one at a time before the page receives anything. A large selection can sit on the picker with no progress, and if one photo fails iOS discards the whole selection. On the home screen or in the sender room, pick about 20 photos at a time and tap **Add more files** for the next batch; Beam combines the batches into one transfer and the receiver still streams the whole album to disk.
- **No folder trees.** Select the files themselves; directory structure is not preserved.
- **No resume.** Closing a tab mid-transfer cancels it. Partial OPFS folders may remain until site data is cleared.
- **No background transfer.** Keep the tab open and awake for the duration.
- **No authentication.** Anyone with the code or invite link can join the room (up to two peers). Treat the code as a secret while a transfer is pending.

## Security notes

- On the direct path, file bytes are encrypted end-to-end by WebRTC's DTLS and never pass through the signaling server.
- On the relay fallback path, bytes travel over WSS/TLS through the server, are forwarded to the paired peer only, and are not written to disk. Relay connections are rejected unless both roles belong to an active room.
- Room codes are **not** an authentication mechanism. The server does not verify peer identity.
- The server sends a strict Content Security Policy, `X-Frame-Options: DENY`, `nosniff`, and a no-referrer policy. Camera access is allowed only for same-origin pages via `Permissions-Policy: camera=(self)` and is used only while the QR scanner is open. There are no inline scripts and no third-party network assets.
- STUN lookups contact Google and Cloudflare; everything else is same-origin.

## Testing

The end-to-end tests use `playwright-core` with your installed Chrome, spawn two separate browser processes, and verify byte counts and file sizes after real transfers.

```bash
npm run test:e2e                    # 200 MB single file over WebRTC
SIZE_MB=100 npm run test:e2e        # custom size
MULTI=1 SIZE_MB=10 npm run test:e2e # 1 KB + 0 B + 10 MB files
HEADFUL=1 npm run test:e2e          # watch the browsers
CHROME_PATH=/path/to/chrome npm run test:e2e

npm run test:e2e:relay              # force the /relay WebSocket path
npm run test:e2e:fallback           # simulate blocked WebRTC and verify automatic relay fallback
npm run test:e2e:photos             # 200-photo album (~46 MB) to OPFS
npm run test:e2e:photos-sync        # same album with createWritable() removed, forcing the opfs-sync worker path
npm run test:features               # QR scanner (fake camera) + mobile share-sheet gallery save
```

`test:e2e:multi` runs the multi-file variant. `test:e2e:relay` and `test:e2e:fallback` assert that the path badge reports **Relay** before transferring. The photo tests generate 200 `.jpg` files in mixed sizes, verify every byte and file count, check the storage backend (`opfs` vs `opfs-sync`), and confirm **Delete received files** removes the OPFS folder. For a realistic album size:

```bash
PHOTOS=200 PHOTO_MIN_KB=800 PHOTO_MAX_KB=1600 NO_WRITABLE=1 EXPECT_STORAGE=opfs-sync \
  DONE_TIMEOUT=300000 npm run test:e2e
```

`PHOTOS` sets the file count, `PHOTO_MIN_KB`/`PHOTO_MAX_KB` the size range, `NO_WRITABLE=1` hides `createWritable()` to emulate Safari/iOS before 26, and `EXPECT_STORAGE` fails the run if the receiver picked a different backend. To exercise adding files in several batches through the room's **Add more files** box:

```bash
PHOTOS=60 BATCHES=3 DONE_TIMEOUT=120000 npm run test:e2e
``` `test:features` generates a QR video fed to Chrome's fake camera, waits for the receiver to join by scanning it, then checks that the image row exposes **Save to Gallery** and invokes the share API with the exact image bytes.

Tuning overrides can be passed through `QUERY`:

```bash
SIZE_MB=100 QUERY="chunk=128&hw=4&read=2&mem=1" npm run test:e2e
```

The run writes screenshots to `shots/`.

## Project layout

```
server.js              static server + /ws signaling rooms + /relay fallback
public/
  index.html           home, room, and QR scanner UI
  styles.css           layout, responsive styling, animation
  app.js               WebRTC, protocol v2, relay, QR scanner, OPFS, saving, UI logic
  opfs-worker.js       dedicated worker for the Safari/iOS createSyncAccessHandle OPFS path
  favicon.svg
  vendor/qrcode.js     vendored MIT QR generator
  vendor/jsqr.js       vendored Apache-2.0 QR decoder (fallback when BarcodeDetector is unavailable)
scripts/e2e.mjs        two-browser transfer tests (P2P, relay, fallback, photo albums)
scripts/e2e-features.mjs  QR scanner and mobile gallery-save feature test
docs/screenshots/      README images
Dockerfile             production container image
render.yaml            Render Blueprint (free Node web service, HTTPS + WebSockets)
```

## License

MIT. See [LICENSE](LICENSE).
