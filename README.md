# Beam

Beam moves files directly between browsers over WebRTC, **end-to-end encrypted** with ephemeral ECDH P-256 keys and AES-256-GCM. No app install, no account, no cloud storage, and no application-level file-size limit. A tiny Node server introduces the two devices and, when a direct WebRTC path is blocked or times out, falls back to a WebSocket relay that forwards ciphertext without being able to read it or store it.

Pairing is one step on the receiver too: enter the 6-character code, open the invite link, or tap **Scan QR** and point the camera at the sender's QR code. Once connected, both devices show the same security code so you can confirm there is nobody in the middle.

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

Browsers only allow the camera (QR scanner), streaming to disk (OPFS), the Web Crypto API used for end-to-end encryption, clipboard access, and some other APIs in a **secure context**. `http://localhost` counts as secure; `http://192.168.x.x` does not. Without Web Crypto, Beam disables sending and shows a message asking for HTTPS instead of sending plaintext. For phone-to-laptop transfers, put Beam behind HTTPS:

```bash
# easiest: a temporary public HTTPS URL
cloudflared tunnel --url http://localhost:3000
# or
ngrok http 3000
```

Paste the printed `https://…` URL into the other device. Signaling, the QR scanner camera, and the WebRTC handshake use that origin; end-to-end encrypted file bytes travel directly between the two browsers unless the relay fallback is needed.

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

- A free service **sleeps after 15 minutes without inbound traffic** (no HTTP requests and no WebSocket messages). The next visit wakes it in about a minute (Render shows a loading page), so the very first page load may look slow; after that it stays awake while a room is open. A paid instance (or a scheduled ping) avoids the cold start.
- Free instances have **512 MB RAM and 0.1 CPU**, and free web services share **750 free instance hours per workspace per month**; a service kept awake around the clock uses almost all of them. Render may also restart a free service at any time.
- Rooms live in the instance's memory, so a restart or sleep ends open rooms; simply start a new room.
- The Hobby workspace includes **5 GB/month of outbound bandwidth** across all services (reduced from 100 GB in April 2026). Page assets, signaling, and relayed transfers count toward it; direct P2P file data does not. Past 5 GB, Render bills $0.15/GB if a payment method is on file, otherwise free services are suspended for the rest of the month. The relay is therefore only practical for occasional fallbacks on the free plan: at ~7 MB/s, 5 GB is about 12 minutes of total relayed transfer.
- Each push to `main` redeploys automatically.

**Why not Vercel?** Vercel Functions cap a WebSocket connection's lifetime (5 minutes on Hobby, even with the newer WebSocket support) and do not keep an in-memory room map shared across invocations. Beam's room TTL (30 minutes) and `/relay` fallback need longer-lived connections and shared state, so deploying there means rewriting signaling and relay around an external store, and long relay transfers would still be cut off. Render, Railway, Fly.io, or any container host (the included `Dockerfile` works) run the existing server without changes.

## How it works

```
 Browser A (sender)                              Browser B (receiver)
 ┌────────────────────────┐                      ┌────────────────────────┐
 │ pick files             │                      │ QR scan / enter code   │
 │ seal: AES-256-GCM      │                      │ open: AES-256-GCM      │
 └───────────┬────────────┘                      └────────────▲───────────┘
             │  ephemeral ECDH P-256 keys exchanged in room  │
             ├─────────── direct WebRTC SCTP ────────────────┤  E2E + DTLS
             │                                               │
             └──────────── blocked / timed out? ────────────┘
                            ▼
              ┌───────────────────────────────┐
              │ server.js                     │
              │ /ws    signaling + rooms      │
              │ /relay forwards public keys,  │
              │        envelopes, ciphertext  │
              │ no file storage, max 2 peers  │
              └───────────────────────────────┘
```

