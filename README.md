# Beam

Beam moves files directly between browsers over WebRTC. No app install, no account, no cloud upload, and no application-level file-size limit. A tiny Node server only introduces the two devices; the bytes never touch it.

![Beam home](docs/screenshots/home.png)

## Why

Services like AlterSend move files peer-to-peer but top out around 6–8 MB/s. Beam is built around that use case with a tuned WebRTC data-channel pipeline: large chunks, buffered-amount backpressure, read-ahead, and direct streaming to disk. On a good Wi-Fi link it is designed for roughly 10–20 MB/s, with the real number set by the devices and the network.

## Quick start

```bash
npm install
npm start
# open http://localhost:3000
```

On one device: pick files, share the 6-character code or invite link. On the other: enter the code (or scan the QR) and accept.

### Real devices need HTTPS

Browsers only allow streaming to disk (OPFS), clipboard access, and some other APIs in a **secure context**. `http://localhost` counts as secure; `http://192.168.x.x` does not. For phone-to-laptop transfers, put Beam behind HTTPS:

```bash
# easiest: a temporary public HTTPS URL
cloudflared tunnel --url http://localhost:3000
```

Paste the printed `https://…trycloudflare.com` URL into the other device. Signaling and the WebRTC handshake use that origin, but file bytes still travel directly between the two browsers.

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

## How it works

```
 Browser A (sender)                     Browser B (receiver)
 ┌──────────────────┐                   ┌──────────────────┐
 │ file picker      │                   │ manifest review  │
 │ 256 KB chunks ───┼── WebRTC SCTP ───▶│ OPFS / memory    │
 │ data channel     │   (DTLS encrypted)│ data channel     │
 └────────┬─────────┘                   └────────┬─────────┘
          │                                      │
          └───────────┐              ┌───────────┘
                      ▼              ▼
                ┌─────────────────────────┐
                │ signaling server (ws)   │
                │ SDP + ICE only, 6-char  │
                │ rooms, max 2 peers      │
                └─────────────────────────┘
```

- **Signaling** (`server.js`): static file server plus a WebSocket endpoint at `/ws`. Rooms live in memory for 30 minutes, hold at most two peers, and use codes drawn from a 32-character alphabet (no ambiguous `0/O/1/I`). Room creation and joining are rate-limited per IP. A heartbeat drops dead sockets; no file data is accepted or relayed.
- **Transport** (`public/app.js`): two SCTP data channels. `ctrl` carries small JSON messages (`manifest`, `accept`, `file-start`, `file-done`, `file-received`, `all-done`, `cancel`). `data` carries binary frames: a 2-byte little-endian file index followed by payload. 256 KB chunks, read-ahead into the next frames, and `bufferedAmount` high/low watermarks keep the pipe full without exhausting the send queue.
- **Receiving**: the receiver creates an Origin Private File System folder (`beam-<room>-<timestamp>`), writes in 2 MB batches, and falls back to in-memory blobs when OPFS is unavailable. Finished files are exposed through a download link, or the Web Share sheet on mobile.
- **Saving**: on desktop, each file gets a download button. On touch devices, `navigator.share` is used when available. Files written to OPFS stay in browser storage until **Delete received files** is pressed or site data is cleared; in-memory fallbacks disappear when the tab closes.

## Performance

The sender uses 256 KB chunks, an 8 MB high-water mark, a 4 MB low-water mark, 2 MB OPFS write batches, and two frames of read-ahead. These live in `TUNE` at the top of `public/app.js` and can be overridden for experiments:

```
http://localhost:3000/?debug=1&chunk=128&hw=4&lw=2&read=2&mem=1
```

- `chunk` — chunk size in KB (16–256)
- `hw` / `lw` — high/low buffered-amount watermarks in MB
- `read` — read-ahead frames
- `mem=1` — force in-memory receiving (skip OPFS) for benchmarking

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
- **Relay** — only appears if you configure a TURN server.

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

The ngrok/Cloudflare tunnel only relays the handshake. It does not carry file bytes, so the tunnel is not the speed limit.

## Screenshots

| Room | Incoming offer |
| --- | --- |
| ![Sender room](docs/screenshots/room.png) | ![Incoming offer](docs/screenshots/incoming.png) |

| Received files | Mobile |
| --- | --- |
| ![Received files](docs/screenshots/received.png) | ![Mobile home](docs/screenshots/mobile.png) |

## Browser support

Chrome, Edge, and other Chromium browsers are the primary target. Firefox and Safari support the core WebRTC flow; OPFS behavior and persistent-storage quotas vary, and Beam falls back to memory when OPFS or a writable file handle is unavailable. Mobile browsers work, but large in-memory fallbacks are limited by available RAM, and backgrounding a tab may throttle or interrupt a transfer.

## Limitations

- **No TURN relay.** Only STUN is configured, so symmetric NAT or strict corporate firewalls can block the direct path. Add a TURN server to `RTC_CONFIG` in `public/app.js` if you need relayed connections.
- **Two peers per room.** It is a one-to-one transfer, not a group share.
- **No folder trees.** Select the files themselves; directory structure is not preserved.
- **No resume.** Closing a tab mid-transfer cancels it. Partial OPFS folders may remain until site data is cleared.
- **No background transfer.** Keep the tab open and awake for the duration.
- **No authentication.** Anyone with the code or invite link can join the room (up to two peers). Treat the code as a secret while a transfer is pending.

## Security notes

- File bytes are encrypted in transit by WebRTC's DTLS and never pass through the signaling server.
- Room codes are **not** an authentication mechanism. The server does not verify peer identity.
- The server sends a strict Content Security Policy, `X-Frame-Options: DENY`, `nosniff`, and a no-referrer policy. There are no inline scripts and no third-party assets.
- STUN lookups contact Google and Cloudflare; everything else is same-origin.

## Testing

The end-to-end test uses `playwright-core` with your installed Chrome, spawns two separate browser processes, and verifies byte counts and file sizes after a real transfer.

```bash
npm run test:e2e                    # 200 MB single file
SIZE_MB=100 npm run test:e2e        # custom size
MULTI=1 SIZE_MB=10 npm run test:e2e # 1 KB + 0 B + 10 MB files
HEADFUL=1 npm run test:e2e          # watch the browsers
CHROME_PATH=/path/to/chrome npm run test:e2e
```

Tuning overrides can be passed through `QUERY`:

```bash
SIZE_MB=100 QUERY="chunk=128&hw=4&read=2&mem=1" npm run test:e2e
```

The run writes screenshots to `shots/`.

## Project layout

```
server.js              static server + WebSocket signaling rooms
public/
  index.html           home and room UI
  styles.css           layout, responsive styling, animation
  app.js               WebRTC, transfer protocol, OPFS, UI logic
  favicon.svg
  vendor/qrcode.js     vendored MIT QR generator
scripts/e2e.mjs        two-browser end-to-end test and screenshots
docs/screenshots/      README images
Dockerfile             production container image
```

## License

MIT. See [LICENSE](LICENSE).