- **Signaling** (`server.js`): static file server plus a WebSocket endpoint at `/ws`. Rooms live in memory for 30 minutes, hold at most two peers, and use codes drawn from a 32-character alphabet (no ambiguous `0/O/1/I`). Room creation and joining are rate-limited per IP. A heartbeat drops dead sockets; no file data is accepted on `/ws`.
- **Transport and protocol v3** (`public/app.js`): two SCTP data channels on the direct path, mirrored by one WebSocket on the relay path. `ctrl` carries JSON control messages (`manifest`, `accept`, `decline`, `credit`, `file-done`, `file-received`, `all-done`, `transfer-complete`, `cancel`, `error`), each sealed in an encrypted `{t:'enc', n, d}` envelope. `data` carries encrypted binary frames; inside the ciphertext is a 24-byte header (4-byte magic `BM2\x01`, 16-bit file index, 16-bit flags, 64-bit byte offset, 32-bit payload length, 32-bit CRC32) followed by up to ~256 KB of payload. The only plaintext app message is the `eckey` public-key handshake. Read-ahead, `bufferedAmount` high/low watermarks, and a receiver-advertised credit window (16 MB) keep the pipe full without exhausting memory on either side. The sender pipelines up to four files at once (`TUNE.fileWindow`) while the receiver confirms files asynchronously, so albums of hundreds of photos do not pay a full round trip of dead air per file.
- **Reliability**: every chunk is authenticated by AES-GCM, then offset-checked and CRC32-verified after decryption. A receiver confirms each file with its byte count, then confirms the whole transfer after all files are flushed to storage. Timeouts cover accept, per-file completion, and final confirmation; both sides can cancel and propagate the reason. If WebRTC negotiation fails or no direct channel opens within 8 seconds, both peers automatically switch to the `/relay` WebSocket endpoint.
- **Relay fallback** (`/relay?code=…&role=…`): the server only accepts paired members of an existing two-peer room and forwards sealed envelopes and ciphertext frames verbatim to the other peer. It never stores them and cannot read file names, control messages, or content. A 64 MB per-peer backpressure cap drops wedged peers. Relay sockets are covered by the same heartbeat.
- **QR pairing**: the sender shows a QR code containing the invite link. The receiver's **Scan QR** opens the camera (`getUserMedia`, rear camera preferred); decoding uses the native `BarcodeDetector` when available and the vendored `jsQR` otherwise. On success the room code is filled in and the room is joined automatically. Camera tracks are stopped as soon as the scanner closes.
- **Receiving**: the receiver creates an Origin Private File System folder (`beam-<room>-<timestamp>`) and streams each file to disk in 2 MB batches. Browsers with `FileSystemFileHandle.createWritable()` use it directly (`opfs`). Safari and iOS versions that only expose `createSyncAccessHandle()` use a dedicated worker (`public/opfs-worker.js`, `opfs-sync`) that opens, writes, flushes, and closes each file without blocking the page. Handles are opened lazily one file at a time and closed when that file completes, so selecting a 200-photo album does not create 200 open writers. Memory (`memory`) is only the last resort when no OPFS write API exists, with a warning when the batch exceeds 256 MB. Credit is returned to the sender only after bytes are written (or fit inside the receive window), so RAM stays bounded. While a transfer is active, Beam also requests a Screen Wake Lock where supported so the phone does not sleep mid-transfer.
- **Saving to the gallery / share sheet**: on phones and tablets, each image or video gets a **Save to Gallery** button that opens the system share sheet (`navigator.share` with files). Choose **Save Image** / **Save Video** on iOS or **Save to Photos** / **Gallery** on Android. Browsers cannot write to the OS gallery silently; this is the closest supported flow. Other files show **Save**. **Save all** shares the whole batch when the share sheet accepts the files; on touch devices where batch sharing is unsupported it is hidden, because mobile browsers block repeated automatic downloads after the first file, so use the per-file buttons instead. When the share sheet is unavailable, buttons fall back to normal downloads. On desktop every file offers **Download**. Files written to OPFS stay in browser storage until **Delete received files** is pressed or site data is cleared; in-memory fallbacks disappear when the tab closes.

## End-to-end encryption

Beam encrypts the application payload itself, not just the transport, so the same protection applies on the direct WebRTC path and on the relay fallback. The relay only ever sees public keys, ciphertext envelopes, and binary ciphertext.

**Handshake**

1. As soon as a transport opens (direct channels or the relay), each browser generates an ephemeral **ECDH P-256** key pair with Web Crypto. The private key is created non-extractable and lives only in that page's memory.
2. The browsers exchange raw public keys (65-byte uncompressed points) in a single plaintext `eckey` control message: `{t:'eckey', v:3, alg:'ECDH-P256-AES-256-GCM', key}`.
3. Each side derives the shared secret with ECDH, then runs **HKDF-SHA-256** with `salt = SHA-256(senderPublicKey || receiverPublicKey)` and three labels to obtain separate **sender→receiver** and **receiver→sender** AES-256-GCM keys plus the bytes for a security code. Both peers derive the same two keys; neither key is ever transmitted.
4. Both screens show a 6-character **security code** (for example `K6L5FK`) in the sidebar. Compare it on both devices before sending anything sensitive.

**Record protection**

- **Control messages** (`manifest`, `accept`, `credit`, `file-done`, `cancel`, …) are serialized to JSON, sealed with AES-256-GCM, and sent as `{t:'enc', n:<base64 nonce>, d:<base64 ciphertext+tag>}`. A separate AAD string (`beam/e2e/v1 control`) binds them to the control channel.
- **Data frames** (24-byte `BM2` header + payload) are sealed whole, so the header — file index, byte offset, length, CRC32 — is encrypted too. On the wire each frame is `nonce(12) || ciphertext || tag(16)`: 28 bytes of overhead per chunk, accounted for in the 256 KB chunk sizing so both the direct SCTP message limit and the relay stay within bounds. File data uses its own AAD (`beam/e2e/v1 data`).
- **Nonces** are 12 bytes: a random 4-byte per-session prefix followed by a 64-bit message counter. Data frames and control envelopes share the same per-direction counter, so a nonce is never reused under a key.
- **Integrity:** a modified or corrupted frame fails the GCM tag check (128-bit tag) and aborts the transfer with an authentication error instead of saving tampered bytes. Malformed or truncated frames are rejected too.
- **Key separation:** each direction has its own key, so ciphertext produced by one peer cannot be reflected back as if it came from the other.
- The direct WebRTC path is therefore **double-encrypted**: Beam's AES-256-GCM runs inside WebRTC's DTLS. On the relay path, `/relay` forwards only public keys and sealed frames.
- Peers running the older plaintext protocol v2 are rejected with a reload message. Browsers without Web Crypto fail closed: controls are disabled and a message explains that HTTPS is required.

### What the security code proves — and what it does not

- **Verify the code out-of-band.** The key exchange happens through the room, so Beam does not pre-authenticate the other device. A malicious server could swap public keys and sit in the middle; both sides would then show *different* security codes. Comparing the code in person or over another channel detects that. If the codes match, both browsers hold the same keys.
- The code carries 30 bits derived from the shared secret (6 characters from a 32-symbol alphabet, no ambiguous `0/O/1/I`). It is a human-checkable cheat-detector, not a password or a login.
- **Forward secrecy per connection:** keys exist only in each page's memory and are discarded when the connection closes or the page reloads.
- **The relay still sees metadata:** IP addresses, the room code, timing, direction, and ciphertext lengths (which approximate file sizes and chunk counts). File names, MIME types, manifest sizes, control messages, offsets, CRCs, and contents are encrypted.
- **Received files are not encrypted at rest by Beam.** Decrypted files stay in the browser's OPFS storage in plaintext until **Delete received files** is used or site data is cleared. Use full-disk encryption on the device if that matters.
- **The serving origin is part of the trust boundary.** `server.js` serves the HTML and JavaScript too, so an operator who serves modified app code can do anything a normal web page can. Self-host, or pin a commit you have reviewed, if you do not trust the host.
- This is a small, readable implementation that has **not been independently audited**. It uses the browser's Web Crypto primitives (ECDH P-256, HKDF-SHA-256, AES-256-GCM), but the protocol design and surrounding code are Beam's own.

## Performance

The sender uses up to 256 KB plaintext chunks (wire frames add 28 bytes of AES-GCM nonce and tag, and chunk sizing subtracts that overhead), an 8 MB high-water mark, a 4 MB low-water mark, 2 MB OPFS write batches, two frames of read-ahead, and a 16 MB receiver credit window with 1 MB credit refills. These live in `TUNE` at the top of `public/app.js`. With `?debug=1`, individual values can be overridden for experiments (overrides apply only when present in the URL):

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

Measured with end-to-end encryption enabled (protocol v3) on an 8 GB M1, both peers running as separate headless Chrome processes on the **same machine**, loopback connection, `?debug=1` with default tuning:

| Test | App-reported | Wall time · wall speed |
| --- | --- | --- |
| Direct WebRTC, 100 MB single file, OPFS | 19.1 MB/s | 6.09 s · 16.4 MB/s |
| Relay fallback (`?relay=1`), 10 MB single file, OPFS | 28.9 MB/s | 1.25 s · 8.0 MB/s |
| 200-photo album (~46 MB), OPFS | 12.8 MB/s | 4.65 s · 9.9 MB/s |
| 200-photo album (~46 MB), Safari-style `opfs-sync` worker | 12.1 MB/s | 4.84 s · 9.5 MB/s |

App-reported throughput excludes the offer/accept handshake; wall time includes it, which is why short transfers look slower per second. On the deployed Render instance over a real internet connection, direct P2P transfers have measured around **6–8 MB/s**. A real two-device test does not share one CPU between sender and receiver, but real Wi-Fi and internet links, browser SCTP implementations, storage speed, and CPU all move the number; AES-GCM overhead is a small share of the cost.

These numbers move with system load. If a transfer looks slow, close heavy apps and run a larger file before changing tuning values.

## Getting to 20 MB/s

The room header shows a lock **E2E** badge once keys are derived (compare the security code in the sidebar on both devices) and a path badge once the peers connect:

- **Local · N ms** — direct on your LAN. Good.
- **Internet · N ms** — the peers found each other through STUN, so bytes are crossing your internet connection. A typical home upload link limits this to 3–5 MB/s. Put both devices on the same Wi-Fi and start a new room.
- **Relay** — no direct path was available (or `?relay=1` was used), so bytes are going through Beam's `/relay` WebSocket fallback. Files are still end-to-end encrypted and the server only forwards ciphertext, but throughput is limited by the server/tunnel link.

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

When the path badge says **Local** or **Internet**, the ngrok/Cloudflare tunnel only relays the handshake and does not limit speed. On the **Relay** path, ciphertext does pass through the tunnel, so free ngrok bandwidth and latency become the limit (local same-machine relay tests still reached ~29 MB/s app-reported, 8.0 MB/s including setup).

## Screenshots

| Room | Incoming offer |
| --- | --- |
| ![Sender room](docs/screenshots/room.png) | ![Incoming offer](docs/screenshots/incoming.png) |

| Received files | Mobile |
| --- | --- |
| ![Received files](docs/screenshots/received.png) | ![Mobile home](docs/screenshots/mobile.png) |

## Browser support

Chrome, Edge, and other Chromium browsers are the primary target. Firefox and Safari support the core WebRTC flow. End-to-end encryption requires the Web Crypto API (ECDH P-256, HKDF-SHA-256, AES-256-GCM), which all current Chrome, Edge, Firefox, and Safari versions provide in secure contexts; without it Beam disables sending rather than falling back to plaintext. For disk writes Beam uses `createWritable()` where available and otherwise the worker-based `createSyncAccessHandle()` path that Safari and iOS use, so photos still stream to disk instead of RAM; memory is the fallback only when neither OPFS write API exists. Persistent-storage quotas vary by browser and device, and large transfers need enough free space. Backgrounding a tab may throttle or interrupt a transfer; the Screen Wake Lock only keeps the screen awake while the tab stays in front.

## Limitations

- **Trust depends on comparing the security code.** Beam encrypts payloads end-to-end on both the direct and relay paths, but ECDH public keys are exchanged in-band. A malicious server could substitute its own keys, in which case the 6-character code on the two devices would differ. Compare it out-of-band before sending sensitive files.
- **Relay metadata is visible to the server.** The relay sees only public keys and ciphertext, but it can still observe IP addresses, the room code, timing, direction, and ciphertext sizes (which approximate file sizes).
- **No encrypted storage at rest.** Received files sit decrypted in the browser's OPFS storage until deleted; Beam does not encrypt them on disk.
- **Gallery saving goes through the share sheet.** Mobile browsers do not let a web page write directly into Photos/Gallery; **Save to Gallery** opens the system share sheet where the user confirms the save. The exact wording varies by OS and browser. For a large album on a phone, save files one at a time with the per-file buttons; browsers block scripted batch downloads and most share targets reject hundreds of files at once.
- **Two peers per room.** It is a one-to-one transfer, not a group share.
- **iPhone photo picker batches.** When photos are chosen from the iPhone Photo Library, iOS downloads any iCloud originals and converts them one at a time before the page receives anything. A large selection can sit on the picker with no progress, and if one photo fails iOS discards the whole selection. On the home screen or in the sender room, pick about 20 photos at a time and tap **Add more files** for the next batch; Beam combines the batches into one transfer and the receiver still streams the whole album to disk.
- **No folder trees.** Select the files themselves; directory structure is not preserved.
- **No resume.** Closing a tab mid-transfer cancels it. Partial OPFS folders may remain until site data is cleared.
- **No background transfer.** Keep the tab open and awake for the duration.
- **No account authentication.** Anyone with the code or invite link can join the room (up to two peers). The security code proves both devices share one encrypted session; it does not prove who the other person is. Treat the room code as a secret while a transfer is pending.

## Security notes

- **Application-layer E2E (protocol v3):** ephemeral ECDH P-256 per transport session, HKDF-SHA-256 key derivation with a transcript salt, directional AES-256-GCM keys with 128-bit tags, unique 96-bit nonces (random 4-byte prefix + 64-bit counter), and distinct AAD for control and data frames. See [End-to-end encryption](#end-to-end-encryption).
- **Direct path:** Beam's AES-GCM runs inside WebRTC's DTLS, so file payloads are double-encrypted and never pass through the signaling server. ICE/STUN reveals peer IP addresses to the other peer as with any WebRTC app.
- **Relay path:** the server only accepts paired members of an active room and forwards `eckey` public keys, sealed `enc` envelopes, and encrypted binary frames. Over WSS/TLS it does not store them and cannot read file names, control messages, or content. Relay connections are rejected unless both roles belong to an existing room.
- **No plaintext fallback:** old plaintext protocol messages are ignored and answered with an upgrade error; browsers without Web Crypto cannot start or join a room.
- **No authentication of peers:** room codes are not an authentication mechanism and the server does not verify identity. The security code is a fingerprint of the negotiated keys; compare it out-of-band to rule out a man-in-the-middle.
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
npm run test:e2e:crypto             # inspect relay traffic for plaintext leaks + tamper rejection
npm run test:e2e:photos             # 200-photo album (~46 MB) to OPFS
npm run test:e2e:photos-sync        # same album with createWritable() removed, forcing the opfs-sync worker path
npm run test:features               # QR scanner (fake camera) + mobile share-sheet gallery save
```

Every transfer test waits for the E2E handshake on both pages, checks that the security code is a valid 6-character code and identical on both peers, and confirms the **E2E** badge and **Security code** block are visible. `test:e2e:multi` runs the multi-file variant. `test:e2e:relay` and `test:e2e:fallback` assert that the path badge reports **Relay** before transferring (with encryption active). The photo tests generate 200 `.jpg` files in mixed sizes, verify every byte and file count, check the storage backend (`opfs` vs `opfs-sync`), and confirm **Delete received files** removes the OPFS folder.

`test:e2e:crypto` (port 3233) forces the relay and sits a Playwright WebSocket route between the receiver and the server. It asserts that every text frame the relay forwards is either an `eckey` handshake (valid 65-byte P-256 point) or an `enc` envelope with a 12-byte nonce, that every binary frame is ciphertext with no `BM2` magic, file name, or plaintext marker, that all nonces are unique, and that the wire overhead is exactly 52 bytes per data frame (24-byte header + 28-byte AES-GCM nonce/tag). It then repeats the transfer and flips one bit in a binary frame; both peers must abort with an authentication error, clearing the transfer state and never showing the done card.

For a realistic album size:

```bash
PHOTOS=200 PHOTO_MIN_KB=800 PHOTO_MAX_KB=1600 NO_WRITABLE=1 EXPECT_STORAGE=opfs-sync \
  DONE_TIMEOUT=300000 npm run test:e2e
```

`PHOTOS` sets the file count, `PHOTO_MIN_KB`/`PHOTO_MAX_KB` the size range, `NO_WRITABLE=1` hides `createWritable()` to emulate Safari/iOS before 26, and `EXPECT_STORAGE` fails the run if the receiver picked a different backend. To exercise adding files in several batches through the room's **Add more files** box:

```bash
PHOTOS=60 BATCHES=3 DONE_TIMEOUT=120000 npm run test:e2e
```

`test:features` generates a QR video fed to Chrome's fake camera, waits for the receiver to join by scanning it (and for the E2E handshake), then checks that the image row exposes **Save to Gallery** and invokes the share API with the exact image bytes.

Tuning overrides can be passed through `QUERY` (only parameters actually present in the URL are applied; absent ones keep their defaults):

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
  app.js               E2E crypto (ECDH P-256 + AES-256-GCM), WebRTC, protocol v3, relay, QR scanner, OPFS, saving, UI logic
  opfs-worker.js       dedicated worker for the Safari/iOS createSyncAccessHandle OPFS path
  favicon.svg
  vendor/qrcode.js     vendored MIT QR generator
  vendor/jsqr.js       vendored Apache-2.0 QR decoder (fallback when BarcodeDetector is unavailable)
scripts/e2e.mjs        two-browser transfer tests (P2P, relay, fallback, photo albums, E2E code checks)
scripts/e2e-features.mjs  QR scanner and mobile gallery-save feature test
scripts/e2e-crypto.mjs    relay ciphertext inspection and tamper-rejection test
docs/screenshots/      README images
Dockerfile             production container image
render.yaml            Render Blueprint (free Node web service, HTTPS + WebSockets)
```

## License

MIT. See [LICENSE](LICENSE).
