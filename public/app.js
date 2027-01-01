'use strict';

// ── Tuning ────────────────────────────────────────────────────────────────
// Big enough to keep the SCTP pipe full on a LAN or a 50–100 ms internet path.
const TUNE = {
  chunkMax: 256 * 1024, // payload ceiling; framed messages stay within SCTP's 256 KB limit
  highWater: 8 * 1024 * 1024,
  lowWater: 4 * 1024 * 1024,
  opfsBatch: 2 * 1024 * 1024,
  receiveWindow: 16 * 1024 * 1024, // receiver credit window bounds in-flight + unwritten data
  creditBatch: 1024 * 1024,
  statsWindow: 3000,
  tickMs: 200,
  readAhead: 2,
  fileWindow: 4, // files allowed in flight before waiting for receiver confirmations
};

const RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
  iceCandidatePoolSize: 2,
  bundlePolicy: 'max-bundle',
};

const PROTOCOL = 3;
const FRAME_MAGIC = [0x42, 0x4d, 0x32, 0x01]; // "BM2" + version 1 (inside the encrypted payload)
const FRAME_HEADER = 24;
const E2E_VERSION = 1;
const E2E_ALG = 'ECDH-P256-AES-256-GCM';
const E2E_NONCE = 12;
const E2E_TAG = 16;
const E2E_OVERHEAD = E2E_NONCE + E2E_TAG;
const E2E_AAD_DATA = new TextEncoder().encode('beam/e2e/v1 data');
const E2E_AAD_CTRL = new TextEncoder().encode('beam/e2e/v1 control');
const E2E_INFO_S2R = 'beam/e2e/v1 key sender-to-receiver';
const E2E_INFO_R2S = 'beam/e2e/v1 key receiver-to-sender';
const E2E_INFO_SAFETY = 'beam/e2e/v1 safety code';
const SAFETY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PLAINTEXT_CTRL_TYPES = new Set([
  'ready', 'accept', 'decline', 'credit', 'manifest', 'file-start', 'file-done',
  'file-received', 'all-done', 'transfer-complete', 'cancel', 'error',
]);
const RTC_FALLBACK_MS = 8000;
const ACCEPT_TIMEOUT_MS = 2 * 60 * 1000;
const COMPLETE_TIMEOUT_MS = 60 * 1000;
const SCAN_INTERVAL_MS = 130;

const SIGNAL_OVERRIDE = (document.querySelector('meta[name="beam-signal"]')?.content || '').trim();
const QUERY = new URLSearchParams(location.search);
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const MB = 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

const $ = (id) => document.getElementById(id);

const ui = {
  netPill: $('netPill'),
  netDot: $('netDot'),
  netText: $('netText'),
  viewHome: $('viewHome'),
  viewRoom: $('viewRoom'),
  btnSendFiles: $('btnSendFiles'),
  homeDrop: $('homeDrop'),
  codeInput: $('codeInput'),
  btnScanQr: $('btnScanQr'),
  btnJoin: $('btnJoin'),
  scanModal: $('scanModal'),
  scanVideo: $('scanVideo'),
  scanStatus: $('scanStatus'),
  btnScanClose: $('btnScanClose'),
  btnScanSwitch: $('btnScanSwitch'),
  btnScanManual: $('btnScanManual'),
  fileInput: $('fileInput'),
  roleEyebrow: $('roleEyebrow'),
  roomTitle: $('roomTitle'),
  roomHint: $('roomHint'),
  codeDisplay: $('codeDisplay'),
  btnCopyCode: $('btnCopyCode'),
  btnCopyLink: $('btnCopyLink'),
  statusDot: $('statusDot'),
  statusText: $('statusText'),
  speedText: $('speedText'),
  pathBadge: $('pathBadge'),
  e2eBadge: $('e2eBadge'),
  securityWrap: $('securityWrap'),
  securityCode: $('securityCode'),
  btnLeave: $('btnLeave'),
  senderCard: $('senderCard'),
  filesMeta: $('filesMeta'),
  roomDrop: $('roomDrop'),
  fileList: $('fileList'),
  btnStart: $('btnStart'),
  btnCancel: $('btnCancel'),
  receiverCard: $('receiverCard'),
  recvMeta: $('recvMeta'),
  waitingBox: $('waitingBox'),
  waitingText: $('waitingText'),
  incomingList: $('incomingList'),
  acceptActions: $('acceptActions'),
  btnAccept: $('btnAccept'),
  btnDecline: $('btnDecline'),
  progressCard: $('progressCard'),
  progressTitle: $('progressTitle'),
  progressPercent: $('progressPercent'),
  progressTrack: $('progressTrack'),
  progressBar: $('progressBar'),
  progressBytes: $('progressBytes'),
  progressEta: $('progressEta'),
  transferList: $('transferList'),
  doneCard: $('doneCard'),
  doneTitle: $('doneTitle'),
  doneMeta: $('doneMeta'),
  doneList: $('doneList'),
  storageNote: $('storageNote'),
  saveHint: $('saveHint'),
  btnSaveAll: $('btnSaveAll'),
  btnNew: $('btnNew'),
  btnClearFiles: $('btnClearFiles'),
  log: $('log'),
  qrBox: $('qrBox'),
  inviteCard: $('inviteCard'),
  inviteHint: $('inviteHint'),
  toast: $('toast'),
};

const state = {
  ws: null,
  wsOpen: null,
  role: null, // 'sender' | 'receiver'
  code: '',
  pc: null,
  ctrl: null,
  data: null,
  channels: { ctrl: false, data: false },
  transport: null, // 'webrtc' | 'relay'
  e2e: null, // per-connection end-to-end encryption session
  pendingEckey: null, // peer public key that arrived before our E2E session existed
  relayWs: null,
  relayRequested: false,
  relayRetries: 0,
  relayRetryTimer: null,
  relayStartTimer: null,
  fallbackTimer: null,
  peerReady: false,
  pendingIce: [],
  files: [],
  pickMode: 'new',
  manifest: null,
  send: null,
  recv: null,
  sendFinished: false,
  transfer: freshTransfer(),
  resetting: false,
  debug: QUERY.has('debug'),
  forceRelay: QUERY.get('relay') === '1',
  path: null,
  pathCheckBusy: false,
  lastPathCheck: 0,
};

const scan = {
  stream: null,
  running: false,
  busy: false,
  generation: 0,
  detector: null,
  useDetector: false,
  detectorChecked: false,
  canvas: null,
  ctx: null,
  rafId: 0,
  lastScan: 0,
  facing: 'environment',
  lastCode: '',
  codeAt: 0,
  lastInvalidAt: 0,
};

let dragDepth = 0;
let logLines = [];
let toastTimer = 0;

init();

// ── Boot ──────────────────────────────────────────────────────────────────

function init() {
  bindUi();
  setNet('idle');
  setSpeed('—');
  setDropHighlight(false);
  setInterval(tick, TUNE.tickMs);

  if (!window.RTCPeerConnection) {
    toast('This browser does not support WebRTC. Try Chrome, Edge, Firefox, or Safari.', 'error');
    ui.btnSendFiles.disabled = true;
    ui.btnJoin.disabled = true;
  }

  if (!hasWebCrypto()) {
    // Transfers fail closed without the Web Crypto API: never send plaintext.
    toast('End-to-end encryption needs HTTPS in a modern browser. Open Beam over HTTPS.', 'error');
    ui.btnSendFiles.disabled = true;
    ui.btnJoin.disabled = true;
    ui.btnScanQr.disabled = true;
    ui.homeDrop.disabled = true;
    ui.codeInput.disabled = true;
    log('WebCrypto unavailable — encrypted transfers disabled');
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.transfer.active) acquireWakeLock();
  });

  const hash = location.hash.slice(1);
  if (isValidCode(hash)) {
    ui.codeInput.value = normalizeCode(hash);
    joinRoom(hash);
  }

  if (state.debug) {
    // Applies tuning overrides from the query string (?chunk=128&hw=4&read=2&mem=1).
    const number = (key, min, max) => {
      // Absent parameters must stay null: Number(null) is 0, which would
      // silently pin every tuning value to its minimum during debug runs.
      const raw = QUERY.get(key);
      if (raw === null || raw.trim() === '') return null;
      const value = Number(raw);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : null;
    };
    const chunk = number('chunk', 16, 256);
    if (chunk) TUNE.chunkMax = chunk * 1024;
    const high = number('hw', 1, 32);
    if (high) TUNE.highWater = high * MB;
    const low = number('lw', 1, 32);
    if (low) TUNE.lowWater = Math.min(low * MB, TUNE.highWater - MB);
    const ahead = number('read', 0, 8);
    if (ahead !== null) TUNE.readAhead = ahead;
    const windowMb = number('win', 2, 64);
    if (windowMb) TUNE.receiveWindow = windowMb * MB;
    const fileWin = number('fw', 1, 32);
    if (fileWin) TUNE.fileWindow = fileWin;

    window.__beam = {
      state,
      ui,
      TUNE,
      scan,
      extractRoomCode,
      crc32,
      sinkAsFile,
    };
  }

  window.addEventListener('unhandledrejection', (event) => {
    const message = event.reason?.message || String(event.reason || 'unknown');
    log('unhandled: ' + message);
  });

  log('Beam ready');
}

function bindUi() {
  ui.btnSendFiles.addEventListener('click', () => openPicker('new'));
  ui.homeDrop.addEventListener('click', () => openPicker('new'));
  ui.roomDrop.addEventListener('click', () => openPicker('add'));
  ui.fileInput.addEventListener('change', onFilesChosen);
  ui.fileInput.addEventListener('cancel', () => {
    ui.fileInput.value = '';
    log('file picker closed without files');
    if (isTouchDevice()) {
      toast('No files added. If a big photo selection stays loading on iPhone, add about 20 at a time.', 'error');
    }
  });

  ui.btnJoin.addEventListener('click', () => joinRoom(ui.codeInput.value.trim()));
  ui.btnScanQr.addEventListener('click', openScanner);
  ui.btnScanClose.addEventListener('click', () => closeScanner(true));
  ui.btnScanManual.addEventListener('click', () => {
    closeScanner(false);
    ui.codeInput.focus();
  });
  ui.btnScanSwitch.addEventListener('click', () => {
    scan.facing = scan.facing === 'environment' ? 'user' : 'environment';
    startCamera();
  });
  ui.scanModal.addEventListener('click', (event) => {
    if (event.target === ui.scanModal) closeScanner(true);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !ui.scanModal.classList.contains('hidden')) closeScanner(true);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !ui.scanModal.classList.contains('hidden')) closeScanner(false);
  });
  ui.codeInput.addEventListener('input', () => {
    const normalized = normalizeCode(ui.codeInput.value);
    if (ui.codeInput.value !== normalized) ui.codeInput.value = normalized;
  });
  ui.codeInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') joinRoom(ui.codeInput.value.trim());
  });
  ui.codeInput.addEventListener('paste', (event) => {
    const text = event.clipboardData?.getData('text') || '';
    const match = text.toUpperCase().match(/[A-HJ-NP-Z2-9]{6}/);
    if (match) {
      event.preventDefault();
      ui.codeInput.value = match[0];
    }
  });

  ui.btnCopyCode.addEventListener('click', () => {
    if (state.code) copyText(state.code, 'Room code copied');
  });
  ui.btnCopyLink.addEventListener('click', () => {
    if (state.code) copyText(inviteLink(), 'Invite link copied');
  });

  ui.btnStart.addEventListener('click', startSend);
  ui.btnCancel.addEventListener('click', leaveRoom);
  ui.btnLeave.addEventListener('click', leaveRoom);
  ui.btnAccept.addEventListener('click', acceptIncoming);
  ui.btnDecline.addEventListener('click', declineIncoming);
  if (!window.isSecureContext) {
    toast('Open Beam over HTTPS. Streaming to disk and clipboard access need a secure context.', 'error');
    log('insecure context: use HTTPS for full functionality');
  }
  ui.btnNew.addEventListener('click', () => {
    if (state.role === 'receiver' && state.recv?.sinks?.length) {
      const proceed = confirm(
        'Leave this transfer? Received files stay in this browser’s storage, but they will no longer be listed. Download anything you need first.',
      );
      if (!proceed) return;
    }
    location.assign(location.pathname);
  });
  ui.btnSaveAll.addEventListener('click', saveAllSinks);
  ui.btnClearFiles.addEventListener('click', clearReceivedFiles);

  window.addEventListener('beforeunload', (event) => {
    if (state.transfer.active) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    setDropHighlight(true);
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) setDropHighlight(false);
  });
  window.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    setDropHighlight(false);
    onDropped([...event.dataTransfer.files]);
  });
}

function hasFiles(event) {
  return Boolean(event.dataTransfer && [...event.dataTransfer.types].includes('Files'));
}

// ── Navigation / room ─────────────────────────────────────────────────────

function enterRoom(role) {
  closePeerConnection();
  closeRelayConnection();
  clearRelayTimers();
  clearFallbackTimer();
  state.role = role;
  state.peerReady = false;
  state.transport = null;
  state.relayRequested = false;
  state.relayRetries = 0;
  state.sendFinished = false;
  state.manifest = null;
  state.recv = null;
  state.send = null;
  state.transfer = freshTransfer();
  state.pendingIce = [];
  state.path = null;
  state.lastPathCheck = 0;
  state.pathCheckBusy = false;
  setPath(null);

  ui.viewHome.classList.add('hidden');
  ui.viewRoom.classList.remove('hidden');
  ui.senderCard.classList.toggle('hidden', role !== 'sender');
  ui.receiverCard.classList.toggle('hidden', role !== 'receiver');
  ui.inviteCard.classList.toggle('hidden', role !== 'sender');
  ui.roleEyebrow.textContent = role === 'sender' ? 'Sending' : 'Receiving';
  ui.roomTitle.textContent = role === 'sender' ? 'Waiting for the other device' : 'Connecting to the sender';
  ui.roomHint.textContent = role === 'sender'
    ? 'Share the code or invite link below.'
    : 'Holding the room open while the browsers find each other.';
  ui.progressCard.classList.add('hidden');
  ui.doneCard.classList.add('hidden');
  ui.transferList.replaceChildren();
  ui.doneList.replaceChildren();
  ui.incomingList.replaceChildren();
  ui.acceptActions.classList.add('hidden');
  ui.waitingBox.classList.remove('hidden');
  ui.waitingText.textContent = 'Waiting for the sender to offer files…';
  ui.recvMeta.textContent = '';
  ui.storageNote.classList.add('hidden');
  ui.saveHint.classList.add('hidden');
  ui.saveHint.textContent = '';
  ui.btnSaveAll.classList.add('hidden');
  ui.btnSaveAll.disabled = false;
  ui.btnClearFiles.classList.add('hidden');
  ui.btnClearFiles.disabled = false;
  ui.btnNew.textContent = 'New transfer';
  ui.btnNew.classList.add('btn-primary');
  ui.btnNew.classList.remove('btn-secondary');
  ui.progressBar.style.width = '0%';
  ui.progressPercent.textContent = '0%';
  ui.progressBytes.textContent = '0 B / 0 B';
  ui.progressEta.textContent = '';
  ui.progressTrack.classList.remove('is-done');
  ui.progressTrack.setAttribute('aria-valuenow', '0');
  setSpeed('—');
  ui.btnCopyLink.classList.toggle('hidden', role !== 'sender');
  ui.fileList.replaceChildren();
  ui.filesMeta.textContent = '';
  ui.btnStart.disabled = true;

  if (role === 'receiver') {
    state.files = [];
  } else {
    renderSelectedFiles();
  }
}

async function createRoom() {
  if (state.transfer.active) return;
  if (!requireCrypto()) return;
  enterRoom('sender');
  state.code = '';
  ui.codeDisplay.textContent = '······';
  setStatus('Opening room…', 'wait');
  setRoomHint('Setting up the signaling channel…');
  try {
    await ensureSignaling();
    wsSend({ t: 'create' });
  } catch (error) {
    failRoom(error.message);
  }
}

async function joinRoom(rawCode) {
  const code = normalizeCode(rawCode);
  if (!isValidCode(code)) {
    toast('Enter the 6-character code from the sender.', 'error');
    ui.codeInput.focus();
    return;
  }
  if (state.transfer.active) return;
  if (!requireCrypto()) return;

  state.code = code;
  enterRoom('receiver');
  ui.codeDisplay.textContent = code;
  ui.waitingText.textContent = 'Looking for the sender…';
  setStatus('Joining room…', 'wait');
  setRoomHint('Connecting to the sender through the signaling server…');

  try {
    await ensureSignaling();
    wsSend({ t: 'join', code });
  } catch (error) {
    failRoom(error.message);
  }
}

function failRoom(message) {
  setStatus('Cannot reach the server', 'error');
  setRoomHint(message || 'Check your connection and try again.');
  toast(message || 'Could not open the room.', 'error');
  log('room failed: ' + message);
}

function onRoomCreated(code) {
  state.code = code;
  ui.codeDisplay.textContent = code;
  setStatus('Waiting for the receiver…', 'wait');
  ui.roomTitle.textContent = 'Waiting for the other device';
  setRoomHint('Share the code or invite link. The transfer starts when the other device joins.');
  renderQr();
}

function onJoined(code) {
  state.code = code;
  ui.codeDisplay.textContent = code;
  setStatus('Waiting for the sender…', 'wait');
  setRoomHint('You are in the room. The sender’s browser is connecting directly to you.');
  ui.waitingText.textContent = 'Waiting for the sender to offer files…';
  if (state.forceRelay) armFallbackTimer(250, 'Relay selected');
  else armFallbackTimer(RTC_FALLBACK_MS, 'Direct connection timed out');
}

function setStatus(text, kind = 'idle') {
  ui.statusText.textContent = text;
  const dotClass = kind === 'ok' ? 'is-on' : kind === 'wait' ? 'is-wait' : kind === 'error' ? 'is-error' : '';
  ui.statusDot.className = 'dot' + (dotClass ? ' ' + dotClass : '');
}

function setRoomHint(text) {
  ui.roomHint.textContent = text;
}

function setNet(mode) {
  ui.netDot.className = 'dot';
  if (mode === 'on') {
    ui.netDot.classList.add('is-on');
    ui.netText.textContent = 'Signal online';
  } else if (mode === 'connecting') {
    ui.netDot.classList.add('is-wait');
    ui.netText.textContent = 'Connecting…';
  } else if (mode === 'off') {
    ui.netDot.classList.add('is-error');
    ui.netText.textContent = 'Signal offline';
  } else {
    ui.netText.textContent = 'Ready';
  }
}

function leaveRoom() {
  if (state.transfer.active && !confirm('Cancel the active transfer and leave?')) return;
  state.resetting = true;
  releaseWakeLock();
  closeScanner(false);
  clearFallbackTimer();
  clearRelayTimers();
  try {
    sendCtrl({ t: 'cancel', transferId: currentTransferId() || undefined, reason: 'The other device left the room.' });
  } catch {}
  try {
    state.ws?.close(1000, 'bye');
  } catch {}
  closePeerConnection();
  closeRelayConnection();
  location.assign(location.pathname);
}

// ── Files / picker ────────────────────────────────────────────────────────

function openPicker(mode) {
  if (state.transfer.active) {
    toast('Wait for the current transfer to finish.', 'error');
    return;
  }
  state.pickMode = mode;
  ui.fileInput.value = '';
  ui.fileInput.click();
}

function onFilesChosen() {
  const files = [...ui.fileInput.files];
  ui.fileInput.value = '';
  if (!files.length) return;

  if (state.pickMode === 'new') {
    if (state.role === 'sender') {
      state.files.push(...files);
      renderSelectedFiles();
    } else {
      state.files = files;
      createRoom();
    }
  } else {
    if (state.role !== 'sender') return;
    state.files.push(...files);
    renderSelectedFiles();
  }
}

function onDropped(files) {
  if (!files.length) return;
  if (state.role === 'receiver') {
    toast('You are receiving in this room. Leave if you want to send files.', 'error');
    return;
  }
  if (state.transfer.active) {
    toast('Wait for the current transfer to finish.', 'error');
    return;
  }
  if (state.role === 'sender') {
    state.files.push(...files);
    renderSelectedFiles();
  } else {
    state.files = files;
    createRoom();
  }
}

function renderSelectedFiles() {
  ui.fileList.replaceChildren();
  let total = 0;
  for (const file of state.files) {
    total += file.size;
    ui.fileList.append(buildFileRow(file.name, file.size, 'Ready').li);
  }
  ui.filesMeta.textContent = state.files.length
    ? `${state.files.length} file${state.files.length === 1 ? '' : 's'} · ${fmtBytes(total)}`
    : '';
  updateStartState();
}

function updateStartState() {
  const canStart = state.role === 'sender'
    && state.peerReady
    && Boolean(state.e2e?.ready)
    && state.files.length > 0
    && !state.transfer.active
    && !state.sendFinished;
  ui.btnStart.disabled = !canStart;
}

function setDropHighlight(on) {
  const homeVisible = !ui.viewHome.classList.contains('hidden');
  if (homeVisible) ui.homeDrop.classList.toggle('is-over', on);
  const senderVisible = state.role === 'sender' && !ui.senderCard.classList.contains('hidden');
  if (senderVisible) ui.roomDrop.classList.toggle('is-over', on);
}

// ── QR scanner ────────────────────────────────────────────────────────────

function openScanner() {
  if (state.transfer.active) return;
  scan.lastCode = '';
  scan.codeAt = 0;
  scan.lastInvalidAt = 0;
  scan.busy = false;
  scan.detector = null;
  scan.detectorChecked = false;
  scan.useDetector = false;
  ui.scanVideo.classList.remove('is-live');
  ui.scanStatus.className = 'scanner-status';
  ui.btnScanSwitch.classList.add('hidden');
  ui.scanModal.classList.remove('hidden');
  document.body.classList.add('modal-open');
  startCamera();
}

function stopCameraTracks() {
  if (scan.stream) {
    for (const track of scan.stream.getTracks()) {
      try {
        track.stop();
      } catch {}
    }
    scan.stream = null;
  }
}

function stopScanLoop() {
  scan.running = false;
  scan.busy = false;
  if (scan.rafId) {
    cancelAnimationFrame(scan.rafId);
    scan.rafId = 0;
  }
  stopCameraTracks();
}

function closeScanner(resumeFocus = true) {
  scan.generation += 1;
  stopScanLoop();
  try {
    ui.scanVideo.pause();
  } catch {}
  ui.scanVideo.srcObject = null;
  ui.scanVideo.classList.remove('is-live');
  ui.scanModal.classList.add('hidden');
  document.body.classList.remove('modal-open');
  if (resumeFocus) ui.btnScanQr.focus();
}

function setScanStatus(text, isError = false) {
  ui.scanStatus.textContent = text;
  ui.scanStatus.className = 'scanner-status' + (isError ? ' is-error' : '');
}

function cameraErrorMessage(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'Camera permission was blocked. Allow camera access in your browser settings, or enter the code manually.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No camera was found on this device. Enter the 6-character code instead.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'The camera is busy in another app. Close it and try again, or enter the code manually.';
    default:
      return 'Could not start the camera. Enter the 6-character code instead.';
  }
}

async function initScannerDecoder() {
  scan.detectorChecked = true;
  try {
    const Detector = window.BarcodeDetector;
    if (Detector) {
      const formats = typeof Detector.getSupportedFormats === 'function'
        ? await Detector.getSupportedFormats()
        : ['qr_code'];
      if (Array.isArray(formats) && formats.includes('qr_code')) {
        scan.detector = new Detector({ formats: ['qr_code'] });
        scan.useDetector = true;
        log('QR scanner: native BarcodeDetector');
        return;
      }
    }
  } catch (error) {
    scan.detector = null;
    scan.useDetector = false;
    log('BarcodeDetector unavailable: ' + error.message);
  }
  if (typeof window.jsQR === 'function') log('QR scanner: jsQR fallback');
  else log('QR scanner: no decoder available (jsQR missing)');
}

async function startCamera() {
  const generation = ++scan.generation;
  scan.running = false;
  scan.busy = false;
  if (scan.rafId) {
    cancelAnimationFrame(scan.rafId);
    scan.rafId = 0;
  }
  stopCameraTracks();
  ui.scanVideo.classList.remove('is-live');
  ui.btnScanSwitch.classList.add('hidden');
  setScanStatus('Starting camera…');

  if (!navigator.mediaDevices?.getUserMedia) {
    setScanStatus('Camera access is not available in this browser. Enter the 6-character code instead.', true);
    return;
  }
  if (!window.isSecureContext) {
    setScanStatus('Camera access needs HTTPS. Open the HTTPS link or enter the code manually.', true);
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: scan.facing === 'user' ? 'user' : { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    });
  } catch (error) {
    if (generation !== scan.generation) return;
    log('camera failed: ' + (error.name || 'unknown') + ' ' + (error.message || ''));
    setScanStatus(cameraErrorMessage(error), true);
    return;
  }

  if (generation !== scan.generation || ui.scanModal.classList.contains('hidden')) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {}
    }
    return;
  }

  scan.stream = stream;
  ui.scanVideo.srcObject = stream;
  ui.scanVideo.muted = true;
  try {
    await ui.scanVideo.play();
  } catch {}
  if (generation !== scan.generation) return;

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (generation !== scan.generation) return;
    const cameras = devices.filter((device) => device.kind === 'videoinput');
    ui.btnScanSwitch.classList.toggle('hidden', cameras.length < 2);
  } catch {}

  if (!scan.detectorChecked) initScannerDecoder();

  ui.scanVideo.classList.add('is-live');
  setScanStatus('Point the camera at the QR code on the sender’s screen.');
  scan.running = true;
  scan.lastScan = 0;
  scan.rafId = requestAnimationFrame(scanLoop);
}

function scanLoop(now) {
  if (!scan.running) return;
  scan.rafId = requestAnimationFrame(scanLoop);
  if (scan.busy || now - scan.lastScan < SCAN_INTERVAL_MS) return;
  scan.lastScan = now;
  scan.busy = true;
  scanFrame()
    .catch((error) => log('scan error: ' + error.message))
    .finally(() => {
      scan.busy = false;
    });
}

async function scanFrame() {
  const video = ui.scanVideo;
  if (!scan.running || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
  let value = '';

  if (scan.detector) {
    try {
      const codes = await scan.detector.detect(video);
      if (codes.length) value = String(codes[0].rawValue || '');
    } catch (error) {
      log('BarcodeDetector failed, falling back to jsQR: ' + error.message);
      scan.detector = null;
      scan.useDetector = false;
      return;
    }
  } else if (typeof window.jsQR === 'function') {
    value = scanFrameWithJsQr(video) || '';
  }

  if (!value || !scan.running) return;
  handleScanValue(value);
}

function scanFrameWithJsQr(video) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(1, 720 / Math.max(vw, vh));
  const width = Math.max(1, Math.round(vw * scale));
  const height = Math.max(1, Math.round(vh * scale));
  if (!scan.canvas) scan.canvas = document.createElement('canvas');
  if (scan.canvas.width !== width || scan.canvas.height !== height) {
    scan.canvas.width = width;
    scan.canvas.height = height;
    scan.ctx = scan.canvas.getContext('2d', { willReadFrequently: true });
  }
  if (!scan.ctx) return null;
  scan.ctx.drawImage(video, 0, 0, width, height);
  const image = scan.ctx.getImageData(0, 0, width, height);
  const result = window.jsQR(image.data, width, height, { inversionAttempts: 'attemptBoth' });
  return result?.data || null;
}

function handleScanValue(value) {
  const code = extractRoomCode(value);
  if (!code) {
    const now = Date.now();
    if (now - scan.lastInvalidAt > 2200) {
      scan.lastInvalidAt = now;
      setScanStatus('That QR code is not a Beam invite. Keep the sender’s QR in view.', true);
    }
    return;
  }

  const now = Date.now();
  if (code === scan.lastCode && now - scan.codeAt < 1200) return;
  scan.lastCode = code;
  scan.codeAt = now;
  scan.running = false;
  try {
    navigator.vibrate?.(45);
  } catch {}
  closeScanner(false);
  ui.codeInput.value = code;
  toast(`QR scanned — joining room ${code}`, 'ok');
  joinRoom(code);
}

// ── End-to-end encryption ─────────────────────────────────────────────────
//
// Both browsers generate an ephemeral ECDH P-256 key pair for each transport
// session and exchange the public keys through the room. The shared secret is
// run through HKDF-SHA-256 (salted with a hash of both public keys) to derive
// two directional AES-256-GCM keys plus a short security code that users can
// compare out-of-band. Every control message and every file frame is encrypted
// and authenticated with a unique nonce before it reaches either transport, so
// the direct path is double-encrypted (on top of WebRTC DTLS) and the relay
// only ever forwards ciphertext.

function hasWebCrypto() {
  return Boolean(globalThis.crypto?.subtle);
}

function requireCrypto() {
  if (hasWebCrypto()) return true;
  toast('End-to-end encryption needs HTTPS in a modern browser. Open Beam over HTTPS.', 'error');
  return false;
}

function bytesToB64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

function b64ToBytes(text) {
  if (typeof text !== 'string') throw new Error('Expected base64 text.');
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function sha256Bytes(data) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

async function hmacSha256(keyBytes, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

// One-block HKDF-SHA-256 (Extract + Expand) for a single 256-bit output.
async function hkdfSha256(ikm, salt, info) {
  const prk = await hmacSha256(salt, ikm);
  const infoBytes = new TextEncoder().encode(info);
  const input = new Uint8Array(infoBytes.length + 1);
  input.set(infoBytes);
  input[infoBytes.length] = 1;
  return hmacSha256(prk, input);
}

function resetE2E() {
  const session = state.e2e;
  state.e2e = null;
  state.pendingEckey = null;
  if (session) {
    session.inbox.length = 0;
    session.ready = false;
    session.failed = true;
  }
  ui.e2eBadge?.classList.add('hidden');
  ui.securityWrap?.classList.add('hidden');
  if (ui.securityCode) ui.securityCode.textContent = '······';
}

function failEncryptionSetup(session, error) {
  if (state.e2e !== session) return;
  session.failed = true;
  session.deriving = false;
  log('encryption setup failed: ' + (error?.message || error));
  setStatus('Encryption setup failed', 'error');
  setRoomHint('Could not set up end-to-end encryption with the other device. Reload both pages and try again.');
  toast('Could not set up end-to-end encryption.', 'error');
  updateStartState();
}

function startE2E() {
  if (!hasWebCrypto()) return;
  // The other side's public key can arrive on the control channel before our
  // data channel finishes opening (so before this function has run). Keep it
  // across the reset and feed it into the new session.
  const earlyKey = state.pendingEckey;
  state.pendingEckey = null;
  resetE2E();
  const session = {
    version: E2E_VERSION,
    ready: false,
    failed: false,
    keyPair: null,
    publicRaw: null,
    remoteRaw: null,
    deriving: false,
    sendKey: null,
    recvKey: null,
    safetyCode: '',
    sendPrefix: null,
    sendCounter: 0n,
    sendChain: Promise.resolve(),
    inbox: [],
    processing: false,
  };
  state.e2e = session;
  if (earlyKey) onRemoteE2EKey(earlyKey);
  log('end-to-end encryption: generating key pair');

  (async () => {
    try {
      // The public key is always exportable; the private key stays non-extractable.
      const pair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveBits'],
      );
      const publicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
      if (state.e2e !== session) return;
      session.keyPair = pair;
      session.publicRaw = publicRaw;
      sendPlainCtrl({ t: 'eckey', v: PROTOCOL, alg: E2E_ALG, key: bytesToB64(publicRaw) });
      if (session.remoteRaw) maybeDeriveE2E(session);
    } catch (error) {
      failEncryptionSetup(session, error);
    }
  })();
}

function onRemoteE2EKey(message) {
  const session = state.e2e;
  if (!session) {
    if (!state.pendingEckey) {
      state.pendingEckey = message;
      log('buffered early key exchange');
    }
    return;
  }
  if (session.failed) return;
  if (session.remoteRaw) {
    log('duplicate key exchange ignored');
    return;
  }
  if (Number(message.v) !== PROTOCOL || message.alg !== E2E_ALG) {
    const text = 'The other device has an incompatible app version. Reload both pages and try again.';
    setStatus('Version mismatch', 'error');
    setRoomHint(text);
    toast(text, 'error');
    sendPlainCtrl({ t: 'error', message: text });
    return;
  }
  let raw = null;
  try {
    raw = b64ToBytes(message.key);
  } catch {}
  if (!raw || raw.byteLength !== 65 || raw[0] !== 0x04) {
    log('ignored invalid peer public key');
    return;
  }
  session.remoteRaw = raw;
  maybeDeriveE2E(session);
}

function maybeDeriveE2E(session) {
  if (state.e2e !== session || session.ready || session.deriving || session.failed) return;
  if (!session.publicRaw || !session.remoteRaw || !session.keyPair) return;
  deriveE2E(session);
}

async function deriveE2E(session) {
  session.deriving = true;
  try {
    const remoteKey = await crypto.subtle.importKey(
      'raw',
      session.remoteRaw,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      [],
    );
    const shared = await crypto.subtle.deriveBits(
      { name: 'ECDH', public: remoteKey },
      session.keyPair.privateKey,
      256,
    );
    const ikm = new Uint8Array(shared);
    const senderRaw = state.role === 'sender' ? session.publicRaw : session.remoteRaw;
    const receiverRaw = state.role === 'sender' ? session.remoteRaw : session.publicRaw;
    const transcript = new Uint8Array(senderRaw.byteLength + receiverRaw.byteLength);
    transcript.set(senderRaw, 0);
    transcript.set(receiverRaw, senderRaw.byteLength);
    const salt = await sha256Bytes(transcript);
    const [rawS2R, rawR2S, safetyBytes] = await Promise.all([
      hkdfSha256(ikm, salt, E2E_INFO_S2R),
      hkdfSha256(ikm, salt, E2E_INFO_R2S),
      hkdfSha256(ikm, salt, E2E_INFO_SAFETY),
    ]);
    const [keyS2R, keyR2S] = await Promise.all([
      crypto.subtle.importKey('raw', rawS2R, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
      crypto.subtle.importKey('raw', rawR2S, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
    ]);
    if (state.e2e !== session) return;

    const sender = state.role === 'sender';
    session.sendKey = sender ? keyS2R : keyR2S;
    session.recvKey = sender ? keyR2S : keyS2R;
    session.sendPrefix = crypto.getRandomValues(new Uint8Array(4));
    session.sendCounter = 0n;
    let code = '';
    for (let index = 0; index < 6; index += 1) {
      code += SAFETY_ALPHABET[safetyBytes[index] & 31];
    }
    session.safetyCode = code;
    session.deriving = false;
    session.ready = true;
    onE2EReady(session);
  } catch (error) {
    failEncryptionSetup(session, error);
  }
}

function onE2EReady(session) {
  if (state.e2e !== session) return;
  ui.e2eBadge?.classList.remove('hidden');
  if (ui.securityCode) ui.securityCode.textContent = session.safetyCode;
  ui.securityWrap?.classList.remove('hidden');
  log('end-to-end encryption ready');
  updateStartState();
  drainE2EInbox(session);
  if (state.role === 'receiver') sendCtrl({ t: 'ready' });
}

function nextSendNonce(session) {
  const nonce = new Uint8Array(E2E_NONCE);
  nonce.set(session.sendPrefix, 0);
  new DataView(nonce.buffer).setBigUint64(4, session.sendCounter, true);
  session.sendCounter += 1n;
  return nonce;
}

async function encryptBytes(session, key, aad, bytes) {
  const nonce = nextSendNonce(session);
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
    key,
    bytes,
  ));
  const wire = new Uint8Array(nonce.byteLength + cipher.byteLength);
  wire.set(nonce, 0);
  wire.set(cipher, nonce.byteLength);
  return wire;
}

function onWireCtrl(raw) {
  if (typeof raw !== 'string') return;
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message.t !== 'string') return;

  if (message.t === 'eckey') {
    onRemoteE2EKey(message);
    return;
  }
  if (message.t === 'enc') {
    enqueueEncrypted('ctrl', message);
    return;
  }
  if (PLAINTEXT_CTRL_TYPES.has(message.t)) {
    // Only an older cached client sends plaintext protocol messages.
    log(`ignored unencrypted control message: ${message.t}`);
    // Never answer a plaintext error with another error (that could ping-pong).
    if (message.t !== 'error') {
      sendPlainCtrl({
        t: 'error',
        message: 'The other device is using an older Beam version. Reload both pages and try again.',
      });
    }
  }
}

function onWireBinary(buffer) {
  enqueueEncrypted('data', buffer);
}

function enqueueEncrypted(kind, payload) {
  const session = state.e2e;
  if (!session || session.failed) {
    log('encrypted frame ignored: no encryption session');
    return;
  }
  session.inbox.push({ kind, payload });
  drainE2EInbox(session);
}

async function drainE2EInbox(session) {
  if (!session.ready || session.processing || state.e2e !== session) return;
  session.processing = true;
  try {
    while (state.e2e === session && session.ready && session.inbox.length) {
      const item = session.inbox.shift();
      try {
        if (item.kind === 'ctrl') await decryptControlEnvelope(session, item.payload);
        else await decryptDataFrame(session, item.payload);
      } catch (error) {
        log('encrypted frame handling failed: ' + (error?.message || error));
      }
    }
  } finally {
    session.processing = false;
    if (state.e2e === session && session.ready && session.inbox.length) drainE2EInbox(session);
  }
}

async function decryptControlEnvelope(session, message) {
  if (state.e2e !== session || !session.ready) return;
  if (typeof message.n !== 'string' || typeof message.d !== 'string') {
    log('ignored malformed encrypted control message');
    return;
  }
  let nonce;
  let cipher;
  try {
    nonce = b64ToBytes(message.n);
    cipher = b64ToBytes(message.d);
  } catch {
    log('ignored malformed encrypted control message');
    return;
  }
  if (nonce.byteLength !== E2E_NONCE || cipher.byteLength < E2E_TAG) {
    log('ignored malformed encrypted control message');
    return;
  }
  let plain;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: E2E_AAD_CTRL, tagLength: 128 },
      session.recvKey,
      cipher,
    );
  } catch (error) {
    log('encrypted control message failed authentication');
    onEncryptedControlFailed();
    return;
  }
  if (state.e2e !== session) return;
  let inner;
  try {
    inner = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    log('ignored undecodable control message');
    return;
  }
  if (!inner || typeof inner.t !== 'string') return;
  onCtrlMessage(inner);
}

function onEncryptedControlFailed() {
  if (!state.transfer.active) return;
  const text = 'An encrypted control message failed authentication. The connection may have been tampered with.';
  if (state.role === 'sender') {
    const session = state.send;
    if (session) sendCtrl({ t: 'cancel', transferId: session.transferId, reason: text });
    abortSend(text);
  } else if (state.recv) {
    failReceiveProtocol(state.recv, text);
  }
}

async function decryptDataFrame(session, buffer) {
  if (state.e2e !== session || !session.ready) return;
  const recv = state.recv;
  if (!recv || !state.transfer.active || recv.finished) return;
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < E2E_OVERHEAD + FRAME_HEADER) {
    failReceiveProtocol(recv, 'Received a malformed encrypted data frame.');
    return;
  }
  const nonce = new Uint8Array(buffer, 0, E2E_NONCE);
  const cipher = new Uint8Array(buffer, E2E_NONCE);
  let plain;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: E2E_AAD_DATA, tagLength: 128 },
      session.recvKey,
      cipher,
    );
  } catch (error) {
    log('encrypted data frame failed authentication');
    failReceiveProtocol(recv, 'An encrypted data frame failed authentication. The transfer was tampered with or corrupted.');
    return;
  }
  if (state.e2e !== session) return;
  if (state.recv !== recv || recv.finished || !state.transfer.active) return;
  onBinaryChunk(plain);
}

// ── Signaling ─────────────────────────────────────────────────────────────

function wsUrl() {
  if (SIGNAL_OVERRIDE) return SIGNAL_OVERRIDE;
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/ws`;
}

function ensureSignaling() {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) return Promise.resolve();
  if (state.ws && state.ws.readyState === WebSocket.CONNECTING && state.wsOpen) return state.wsOpen;

  setNet('connecting');
  const ws = new WebSocket(wsUrl());
  state.ws = ws;

  let resolveOpen;
  let rejectOpen;
  const openPromise = new Promise((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });
  openPromise.catch(() => {});
  state.wsOpen = openPromise;

  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    rejectOpen(new Error('The signaling server did not respond.'));
    try {
      ws.close();
    } catch {}
  }, 12000);

  ws.addEventListener('open', () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    setNet('on');
    resolveOpen();
    log('signaling connected');
  });

  ws.addEventListener('error', () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    setNet('off');
    rejectOpen(new Error('Could not reach the signaling server.'));
  });

  ws.addEventListener('message', (event) => {
    if (state.resetting) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    onSocketMessage(message);
  });

  ws.addEventListener('close', () => {
    clearTimeout(timer);
    if (!settled) {
      settled = true;
      rejectOpen(new Error('Signaling connection closed.'));
    }
    state.ws = null;
    state.wsOpen = null;
    setNet('off');
    if (state.resetting) return;
    if (state.peerReady) return;
    if (state.role) {
      setStatus('Signaling disconnected', 'error');
      setRoomHint('The signaling connection dropped. Leave the room and start again.');
    }
  });

  return openPromise;
}

function wsSend(message) {
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(message));
  }
}

function onSocketMessage(message) {
  switch (message.t) {
    case 'room':
      onRoomCreated(message.code);
      break;
    case 'joined':
      onJoined(message.code);
      break;
    case 'peer':
      onPeerJoined();
      break;
    case 'signal':
      onRemoteSignal(message.data);
      break;
    case 'relay':
      if (message.action === 'start') startRelayFallback();
      break;
    case 'peer-left':
      onPeerLeft();
      break;
    case 'error':
      toast(message.error || 'Signaling error.', 'error');
      setStatus(message.error || 'Signaling error', 'error');
      setRoomHint(message.error || 'Try leaving the room and starting again.');
      break;
    default:
      break;
  }
}

// ── Peer connection ───────────────────────────────────────────────────────

function onPeerJoined() {
  if (state.role !== 'sender' || state.transfer.active) return;
  log('receiver joined the room');
  if (state.forceRelay) {
    requestRelay('Relay selected');
    return;
  }
  setStatus('Receiver joined — connecting…', 'wait');
  ui.roomTitle.textContent = 'Connecting directly';
  setRoomHint('Negotiating a peer-to-peer channel. This usually takes a second.');
  armFallbackTimer(RTC_FALLBACK_MS, 'Direct connection timed out');
  startSenderPeer();
}

async function startSenderPeer() {
  if (state.relayRequested || state.resetting) return;
  try {
    const pc = createPeer(true);
    const offer = await pc.createOffer();
    if (state.pc !== pc || state.relayRequested) return;
    await pc.setLocalDescription(offer);
    if (state.pc !== pc || state.relayRequested) return;
    wsSend({ t: 'signal', data: { sdp: pc.localDescription } });
    log('offer sent');
  } catch (error) {
    log('offer failed: ' + error.message);
    if (state.role && state.code && state.ws?.readyState === WebSocket.OPEN) {
      requestRelay('Direct negotiation failed');
    } else {
      setStatus('Could not start the connection', 'error');
      toast('Could not start the peer connection.', 'error');
    }
  }
}

async function onRemoteSignal(data) {
  if (!data || typeof data !== 'object' || state.relayRequested || state.transport === 'relay' || state.resetting) return;
  try {
    if (data.sdp) {
      if (data.sdp.type === 'offer' && state.role === 'receiver') {
        log('offer received');
        const pc = createPeer(false);
        await pc.setRemoteDescription(data.sdp);
        if (state.pc !== pc || state.relayRequested) return;
        await flushIce();
        const answer = await pc.createAnswer();
        if (state.pc !== pc || state.relayRequested) return;
        await pc.setLocalDescription(answer);
        wsSend({ t: 'signal', data: { sdp: pc.localDescription } });
        setStatus('Negotiating direct connection…', 'wait');
        log('answer sent');
      } else if (data.sdp.type === 'answer' && state.role === 'sender') {
        const pc = state.pc;
        if (!pc || pc.signalingState === 'stable') return;
        await pc.setRemoteDescription(data.sdp);
        if (state.pc !== pc) return;
        await flushIce();
        log('answer received');
      }
    } else if (data.candidate) {
      if (state.pc && state.pc.remoteDescription) {
        try {
          await state.pc.addIceCandidate(data.candidate);
        } catch (error) {
          log('ICE add failed: ' + error.message);
        }
      } else {
        state.pendingIce.push(data.candidate);
      }
    }
  } catch (error) {
    log('signal error: ' + error.message);
    if (state.role && state.code && !state.relayRequested && state.ws?.readyState === WebSocket.OPEN) {
      requestRelay('Direct negotiation failed');
    } else {
      toast('Connection negotiation failed. Try again.', 'error');
    }
  }
}

async function flushIce() {
  const pc = state.pc;
  if (!pc) return;
  const candidates = state.pendingIce.splice(0);
  for (const candidate of candidates) {
    if (state.pc !== pc) return;
    try {
      await pc.addIceCandidate(candidate);
    } catch (error) {
      log('ICE flush failed: ' + error.message);
    }
  }
}

function createPeer(asSender) {
  resetPeerState();
  const pc = new RTCPeerConnection(RTC_CONFIG);
  state.pc = pc;

  pc.onicecandidate = (event) => {
    if (event.candidate && state.pc === pc && !state.relayRequested) {
      wsSend({ t: 'signal', data: { candidate: event.candidate } });
    }
  };

  const handleFailure = (reason) => {
    if (state.pc !== pc || state.relayRequested || state.resetting) return;
    log(reason);
    if (state.role && state.code && state.ws?.readyState === WebSocket.OPEN) {
      if (state.transfer.active && state.peerReady) handleTransportLost('Connection lost — switching to relay');
      else requestRelay(reason);
    } else {
      setStatus('Direct connection failed', 'error');
      setRoomHint('The direct path failed and the signaling server is unavailable.');
    }
  };

  pc.onconnectionstatechange = () => {
    if (state.pc !== pc) return;
    log('connection state: ' + pc.connectionState);
    if (pc.connectionState === 'connected') {
      setStatus('Securing direct channels…', 'wait');
      checkConnectionPath(true);
    } else if (pc.connectionState === 'failed') {
      handleFailure('Direct connection failed');
    } else if (pc.connectionState === 'disconnected') {
      setStatus('Connection interrupted…', 'wait');
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (state.pc !== pc) return;
    if (pc.iceConnectionState === 'failed') handleFailure('Direct ICE connection failed');
  };

  pc.ondatachannel = (event) => {
    if (state.pc !== pc) return;
    const channel = event.channel;
    if (channel.label === 'ctrl') attachCtrl(channel);
    else if (channel.label === 'data') attachData(channel);
    else channel.close();
  };

  if (asSender) {
    attachCtrl(pc.createDataChannel('ctrl', { ordered: true }));
    attachData(pc.createDataChannel('data', { ordered: true }));
  }

  return pc;
}

function attachCtrl(channel) {
  state.ctrl = channel;
  channel.binaryType = 'arraybuffer';
  channel.onopen = () => {
    if (state.ctrl !== channel) return;
    state.channels.ctrl = true;
    maybePeerReady();
  };
  channel.onmessage = (event) => {
    if (state.ctrl === channel) onWireCtrl(event.data);
  };
  channel.onclose = () => {
    if (state.ctrl !== channel) return;
    state.channels.ctrl = false;
    onPeerChannelClosed('control', channel);
  };
  channel.onerror = () => log('control channel error');
}

function attachData(channel) {
  state.data = channel;
  channel.binaryType = 'arraybuffer';
  channel.onopen = () => {
    if (state.data !== channel) return;
    state.channels.data = true;
    maybePeerReady();
  };
  channel.onmessage = (event) => {
    if (state.data === channel) onWireBinary(event.data);
  };
  channel.onclose = () => {
    if (state.data !== channel) return;
    state.channels.data = false;
    onPeerChannelClosed('data', channel);
  };
  channel.onerror = () => log('data channel error');
}

function onPeerChannelClosed(kind, channel) {
  if (kind === 'control' && state.ctrl === channel) state.ctrl = null;
  if (kind === 'data' && state.data === channel) state.data = null;
  if (state.resetting || state.relayRequested || state.transport === 'relay') return;
  log(`${kind} channel closed`);
  if (state.role && state.code) handleTransportLost('Direct connection closed');
}

function maybePeerReady() {
  if (state.peerReady || state.relayRequested || state.transport === 'relay') return;
  if (!state.channels.ctrl || !state.channels.data) return;
  clearFallbackTimer();
  state.peerReady = true;
  state.transport = 'webrtc';
  log('direct channels open');
  setStatus('Connected — direct peer-to-peer', 'ok');
  ui.roomTitle.textContent = state.role === 'sender' ? 'Receiver connected' : 'Connected to sender';
  setRoomHint(state.role === 'sender'
    ? 'Add files if you need to, then start the transfer.'
    : 'Connected. Waiting for the sender to offer files…');
  updateStartState();
  startE2E();
  checkConnectionPath(true);
}

function closePeerConnection() {
  const pc = state.pc;
  state.pc = null;
  state.ctrl = null;
  state.data = null;
  state.channels = { ctrl: false, data: false };
  resetE2E();
  if (pc) {
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    pc.ondatachannel = null;
    try {
      pc.close();
    } catch {}
  }
}

function resetPeerState() {
  closePeerConnection();
  closeRelayConnection();
  clearRelayTimers();
  state.transport = null;
  state.relayRequested = false;
  state.relayRetries = 0;
  state.peerReady = false;
  state.pendingIce = [];
  state.path = null;
  state.lastPathCheck = 0;
  setPath(null);
}

function onPeerLeft() {
  if (state.resetting) return;
  log('peer left');
  clearFallbackTimer();
  clearRelayTimers();
  if (state.transfer.active) {
    if (state.role === 'sender') abortSend('The receiver disconnected.');
    else abortReceive('The sender disconnected.');
  }
  const alreadyFinished = (state.role === 'sender' && state.sendFinished)
    || (state.role === 'receiver' && state.recv?.finished);
  resetPeerState();
  if (alreadyFinished) return;
  if (state.role === 'sender') {
    setStatus('Receiver disconnected — waiting…', 'wait');
    ui.roomTitle.textContent = 'Waiting for the other device';
    setRoomHint('The room is open again. Ask the other device to join with the same code.');
    updateStartState();
  } else {
    setStatus('Sender disconnected', 'error');
    setRoomHint('The sender closed the room. Start a new transfer.');
  }
}

// ── Transport fallback / relay ────────────────────────────────────────────

function armFallbackTimer(delay, reason) {
  clearFallbackTimer();
  if (state.resetting || state.peerReady || state.relayRequested) return;
  state.fallbackTimer = setTimeout(() => {
    state.fallbackTimer = null;
    if (state.resetting || state.peerReady || state.relayRequested) return;
    requestRelay(reason);
  }, delay);
}

function clearFallbackTimer() {
  if (state.fallbackTimer) {
    clearTimeout(state.fallbackTimer);
    state.fallbackTimer = null;
  }
}

function clearRelayTimers() {
  if (state.relayRetryTimer) {
    clearTimeout(state.relayRetryTimer);
    state.relayRetryTimer = null;
  }
  if (state.relayStartTimer) {
    clearTimeout(state.relayStartTimer);
    state.relayStartTimer = null;
  }
}

function relayUrl() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/relay?code=${encodeURIComponent(state.code)}&role=${encodeURIComponent(state.role)}`;
}

function requestRelay(reason) {
  if (state.resetting || !state.role || !state.code || state.relayRequested || state.transport === 'relay') return;
  if (state.ws?.readyState !== WebSocket.OPEN) {
    setStatus('Connection lost', 'error');
    setRoomHint('The signaling server is unavailable. Go back and try again.');
    return;
  }
  state.relayRequested = true;
  clearFallbackTimer();
  clearRelayTimers();
  log('relay requested: ' + reason);
  closePeerConnection();
  state.transport = null;
  state.peerReady = false;
  state.pendingIce = [];
  state.path = null;
  setPath(null);
  updateStartState();
  setStatus('Direct link blocked — starting relay…', 'wait');
  ui.roomTitle.textContent = 'Connecting through relay';
  setRoomHint('A direct peer-to-peer path is not available, so Beam is falling back to its end-to-end encrypted relay.');
  wsSend({ t: 'relay', action: 'request' });
  state.relayStartTimer = setTimeout(() => {
    state.relayStartTimer = null;
    if (state.relayRequested && !state.transport && !state.relayWs && !state.resetting) {
      startRelayFallback();
    }
  }, 1800);
}

function startRelayFallback() {
  if (state.resetting || !state.role || !state.code || state.transport === 'relay') return;
  if (state.relayWs && (state.relayWs.readyState === WebSocket.OPEN || state.relayWs.readyState === WebSocket.CONNECTING)) return;

  clearFallbackTimer();
  clearRelayTimers();
  state.relayRequested = true;
  closePeerConnection();
  state.transport = null;
  state.peerReady = false;
  state.pendingIce = [];
  state.path = null;
  setPath(null);
  updateStartState();
  setStatus('Connecting through relay…', 'wait');
  ui.roomTitle.textContent = 'Connecting through relay';
  setRoomHint('Opening the end-to-end encrypted relay because a direct connection was not possible.');

  let ws;
  try {
    ws = new WebSocket(relayUrl());
  } catch (error) {
    log('relay open failed: ' + error.message);
    setStatus('Relay unavailable', 'error');
    return;
  }
  ws.binaryType = 'arraybuffer';
  state.relayWs = ws;
  log('relay socket connecting');

  ws.onopen = () => {
    if (state.relayWs !== ws || state.resetting) return;
    log('relay socket open — waiting for peer');
    setStatus('Waiting for the other device on relay…', 'wait');
  };

  ws.onmessage = (event) => {
    if (state.relayWs !== ws || state.resetting) return;
    const data = event.data;
    if (typeof data === 'string') {
      let message = null;
      try {
        message = JSON.parse(data);
      } catch {}
      if (message?.t === '_relay-ready') {
        activateRelay();
        return;
      }
      if (message?.t === '_relay-peer-left') {
        onRelayPeerLeft();
        return;
      }
      onWireCtrl(data);
    } else if (data instanceof ArrayBuffer) {
      onWireBinary(data);
    } else if (data instanceof Blob) {
      data.arrayBuffer().then((buffer) => {
        if (state.relayWs === ws && !state.resetting) onWireBinary(buffer);
      }).catch(() => {});
    }
  };

  ws.onclose = (event) => {
    if (state.relayWs !== ws) return;
    state.relayWs = null;
    const wasActive = state.transport === 'relay';
    if (wasActive) {
      state.transport = null;
      state.peerReady = false;
      state.channels = { ctrl: false, data: false };
      resetE2E();
      updateStartState();
    }
    if (state.resetting) return;
    log(`relay socket closed (${event.code})`);
    const rejected = event.code === 4004 || event.code === 4009;
    if (wasActive) {
      handleTransportLost('Relay connection lost');
    } else if (state.relayRequested && !rejected && state.role && state.code) {
      scheduleRelayRetry(1200);
    } else {
      state.relayRequested = false;
      setStatus('Relay unavailable', 'error');
      ui.roomTitle.textContent = 'Could not connect';
      setRoomHint('The relay could not be opened. Leave the room and try again.');
      toast('Could not open the relay connection.', 'error');
    }
  };

  ws.onerror = () => log('relay socket error');
}

function activateRelay() {
  if (state.resetting || state.transport === 'relay') return;
  clearFallbackTimer();
  clearRelayTimers();
  state.relayRequested = true;
  state.relayRetries = 0;
  state.transport = 'relay';
  state.peerReady = true;
  log('relay channels open');
  setStatus('Connected — encrypted relay', 'ok');
  ui.roomTitle.textContent = state.role === 'sender' ? 'Receiver connected' : 'Connected to sender';
  ui.roomHint.textContent = state.role === 'sender'
    ? 'Direct connection was blocked, so files relay through Beam’s server — still end-to-end encrypted. Add files and start when ready.'
    : 'Direct connection was blocked, so files relay through Beam’s server — still end-to-end encrypted. Waiting for the sender’s offer…';
  setPath({ kind: 'relay', rtt: null, localType: 'relay', remoteType: 'relay' });
  updateStartState();
  startE2E();
}

function onRelayPeerLeft() {
  if (state.resetting) return;
  log('relay peer disconnected');
  if (state.transfer.active) {
    if (state.role === 'sender') abortSend('The other device disconnected from the relay.');
    else abortReceive('The other device disconnected from the relay.');
  }
  closeRelayConnection();
  state.transport = null;
  state.peerReady = false;
  state.channels = { ctrl: false, data: false };
  updateStartState();
  if (state.relayRequested && state.role && state.code && state.ws?.readyState === WebSocket.OPEN) {
    setStatus('Relay peer disconnected — waiting…', 'wait');
    scheduleRelayRetry(1400);
  }
}

function scheduleRelayRetry(delay) {
  if (state.resetting || state.transport === 'relay' || state.relayRetryTimer) return;
  if (state.relayRetries >= 3) {
    setStatus('Relay connection lost', 'error');
    setRoomHint('Could not reconnect to the relay. Leave the room and try again.');
    toast('Could not reconnect to the relay.', 'error');
    return;
  }
  state.relayRetries += 1;
  state.relayRetryTimer = setTimeout(() => {
    state.relayRetryTimer = null;
    if (!state.resetting && state.relayRequested && state.transport !== 'relay' && !state.relayWs) {
      startRelayFallback();
    }
  }, delay);
}

function closeRelayConnection() {
  const ws = state.relayWs;
  state.relayWs = null;
  resetE2E();
  if (ws) {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try {
      ws.close(1000, 'bye');
    } catch {}
  }
}

function handleTransportLost(reason) {
  if (state.resetting) return;
  if (state.transfer.active) {
    if (state.role === 'sender') abortSend(reason);
    else abortReceive(reason);
  }
  if (state.relayRequested && state.role && state.code) {
    if (!state.transport && !state.relayWs) scheduleRelayRetry(1000);
    return;
  }
  if (state.role && state.code && state.ws?.readyState === WebSocket.OPEN) {
    log('transport lost: ' + reason);
    requestRelay(reason);
  } else {
    setStatus(reason, 'error');
    ui.roomHint.textContent = 'Connection lost. Go back and try again.';
  }
}

function sendRawText(text) {
  if (state.transport === 'relay') {
    if (state.relayWs?.readyState === WebSocket.OPEN) {
      try {
        state.relayWs.send(text);
      } catch (error) {
        log('relay control send failed: ' + error.message);
      }
    }
    return;
  }
  if (state.ctrl?.readyState === 'open') {
    try {
      state.ctrl.send(text);
    } catch (error) {
      log('control send failed: ' + error.message);
    }
  }
}

// Only the public key for the handshake and incompatibility notices go out in
// the clear. Everything else between the peers is sealed in an "enc" envelope.
function sendPlainCtrl(message) {
  sendRawText(JSON.stringify(message));
}

function sendCtrl(message) {
  const session = state.e2e;
  if (!session?.ready) {
    log(`control message dropped before encryption was ready: ${message?.t}`);
    return Promise.resolve();
  }
  session.sendChain = session.sendChain
    .then(async () => {
      if (state.e2e !== session || !session.ready) return;
      const plain = new TextEncoder().encode(JSON.stringify(message));
      const wire = await encryptBytes(session, session.sendKey, E2E_AAD_CTRL, plain);
      if (state.e2e !== session || !session.ready) return;
      sendRawText(JSON.stringify({
        t: 'enc',
        n: bytesToB64(wire.subarray(0, E2E_NONCE)),
        d: bytesToB64(wire.subarray(E2E_NONCE)),
      }));
    })
    .catch((error) => log('control encryption failed: ' + (error?.message || error)));
  return session.sendChain;
}

function sendDataFrame(frame) {
  if (state.transport === 'relay') {
    if (!state.relayWs || state.relayWs.readyState !== WebSocket.OPEN) {
      throw new Error('The relay connection is not open.');
    }
    state.relayWs.send(frame);
    return;
  }
  if (!state.data || state.data.readyState !== 'open') {
    throw new Error('The direct data channel is not open.');
  }
  state.data.send(frame);
}

function currentTransferId() {
  return state.send?.transferId || state.recv?.transferId || state.manifest?.transferId || null;
}

function onCtrlMessage(message) {
  if (!message || typeof message.t !== 'string') return;

  switch (message.t) {
    case 'ready':
      log('receiver ready');
      updateStartState();
      break;

    case 'accept': {
      const session = state.send;
      if (session && message.transferId === session.transferId) session.waitAccept?.resolve(message);
      break;
    }

    case 'decline': {
      const session = state.send;
      if (!session || (message.transferId && message.transferId !== session.transferId)) break;
      onDeclined();
      break;
    }

    case 'credit': {
      const session = state.send;
      if (!session || message.transferId !== session.transferId) break;
      addSendCredit(session, Number(message.bytes));
      break;
    }

    case 'manifest':
      onManifest(message);
      break;

    case 'file-start':
      onRemoteFileStart(message);
      break;

    case 'file-done':
      onRemoteFileDone(message);
      break;

    case 'file-received': {
      const session = state.send;
      if (!session || message.transferId !== session.transferId) break;
      const index = Number(message.index);
      const waiter = session.fileWaiters?.get(index);
      if (!waiter) break;
      session.fileWaiters.delete(index);
      waiter.resolve(message);
      break;
    }

    case 'all-done': {
      const session = state.recv;
      if (!session || message.transferId !== session.transferId) break;
      session.allDone = true;
      setStatus('Finishing writes…', 'wait');
      maybeFinishReceive();
      break;
    }

    case 'transfer-complete': {
      const session = state.send;
      if (session && message.transferId === session.transferId) session.waitComplete?.resolve(message);
      break;
    }

    case 'cancel': {
      const id = currentTransferId();
      if (message.transferId && id && message.transferId !== id) break;
      onRemoteCancel(message.reason);
      break;
    }

    case 'error': {
      const text = message.message || 'The other device reported an error.';
      toast(text, 'error');
      if (state.transfer.active) {
        if (state.role === 'sender') abortSend(text);
        else abortReceive(text);
      }
      break;
    }

    default:
      break;
  }
}

// ── Sending ───────────────────────────────────────────────────────────────

function makeTransferId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function startSend() {
  if (ui.btnStart.disabled || state.transfer.active) return;
  if (!state.peerReady || !state.e2e?.ready || !state.files.length) return;

  const files = [...state.files];
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const now = performance.now();
  const transferId = makeTransferId();
  const viaRelay = state.transport === 'relay';

  state.sendFinished = false;
  const session = {
    transferId,
    cancelled: false,
    accepted: false,
    baseBytes: 0,
    currentIndex: -1,
    credit: 0,
    creditWaiters: [],
    ackWaiters: [],
    unacked: 0,
    fileWaiters: new Map(),
    waitAccept: makeWaiter(),
    waitComplete: makeWaiter(),
  };
  state.send = session;
  state.transfer = {
    ...freshTransfer(),
    active: true,
    direction: 'send',
    total,
    startedAt: now,
    meter: [{ t: now, b: 0 }],
  };
  acquireWakeLock();

  ui.senderCard.classList.add('hidden');
  ui.progressCard.classList.remove('hidden');
  ui.doneCard.classList.add('hidden');
  ui.progressTitle.textContent = 'Waiting for receiver';
  ui.progressPercent.textContent = '0%';
  ui.progressBytes.textContent = `0 B / ${fmtBytes(total)}`;
  ui.progressEta.textContent = '';
  ui.progressBar.style.width = '0%';
  ui.progressTrack.classList.remove('is-done');
  ui.progressTrack.setAttribute('aria-valuenow', '0');
  setSpeed('—');
  renderTransferRows(files.map((file) => ({ name: file.name, size: file.size })));
  updateStartState();
  setStatus('Offering files…', 'wait');
  setRoomHint('Waiting for the receiver to accept the files.');

  sendCtrl({
    t: 'manifest',
    protocol: PROTOCOL,
    transferId,
    files: files.map((file) => ({ name: file.name, size: file.size, type: file.type || '' })),
  });

  try {
    const accept = await waitWithTimeout(
      session.waitAccept.promise,
      ACCEPT_TIMEOUT_MS,
      'The receiver did not respond in time.',
    );
    if (state.send !== session || session.cancelled) throw new Error('cancelled');
    if (Number(accept.protocol) !== PROTOCOL) {
      throw new Error('The other device has an incompatible app version. Reload both pages.');
    }
    const windowBytes = Number(accept.window);
    if (!Number.isFinite(windowBytes) || windowBytes <= 0) {
      throw new Error('The receiver did not advertise a valid flow-control window.');
    }
    session.credit = Math.max(256 * 1024, Math.min(64 * MB, Math.floor(windowBytes)));
    session.accepted = true;

    // Start the clock when the receiver accepts, not while it is reviewing.
    state.transfer.startedAt = performance.now();
    state.transfer.meter = [{ t: state.transfer.startedAt, b: 0 }];
    ui.progressTitle.textContent = 'Sending';
    setStatus(viaRelay ? 'Sending — encrypted relay' : 'Sending — direct P2P', 'ok');
    setRoomHint(viaRelay
      ? 'Files are end-to-end encrypted and relayed through the Beam server, which only sees ciphertext. Keep this tab open.'
      : 'Files are end-to-end encrypted and streaming straight to the other device. Keep this tab open.');

    // Several files can be in flight at once. The receiver processes chunks in
    // order and confirms each file asynchronously, so hundreds of small photos
    // do not pay one full round-trip of dead air per file.
    const ackTasks = [];
    let backgroundFailure = false;

    const failInBackground = (error) => {
      if (state.send !== session || session.cancelled) return;
      backgroundFailure = true;
      const reason = error?.message || 'Unknown error';
      log('send failed: ' + reason);
      sendCtrl({ t: 'cancel', transferId, reason });
      abortSend('Transfer failed');
      toast('Transfer failed: ' + reason, 'error');
    };

    const trackAck = (index, file, waiter) => {
      const task = waitWithTimeout(
        waiter.promise,
        COMPLETE_TIMEOUT_MS,
        `The receiver did not confirm ${file.name}.`,
      )
        .then((ack) => {
          if (Number(ack.bytes) !== file.size) {
            throw new Error(`The receiver reported a different size for ${file.name}.`);
          }
          if (state.send !== session || session.cancelled) return;
          markRowDone(index, 'Sent');
          releaseFileSlot(session);
          log(`sent ${file.name} (${fmtBytes(file.size)})`);
        })
        .catch((error) => {
          if (state.send !== session || session.cancelled) return;
          failInBackground(error);
        });
      ackTasks.push(task);
    };

    for (let index = 0; index < files.length; index += 1) {
      await acquireFileSlot(session);
      if (backgroundFailure || state.send !== session || session.cancelled) throw new Error('cancelled');

      const file = files[index];
      state.transfer.currentIndex = index;
      state.transfer.currentOffset = 0;
      session.currentIndex = index;
      markRowActive(index, 'Sending');
      setStatus(`Sending ${file.name} (${index + 1}/${files.length})`, 'ok');

      sendCtrl({
        t: 'file-start',
        transferId,
        index,
        name: file.name,
        size: file.size,
        type: file.type || '',
      });
      const waiter = makeWaiter();
      session.fileWaiters.set(index, waiter);
      session.unacked += 1;

      try {
        await sendFile(file, index);
      } catch (error) {
        session.fileWaiters.delete(index);
        waiter.reject(new Error('cancelled'));
        releaseFileSlot(session);
        throw error;
      }
      if (state.send !== session || session.cancelled) throw new Error('cancelled');

      session.baseBytes += file.size;
      sendCtrl({ t: 'file-done', transferId, index, size: file.size });
      trackAck(index, file, waiter);
    }

    await Promise.all(ackTasks);
    if (backgroundFailure || state.send !== session || session.cancelled) throw new Error('cancelled');

    ui.progressTitle.textContent = 'Finalizing on receiver';
    setStatus('Waiting for the receiver to finish saving…', 'wait');
    sendCtrl({ t: 'all-done', transferId, total, files: files.length });
    await waitWithTimeout(
      session.waitComplete.promise,
      COMPLETE_TIMEOUT_MS,
      'The receiver did not confirm the transfer.',
    );
    if (backgroundFailure || state.send !== session || session.cancelled) throw new Error('cancelled');
    finishSend(total, files.length);
  } catch (error) {
    const message = error?.message || 'Unknown error';
    if (message === 'cancelled' || message === 'declined') return;
    if (!state.send || state.send !== session || state.send.cancelled) return;
    log('send failed: ' + message);
    sendCtrl({ t: 'cancel', transferId, reason: message });
    abortSend('Transfer failed');
    toast('Transfer failed: ' + message, 'error');
  }
}

function payloadChunkSize() {
  // Account for the AES-GCM nonce + tag on the wire as well as the frame header.
  const frameLimit = state.transport === 'relay'
    ? TUNE.chunkMax + FRAME_HEADER + E2E_OVERHEAD
    : Math.min(TUNE.chunkMax + FRAME_HEADER + E2E_OVERHEAD, state.pc?.sctp?.maxMessageSize || 64 * 1024);
  return Math.max(8 * 1024, Math.floor(Math.min(TUNE.chunkMax, frameLimit - FRAME_HEADER - E2E_OVERHEAD)));
}

async function sendFile(file, index) {
  const session = state.send;
  if (!session) throw new Error('cancelled');
  const chunkSize = payloadChunkSize();
  const queue = [];

  // Read a couple of chunks ahead so disk latency never gaps the network pipe.
  let readOffset = 0;
  const enqueue = () => {
    if (readOffset >= file.size) return;
    const start = readOffset;
    const end = Math.min(start + chunkSize, file.size);
    readOffset = end;
    const pending = readFrame(file, start, end, index);
    pending.catch(() => {});
    queue.push(pending);
  };
  for (let i = 0; i <= TUNE.readAhead; i += 1) enqueue();

  let sentOffset = 0;
  while (queue.length) {
    if (session.cancelled || state.send !== session) throw new Error('cancelled');
    const { frame, bytes } = await queue.shift();
    if (session.cancelled || state.send !== session) throw new Error('cancelled');
    enqueue();

    await waitForCredit(session, bytes);
    await waitForSendCapacity(session);
    if (session.cancelled || state.send !== session) throw new Error('cancelled');

    sendDataFrame(frame);
    sentOffset += bytes;
    state.transfer.bytes = session.baseBytes + sentOffset;
    state.transfer.currentOffset = sentOffset;
    pushSample(state.transfer.meter, state.transfer.bytes);
  }
  if (sentOffset !== readOffset) throw new Error('The file could not be read completely.');
}

async function readFrame(file, start, end, index) {
  const buffer = await file.slice(start, end).arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength !== end - start) throw new Error('The file changed while it was being sent.');

  const frame = new Uint8Array(FRAME_HEADER + bytes.byteLength);
  frame.set(FRAME_MAGIC, 0);
  const view = new DataView(frame.buffer);
  view.setUint16(4, index, true);
  view.setUint16(6, 0, true);
  view.setBigUint64(8, BigInt(start), true);
  view.setUint32(16, bytes.byteLength, true);
  view.setUint32(20, crc32(bytes), true);
  frame.set(bytes, FRAME_HEADER);

  // Seal the whole frame (header + payload) so the relay cannot read file
  // names, offsets, sizes, or content. `bytes` stays the plaintext payload
  // length used for credit/flow control.
  const cryptoSession = state.e2e;
  if (!cryptoSession?.ready) throw new Error('Encryption is not ready.');
  const wire = await encryptBytes(cryptoSession, cryptoSession.sendKey, E2E_AAD_DATA, frame);
  if (state.e2e !== cryptoSession) throw new Error('cancelled');
  return { frame: wire, bytes: bytes.byteLength };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function addSendCredit(session, bytes) {
  if (!session || state.send !== session || !Number.isFinite(bytes) || bytes <= 0) return;
  session.credit += Math.floor(bytes);
  const waiters = session.creditWaiters.splice(0);
  for (const wake of waiters) wake();
}

async function waitForCredit(session, bytes) {
  while (session.credit < bytes) {
    if (session.cancelled) throw new Error('cancelled');
    await new Promise((resolve) => session.creditWaiters.push(resolve));
  }
  if (session.cancelled) throw new Error('cancelled');
  session.credit -= bytes;
}

function acquireFileSlot(session) {
  if (session.cancelled) return Promise.reject(new Error('cancelled'));
  if (session.unacked < TUNE.fileWindow) return Promise.resolve();
  return new Promise((resolve) => session.ackWaiters.push(resolve));
}

function releaseFileSlot(session) {
  session.unacked = Math.max(0, session.unacked - 1);
  if (session.unacked < TUNE.fileWindow && session.ackWaiters.length) {
    const wake = session.ackWaiters.shift();
    wake();
  }
}

async function waitForSendCapacity(session) {
  if (state.transport === 'relay') {
    if (session.cancelled) throw new Error('cancelled');
    let ws = state.relayWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('The relay connection is not open.');
    if (ws.bufferedAmount <= TUNE.highWater) return;
    while (!session.cancelled) {
      ws = state.relayWs;
      if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('The relay connection closed.');
      if (ws.bufferedAmount <= TUNE.lowWater) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('cancelled');
  }

  const channel = state.data;
  if (!channel || channel.readyState !== 'open') throw new Error('The data channel is not open.');
  if (channel.bufferedAmount <= TUNE.highWater) return;
  await waitForCapacity(channel, session);
}

function waitForCapacity(channel, session) {
  const shouldRelease = () =>
    session.cancelled
    || !state.data
    || state.data !== channel
    || channel.readyState !== 'open'
    || channel.bufferedAmount <= TUNE.lowWater;

  if (shouldRelease()) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    let fallback = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (fallback) clearInterval(fallback);
      channel.removeEventListener('bufferedamountlow', finish);
      channel.removeEventListener('close', finish);
      resolve();
    };
    channel.bufferedAmountLowThreshold = TUNE.lowWater;
    channel.addEventListener('bufferedamountlow', finish);
    channel.addEventListener('close', finish, { once: true });
    // The event is the fast path; the interval covers edge cases (background tabs, missed events).
    fallback = setInterval(() => {
      if (shouldRelease()) finish();
    }, 250);
  });
}

function finishSend(total, fileCount) {
  const elapsed = Math.max(0.001, (performance.now() - state.transfer.startedAt) / 1000);
  const average = total / elapsed;

  state.transfer.active = false;
  state.sendFinished = true;
  state.transfer.bytes = total;
  state.transfer.currentIndex = -1;

  ui.progressBar.style.width = '100%';
  ui.progressPercent.textContent = '100%';
  ui.progressBytes.textContent = `${fmtBytes(total)} / ${fmtBytes(total)}`;
  ui.progressEta.textContent = '';
  ui.progressTrack.setAttribute('aria-valuenow', '100');
  ui.progressTrack.classList.add('is-done');
  setSpeed(fmtSpeed(average));
  setStatus('Transfer complete', 'ok');
  setRoomHint('Everything is delivered and confirmed by the receiver.');
  for (const row of state.transfer.fileRows) {
    if (row) {
      row.li.classList.remove('is-active');
      row.li.classList.add('is-done');
      row.side.textContent = 'Sent';
      if (row.barFill) row.barFill.style.width = '100%';
    }
  }

  ui.progressCard.classList.add('hidden');
  ui.doneCard.classList.remove('hidden');
  ui.roomTitle.textContent = 'Transfer complete';
  ui.doneTitle.textContent = 'Transfer complete';
  ui.doneMeta.textContent = `${fileCount} file${fileCount === 1 ? '' : 's'} · ${fmtBytes(total)} · ${fmtSpeed(average)}`;
  ui.doneList.replaceChildren();
  for (const file of state.files) {
    const row = buildFileRow(file.name, file.size, 'Sent');
    row.li.classList.add('is-done');
    ui.doneList.append(row.li);
  }
  ui.storageNote.classList.add('hidden');
  ui.saveHint.classList.add('hidden');
  ui.btnSaveAll.classList.add('hidden');
  ui.btnClearFiles.classList.add('hidden');
  ui.btnNew.textContent = 'New transfer';
  ui.btnNew.classList.add('btn-primary');
  ui.btnNew.classList.remove('btn-secondary');
  updateStartState();

  const send = state.send;
  state.send = null;
  log(`transfer complete: ${fmtBytes(total)} in ${elapsed.toFixed(2)}s (${fmtSpeed(average)})`);
  if (send) {
    send.cancelled = true;
    for (const wake of send.creditWaiters.splice(0)) wake();
    for (const wake of send.ackWaiters.splice(0)) wake();
  }
  releaseWakeLock();
  toast('Files delivered and confirmed.', 'ok');
}

function cancelSendSession(session) {
  if (!session) return;
  session.cancelled = true;
  session.waitAccept?.reject(new Error('cancelled'));
  session.waitComplete?.reject(new Error('cancelled'));
  if (session.fileWaiters) {
    for (const waiter of session.fileWaiters.values()) waiter.reject(new Error('cancelled'));
    session.fileWaiters.clear();
  }
  for (const wake of session.creditWaiters.splice(0)) wake();
  for (const wake of session.ackWaiters.splice(0)) wake();
}

function abortSend(reason) {
  const session = state.send;
  if (session) cancelSendSession(session);
  state.send = null;
  releaseWakeLock();
  state.transfer.active = false;
  state.transfer.currentIndex = -1;
  ui.progressCard.classList.add('hidden');
  ui.doneCard.classList.add('hidden');
  ui.senderCard.classList.remove('hidden');
  setSpeed('—');
  updateStartState();
  setStatus(reason, 'error');
  setRoomHint('The transfer stopped. You can try again if the other device is still connected.');
}

function onDeclined() {
  const session = state.send;
  if (!session) return;
  cancelSendSession(session);
  state.send = null;
  releaseWakeLock();
  state.transfer.active = false;
  state.transfer.currentIndex = -1;
  ui.progressCard.classList.add('hidden');
  ui.doneCard.classList.add('hidden');
  ui.senderCard.classList.remove('hidden');
  setSpeed('—');
  updateStartState();
  setStatus('Receiver declined', 'error');
  setRoomHint('The receiver declined the offer. Pick different files or try again.');
  toast('The receiver declined the files.', 'error');
}

// ── Storage worker / wake lock ────────────────────────────────────────────

let opfsWorker = null;
let workerRequestSeq = 0;
let workerFileSeq = 0;
const workerPending = new Map();

function resetStorageWorker(reason) {
  const worker = opfsWorker;
  opfsWorker = null;
  if (worker) {
    try {
      worker.terminate();
    } catch {}
  }
  for (const pending of workerPending.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason || 'The storage worker stopped unexpectedly.'));
  }
  workerPending.clear();
}

function storageWorkerCall(payload, timeoutMs = 30000) {
  let worker = opfsWorker;
  if (!worker) {
    worker = new Worker('/opfs-worker.js');
    worker.onmessage = (event) => {
      const reply = event.data || {};
      const pending = workerPending.get(reply.id);
      if (!pending) return;
      workerPending.delete(reply.id);
      clearTimeout(pending.timer);
      if (reply.ok) pending.resolve(reply);
      else pending.reject(new Error(reply.error || 'Storage worker error.'));
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      resetStorageWorker('The storage worker failed to start.');
    };
    worker.onmessageerror = () => resetStorageWorker('The storage worker sent an unreadable message.');
    opfsWorker = worker;
  }
  const id = `r${++workerRequestSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      workerPending.delete(id);
      reject(new Error('Device storage did not respond in time.'));
    }, timeoutMs);
    workerPending.set(id, { resolve, reject, timer });
    try {
      worker.postMessage({ ...payload, id });
    } catch (error) {
      clearTimeout(timer);
      workerPending.delete(id);
      reject(error);
    }
  });
}

async function probeSyncStorage(dirName) {
  const fileId = `probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    await storageWorkerCall({ op: 'open', fileId, dirName, fileName: '.beam-probe' }, 5000);
    return true;
  } catch (error) {
    log('OPFS sync worker unavailable: ' + error.message);
    return false;
  } finally {
    if (opfsWorker) {
      try {
        await storageWorkerCall({ op: 'abort', fileId }, 2000);
      } catch {}
    }
  }
}

let wakeLock = null;

async function acquireWakeLock() {
  if (wakeLock || !navigator.wakeLock?.request) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!state.transfer.active) {
      lock.release().catch(() => {});
      return;
    }
    wakeLock = lock;
    lock.addEventListener('release', () => {
      if (wakeLock === lock) wakeLock = null;
    });
  } catch {}
}

async function releaseWakeLock() {
  const lock = wakeLock;
  wakeLock = null;
  if (!lock) return;
  try {
    await lock.release();
  } catch {}
}

// ── Receiving ─────────────────────────────────────────────────────────────

function onManifest(message) {
  if (state.role !== 'receiver') return;
  if (state.transfer.active) {
    sendCtrl({ t: 'error', transferId: message.transferId, message: 'The receiver is busy with another transfer.' });
    return;
  }

  const transferId = typeof message.transferId === 'string' ? message.transferId.slice(0, 80) : '';
  if (Number(message.protocol) !== PROTOCOL) {
    const text = 'The sender is using an incompatible Beam version. Reload both pages and try again.';
    sendCtrl({ t: 'error', message: text });
    toast(text, 'error');
    setStatus('Version mismatch', 'error');
    setRoomHint(text);
    return;
  }
  if (!transferId) {
    const text = 'The sender sent an invalid offer.';
    sendCtrl({ t: 'error', message: text });
    toast(text, 'error');
    return;
  }

  const files = [];
  for (const raw of Array.isArray(message.files) ? message.files : []) {
    const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.slice(0, 255) : 'file';
    const size = Number(raw?.size);
    const type = typeof raw?.type === 'string' ? raw.type.slice(0, 120) : '';
    if (!Number.isFinite(size) || size < 0) continue;
    files.push({ name, size: Math.floor(size), type });
  }
  if (!files.length) {
    const text = 'The sender offered no usable files.';
    sendCtrl({ t: 'error', transferId, message: text });
    toast(text, 'error');
    return;
  }

  const total = files.reduce((sum, file) => sum + file.size, 0);
  state.manifest = { transferId, protocol: PROTOCOL, files, total };

  ui.waitingBox.classList.add('hidden');
  ui.incomingList.replaceChildren();
  for (const file of files) {
    ui.incomingList.append(buildFileRow(file.name, file.size, 'Ready').li);
  }
  ui.recvMeta.textContent = `${files.length} file${files.length === 1 ? '' : 's'} · ${fmtBytes(total)}`;
  ui.acceptActions.classList.remove('hidden');
  ui.btnAccept.disabled = false;
  ui.btnAccept.textContent = 'Accept & save';
  ui.btnDecline.disabled = false;

  setStatus('Files offered — review and accept', 'wait');
  ui.roomTitle.textContent = 'Incoming transfer';
  setRoomHint('Accept to start receiving. Each chunk is verified with a checksum as it arrives.');
}

async function acceptIncoming() {
  if (!state.manifest || state.transfer.active) return;
  const manifest = state.manifest;

  ui.btnAccept.disabled = true;
  ui.btnAccept.textContent = 'Preparing…';
  ui.btnDecline.disabled = true;

  try {
    await prepareReceive(manifest.files);
    if (!state.peerReady || !state.recv || state.manifest?.transferId !== manifest.transferId) {
      throw new Error('The peer disconnected.');
    }
    state.recv.transferId = manifest.transferId;

    const now = performance.now();
    state.transfer = {
      ...freshTransfer(),
      active: true,
      direction: 'receive',
      total: manifest.total,
      startedAt: now,
      meter: [{ t: now, b: 0 }],
    };
    acquireWakeLock();

    sendCtrl({
      t: 'accept',
      protocol: PROTOCOL,
      transferId: manifest.transferId,
      window: TUNE.receiveWindow,
    });

    const viaRelay = state.transport === 'relay';
    ui.receiverCard.classList.add('hidden');
    ui.progressCard.classList.remove('hidden');
    ui.doneCard.classList.add('hidden');
    ui.progressTitle.textContent = 'Receiving';
    ui.progressPercent.textContent = '0%';
    ui.progressBytes.textContent = `0 B / ${fmtBytes(manifest.total)}`;
    ui.progressEta.textContent = '';
    ui.progressBar.style.width = '0%';
    ui.progressTrack.classList.remove('is-done');
    ui.progressTrack.setAttribute('aria-valuenow', '0');
    setSpeed('—');
    renderTransferRows(state.recv.sinks.map((sink) => ({ name: sink.displayName, size: sink.size })));
    setStatus(viaRelay ? 'Receiving — encrypted relay' : 'Receiving — direct P2P', 'ok');
    setRoomHint(viaRelay
      ? 'Files are arriving end-to-end encrypted through Beam’s relay, which only sees ciphertext. Keep this tab open until saving finishes.'
      : 'Files are arriving end-to-end encrypted, straight into this browser. Keep this tab open until saving finishes.');
  } catch (error) {
    log('receive prep failed: ' + error.message);
    cleanupReceiveSession(state.recv);
    state.recv = null;
    resetReceiverOffer();
    setStatus('Could not prepare storage', 'error');
    setRoomHint('The offer was declined because storage could not be prepared. The sender can try again.');
    toast('Could not prepare storage: ' + error.message, 'error');
    sendCtrl({ t: 'decline', transferId: manifest.transferId });
  }
}

function declineIncoming() {
  if (!state.manifest) return;
  sendCtrl({ t: 'decline', transferId: state.manifest.transferId });
  resetReceiverOffer();
  setStatus('Declined — waiting for the sender', 'wait');
  setRoomHint('You declined this offer. The sender can try again.');
}

function resetReceiverOffer() {
  state.manifest = null;
  ui.acceptActions.classList.add('hidden');
  ui.incomingList.replaceChildren();
  ui.recvMeta.textContent = '';
  ui.waitingBox.classList.remove('hidden');
  ui.waitingText.textContent = 'Waiting for the sender to offer files…';
  ui.btnAccept.disabled = false;
  ui.btnAccept.textContent = 'Accept & save';
  ui.btnDecline.disabled = false;
}

async function chooseStorage(session, requested) {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
  let root;
  let dir;
  try {
    root = await navigator.storage.getDirectory();
    session.dirName = `beam-${state.code || 'room'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    dir = await root.getDirectoryHandle(session.dirName, { create: true });
  } catch (error) {
    log('OPFS unavailable: ' + error.message);
    return;
  }
  session.root = root;
  session.dir = dir;

  let canWritable = false;
  // Sync access handles are only exposed inside dedicated workers on modern
  // browsers (including Chrome), so ask the worker to probe the real thing.
  let canSync = typeof Worker !== 'undefined';
  try {
    const probe = await dir.getFileHandle('.beam-probe', { create: true });
    canWritable = typeof probe.createWritable === 'function';
  } catch (error) {
    log('OPFS probe failed: ' + error.message);
    canSync = false;
  }

  let backend = 'memory';
  if (requested === 'sync') {
    if (canSync && await probeSyncStorage(session.dirName)) backend = 'opfs-sync';
  } else if (requested === 'writable') {
    if (canWritable) backend = 'opfs';
  } else if (canWritable) {
    backend = 'opfs';
  } else if (canSync && await probeSyncStorage(session.dirName)) {
    backend = 'opfs-sync';
  } else {
    log('OPFS write APIs unavailable in this browser');
  }

  try {
    await dir.removeEntry('.beam-probe');
  } catch {}

  if (backend === 'memory') {
    try {
      await root.removeEntry(session.dirName, { recursive: true });
    } catch {}
    session.root = null;
    session.dir = null;
    session.dirName = '';
    return;
  }

  session.backend = backend;
  session.canSync = canSync;
}

async function prepareReceive(files) {
  const session = {
    root: null,
    dir: null,
    dirName: '',
    backend: 'memory',
    canSync: false,
    sinks: [],
    doneCount: 0,
    allDone: false,
    finished: false,
    storageMode: 'memory',
    total: 0,
    transferId: '',
    creditOwed: 0,
  };
  state.recv = session;

  const requested = QUERY.get('storage') || '';
  const forceMemory = (state.debug && QUERY.has('mem')) || requested === 'memory';
  if (!forceMemory) await chooseStorage(session, requested);
  session.storageMode = session.backend;
  log(`receive storage: ${session.storageMode}`);

  // Only metadata is prepared here. File handles and writers are opened lazily
  // per file, so selecting hundreds of photos does not create hundreds of
  // open writable files and acceptance stays instant on phones.
  const usedNames = new Set();
  for (let index = 0; index < files.length; index += 1) {
    const info = files[index];
    const safeName = uniqueFileName(sanitizeFileName(info.name), usedNames);
    const memory = session.backend === 'memory';
    session.sinks.push({
      index,
      name: safeName,
      displayName: info.name,
      size: info.size,
      type: info.type || inferMediaType(info.name) || '',
      received: 0,
      done: false,
      finalizing: false,
      failed: false,
      endSeen: false,
      error: null,
      mode: memory ? 'memory' : 'pending',
      opened: memory,
      opening: null,
      openFailed: false,
      handle: null,
      stream: null,
      workerId: `f${++workerFileSeq}`,
      workerOpen: false,
      pending: [],
      pendingBytes: 0,
      chain: Promise.resolve(),
      parts: [],
      blob: null,
      file: null,
      url: null,
    });
    session.total += info.size;
  }

  if (session.storageMode === 'memory' && session.total > 0) {
    if (session.total > 256 * MB) {
      toast('This browser cannot stream to disk. A transfer this large may run out of memory — try Chrome, Edge, or a newer browser on the receiving device.', 'error');
    } else {
      try {
        const estimate = await navigator.storage?.estimate?.();
        if (estimate?.quota && estimate.quota - estimate.usage < session.total) {
          toast('This browser may not have enough room for the whole transfer.', 'error');
        }
      } catch {}
    }
  }
}

async function tryOpenSyncWriter(session, sink) {
  await storageWorkerCall({
    op: 'open',
    fileId: sink.workerId,
    dirName: session.dirName,
    fileName: sink.name,
  });
  sink.workerOpen = true;
  sink.mode = 'opfs-sync';
}

async function openSinkWriter(session, sink) {
  sink.handle = await session.dir.getFileHandle(sink.name, { create: true });
  if (session.backend === 'opfs') {
    try {
      sink.stream = await sink.handle.createWritable();
      sink.mode = 'opfs';
      return;
    } catch (error) {
      log(`createWritable failed (${sink.name}): ${error.message}`);
      if (!session.canSync) throw error;
      await tryOpenSyncWriter(session, sink);
      session.backend = 'opfs-sync';
      session.storageMode = 'opfs-sync';
      return;
    }
  }
  if (session.backend === 'opfs-sync') {
    await tryOpenSyncWriter(session, sink);
    return;
  }
  throw new Error('Disk storage is not available.');
}

function ensureSinkOpen(sink) {
  const session = state.recv;
  if (!session || sink.opened) return Promise.resolve();
  if (sink.opening) return sink.opening;

  const opening = (async () => {
    try {
      await openSinkWriter(session, sink);
    } catch (error) {
      log(`storage open failed (${sink.name}): ${error.message}`);
      sink.mode = 'memory';
      sink.openFailed = true;
    }
    if (state.recv !== session || session.finished) {
      sink.opened = true;
      await abortSink(sink);
      return;
    }
    sink.opened = true;
    if (sink.mode === 'memory' && sink.pendingBytes > 0) {
      sink.parts.push(...sink.pending);
      sink.pending = [];
      const bytes = sink.pendingBytes;
      sink.pendingBytes = 0;
      addReceiveCredit(session, bytes);
    }
    if (sink.openFailed) {
      toast(`Could not write ${sink.displayName} to disk — keeping it in memory.`, 'error');
    } else if (sink.pendingBytes >= TUNE.opfsBatch) {
      flushSink(sink);
    }
    maybeFinalizeSink(sink);
  })()
    .catch((error) => {
      if (state.recv === session && !session.finished) {
        sink.error = error;
        onSinkFailure(sink, storageError(error, sink));
      }
    })
    .finally(() => {
      if (sink.opening === opening) sink.opening = null;
    });
  sink.opening = opening;
  return opening;
}

async function abortSink(sink) {
  if (!sink) return;
  const stream = sink.stream;
  sink.stream = null;
  if (stream) {
    try {
      await stream.abort();
    } catch {}
  }
  if (sink.workerOpen) {
    sink.workerOpen = false;
    try {
      await storageWorkerCall({ op: 'abort', fileId: sink.workerId });
    } catch {}
  }
}

function storageError(error, sink) {
  if (error instanceof Error) {
    const name = error.name || '';
    if (name === 'QuotaExceededError' || /quota/i.test(error.message || '')) {
      return new Error(`Not enough storage space on this device to save ${sink.displayName}. Free up space and try again.`);
    }
    return error;
  }
  return new Error(String(error));
}

function addReceiveCredit(session, bytes) {
  if (!session || session !== state.recv || session.finished || !Number.isFinite(bytes) || bytes <= 0) return;
  session.creditOwed += Math.floor(bytes);
  if (session.creditOwed >= TUNE.creditBatch) flushReceiveCredit(session);
}

function flushReceiveCredit(session) {
  if (!session || session !== state.recv || session.finished || session.creditOwed <= 0) return;
  const bytes = Math.floor(session.creditOwed);
  session.creditOwed = 0;
  sendCtrl({ t: 'credit', transferId: session.transferId, bytes });
}

function failReceiveProtocol(session, message) {
  log('protocol error: ' + message);
  if (session) {
    sendCtrl({ t: 'error', transferId: session.transferId, message });
    sendCtrl({ t: 'cancel', transferId: session.transferId, reason: message });
  }
  abortReceive('Transfer failed: ' + message);
}

function onBinaryChunk(buffer) {
  const session = state.recv;
  if (!session || !state.transfer.active || session.finished) return;

  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < FRAME_HEADER) {
    failReceiveProtocol(session, 'Received a malformed data frame.');
    return;
  }

  const view = new DataView(buffer);
  for (let i = 0; i < FRAME_MAGIC.length; i += 1) {
    if (view.getUint8(i) !== FRAME_MAGIC[i]) {
      failReceiveProtocol(session, 'Received data in an unknown frame format.');
      return;
    }
  }

  const index = view.getUint16(4, true);
  const flags = view.getUint16(6, true);
  const offsetBig = view.getBigUint64(8, true);
  const length = view.getUint32(16, true);
  const expectedCrc = view.getUint32(20, true);

  if (flags !== 0 || offsetBig > BigInt(Number.MAX_SAFE_INTEGER) || length !== buffer.byteLength - FRAME_HEADER) {
    failReceiveProtocol(session, 'Received a corrupt frame header.');
    return;
  }

  const sink = session.sinks[index];
  if (!sink) {
    failReceiveProtocol(session, 'Received a chunk for an unknown file.');
    return;
  }
  if (sink.failed) return;
  if (sink.done || sink.finalizing) {
    failReceiveProtocol(session, 'Received an unexpected extra chunk.');
    return;
  }

  const offset = Number(offsetBig);
  if (offset !== sink.received) {
    onSinkFailure(sink, new Error(`Chunks arrived out of order (expected byte ${sink.received}, got ${offset}).`));
    return;
  }
  if (sink.received + length > sink.size) {
    onSinkFailure(sink, new Error('Received more bytes than the file size.'));
    return;
  }

  const payload = new Uint8Array(buffer, FRAME_HEADER, length);
  if (crc32(payload) !== expectedCrc) {
    onSinkFailure(sink, new Error('Checksum mismatch. The file was corrupted in transit.'));
    return;
  }

  sink.received += length;
  state.transfer.bytes += length;

  if (state.transfer.currentIndex !== index) {
    state.transfer.currentIndex = index;
    markRowActive(index, 'Receiving');
    const count = session.sinks.length;
    setStatus(`Receiving ${sink.displayName}${count > 1 ? ` (${index + 1}/${count})` : ''}`, 'ok');
  }

  if (sink.mode === 'memory') {
    sink.parts.push(payload);
    addReceiveCredit(session, length);
  } else {
    sink.pending.push(payload);
    sink.pendingBytes += length;
    if (!sink.opened) ensureSinkOpen(sink);
    else if (sink.pendingBytes >= TUNE.opfsBatch) flushSink(sink);
  }

  pushSample(state.transfer.meter, state.transfer.bytes);
  if (sink.received >= sink.size) maybeFinalizeSink(sink);
}

function flushSink(sink) {
  const session = state.recv;
  if (!sink || sink.failed || sink.pendingBytes === 0) return;
  if (!sink.opened) return;
  if (sink.mode !== 'opfs' && sink.mode !== 'opfs-sync') return;
  if (!session || session.finished) return;

  const blob = new Blob(sink.pending);
  sink.pending = [];
  sink.pendingBytes = 0;
  sink.chain = sink.chain.then(async () => {
    if (sink.failed || !session || session.finished || state.recv !== session) return;
    try {
      if (sink.mode === 'opfs') {
        if (!sink.stream) throw new Error('The file writer closed unexpectedly.');
        await sink.stream.write(blob);
      } else if (sink.mode === 'opfs-sync') {
        if (!sink.workerOpen) throw new Error('The file writer closed unexpectedly.');
        await storageWorkerCall({ op: 'write', fileId: sink.workerId, blob });
      } else {
        return;
      }
      addReceiveCredit(session, blob.size);
    } catch (error) {
      sink.error = error;
      if (!session.finished) onSinkFailure(sink, storageError(error, sink));
    }
  });
}

function maybeFinalizeSink(sink) {
  if (!sink || sink.done || sink.finalizing || sink.failed) return;
  if (!sink.endSeen || sink.received < sink.size) return;
  if (sink.received !== sink.size) {
    onSinkFailure(sink, new Error(`Incomplete file: got ${sink.received} of ${sink.size} bytes.`));
    return;
  }
  finalizeSink(sink);
}

async function finalizeSink(sink) {
  if (sink.done || sink.finalizing || sink.failed) return;
  sink.finalizing = true;
  const session = state.recv;

  try {
    if (!sink.opened) await ensureSinkOpen(sink);
    if (!session || session !== state.recv || session.finished) {
      sink.finalizing = false;
      return;
    }
    if (sink.received !== sink.size) {
      throw new Error(`Incomplete file: got ${sink.received} of ${sink.size} bytes.`);
    }

    if (sink.mode === 'opfs' || sink.mode === 'opfs-sync') {
      flushSink(sink);
      await sink.chain;
      if (sink.error) throw sink.error;
      if (!session || session !== state.recv || session.finished) {
        sink.finalizing = false;
        return;
      }
      if (sink.mode === 'opfs') {
        if (!sink.stream) throw new Error('The file writer closed unexpectedly.');
        await sink.stream.close();
        sink.stream = null;
      } else {
        if (!sink.workerOpen) throw new Error('The file writer closed unexpectedly.');
        await storageWorkerCall({ op: 'close', fileId: sink.workerId });
        sink.workerOpen = false;
      }
      sink.file = await sink.handle.getFile();
    } else {
      const blob = new Blob(sink.parts, { type: sink.type });
      sink.parts = [];
      sink.blob = blob;
      try {
        sink.file = new File([blob], sink.name, { type: sink.type });
      } catch {
        sink.file = blob;
      }
    }

    if (!session || session !== state.recv || session.finished) {
      sink.finalizing = false;
      return;
    }

    flushReceiveCredit(session);
    sink.url = URL.createObjectURL(sink.file);
    sink.done = true;
    sink.finalizing = false;
    session.doneCount += 1;
    markRowDone(sink.index, 'Saved');
    sendCtrl({ t: 'file-received', transferId: session.transferId, index: sink.index, bytes: sink.received });
    log(`received ${sink.displayName} (${fmtBytes(sink.size)})`);
    maybeFinishReceive();
  } catch (error) {
    sink.finalizing = false;
    sink.error = error;
    log('finalize failed: ' + error.message);
    const current = state.recv;
    if (current && current === session && !current.finished) onSinkFailure(sink, storageError(error, sink));
  }
}

function onRemoteFileStart(message) {
  const session = state.recv;
  if (!session || message.transferId !== session.transferId) return;
  const index = Number(message.index);
  if (!Number.isInteger(index) || !session.sinks[index]) return;
  const sink = session.sinks[index];
  if (Number.isFinite(Number(message.size)) && Number(message.size) !== sink.size) {
    onSinkFailure(sink, new Error('The sender changed the file size during transfer.'));
    return;
  }
  // Start opening this file's writer while its first chunks are in flight.
  if (!sink.opened) ensureSinkOpen(sink);
}

function onRemoteFileDone(message) {
  const session = state.recv;
  if (!session || message.transferId !== session.transferId) return;
  const index = Number(message.index);
  const sink = session.sinks[index];
  if (!sink || sink.failed) return;
  if (Number.isFinite(Number(message.size)) && Number(message.size) !== sink.size) {
    onSinkFailure(sink, new Error('The sender reported a different file size.'));
    return;
  }
  sink.endSeen = true;
  if (sink.received > sink.size) {
    onSinkFailure(sink, new Error('Received more bytes than expected.'));
    return;
  }
  maybeFinalizeSink(sink);
}

function maybeFinishReceive() {
  const session = state.recv;
  if (!session || session.finished) return;
  if (session.allDone && session.doneCount >= session.sinks.length) {
    finishReceive();
  } else if (session.allDone) {
    setStatus('Finishing writes…', 'wait');
  }
}

function finishReceive() {
  const session = state.recv;
  if (!session || session.finished) return;
  session.finished = true;

  const total = state.transfer.total;
  const elapsed = Math.max(0.001, (performance.now() - state.transfer.startedAt) / 1000);
  const average = total / elapsed;

  state.transfer.active = false;
  state.transfer.bytes = total;
  state.transfer.currentIndex = -1;

  ui.progressBar.style.width = '100%';
  ui.progressPercent.textContent = '100%';
  ui.progressBytes.textContent = `${fmtBytes(total)} / ${fmtBytes(total)}`;
  ui.progressEta.textContent = '';
  ui.progressTrack.setAttribute('aria-valuenow', '100');
  ui.progressTrack.classList.add('is-done');
  setSpeed(fmtSpeed(average));
  setStatus('Transfer complete', 'ok');
  setRoomHint('Everything arrived. Save the files before starting a new transfer.');
  for (const row of state.transfer.fileRows) {
    if (row) {
      row.li.classList.remove('is-active');
      row.li.classList.add('is-done');
      row.side.textContent = 'Saved';
      if (row.barFill) row.barFill.style.width = '100%';
    }
  }

  ui.progressCard.classList.add('hidden');
  ui.doneCard.classList.remove('hidden');
  ui.roomTitle.textContent = 'Transfer complete';
  ui.doneTitle.textContent = session.sinks.length === 1 ? 'File received' : 'Files received';
  ui.doneMeta.textContent = `${session.sinks.length} file${session.sinks.length === 1 ? '' : 's'} · ${fmtBytes(total)} · ${fmtSpeed(average)}`;
  renderDoneList(session.sinks);
  configureDoneActions(session);
  ui.btnClearFiles.classList.remove('hidden');
  ui.btnNew.textContent = 'New transfer';
  ui.storageNote.classList.remove('hidden');
  ui.storageNote.textContent = session.storageMode === 'memory'
    ? 'These files are held in memory. Save them before closing this tab — they are not written to disk.'
    : 'Files are stored in this browser’s private storage until you delete them.';

  sendCtrl({ t: 'transfer-complete', transferId: session.transferId });
  releaseWakeLock();
  log(`receive complete: ${fmtBytes(total)} in ${elapsed.toFixed(2)}s (${fmtSpeed(average)})`);
  toast('Transfer complete. Save your files below.', 'ok');
}

function abortReceive(reason) {
  releaseWakeLock();
  const session = state.recv;
  if (session) {
    session.finished = true;
    cleanupReceiveSession(session);
    if (state.recv === session) state.recv = null;
  }
  state.transfer.active = false;
  state.transfer.currentIndex = -1;
  state.manifest = null;
  ui.progressCard.classList.add('hidden');
  ui.doneCard.classList.add('hidden');
  ui.receiverCard.classList.remove('hidden');
  ui.waitingBox.classList.remove('hidden');
  ui.waitingText.textContent = reason;
  ui.acceptActions.classList.add('hidden');
  ui.incomingList.replaceChildren();
  ui.recvMeta.textContent = '';
  setSpeed('—');
  setStatus(reason, 'error');
  toast(reason, 'error');
}

function onSinkFailure(sink, error) {
  if (!sink || sink.failed) return;
  sink.failed = true;
  sink.error = error;
  log('storage error: ' + error.message);
  const session = state.recv;
  if (session) {
    sendCtrl({ t: 'cancel', transferId: session.transferId, reason: error.message });
  }
  abortReceive('Could not receive the file: ' + error.message);
}

function onRemoteCancel(reason) {
  if (state.transfer.active) {
    if (state.role === 'sender') abortSend(reason || 'The receiver cancelled the transfer.');
    else abortReceive(reason || 'The sender cancelled the transfer.');
    return;
  }
  if (state.role === 'receiver' && state.manifest) {
    resetReceiverOffer();
    setStatus('Sender cancelled the offer', 'wait');
    setRoomHint('The sender cancelled this offer. Wait for a new one.');
  } else {
    log('cancel ignored: no active transfer');
  }
}

// ── Done list / saving ────────────────────────────────────────────────────

function isTouchDevice() {
  return matchMedia('(pointer: coarse)').matches || (navigator.maxTouchPoints || 0) > 0;
}

function canShareFiles(files) {
  if (!Array.isArray(files) || !files.length) return false;
  try {
    return Boolean(navigator.share && navigator.canShare?.({ files }));
  } catch {
    return false;
  }
}

const MEDIA_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  '3gp': 'video/3gpp',
};

function inferMediaType(name) {
  const match = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return match ? MEDIA_TYPES[match[1].toLowerCase()] || '' : '';
}

function sinkAsFile(sink) {
  if (!sink?.file) return null;
  const type = sink.type || sink.file.type || inferMediaType(sink.displayName || sink.name) || 'application/octet-stream';
  if (typeof File !== 'undefined' && sink.file instanceof File) {
    if (sink.file.type || type === 'application/octet-stream') return sink.file;
    try {
      // OPFS files can come back with an empty MIME type; restore it so the
      // share sheet recognises photos and videos.
      return new File([sink.file], sink.file.name || sink.name || 'file', { type });
    } catch {
      return sink.file;
    }
  }
  try {
    return new File([sink.file], sink.name || 'file', { type });
  } catch {
    return null;
  }
}

function isGalleryMedia(sink) {
  if (/^(image|video)\//i.test(sink.type || '')) return true;
  return /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?|mp4|mov|m4v|webm|mkv|3gp)$/i.test(sink.displayName || '');
}

function configureDoneActions(session) {
  const sinks = session?.sinks || [];
  const files = sinks.map(sinkAsFile).filter(Boolean);
  const touch = isTouchDevice();
  const shareAll = canShareFiles(files);
  const anyShare = files.some((file) => canShareFiles([file]));
  // On phones, a batch of automatic downloads is normally blocked after the
  // first file. Only show the all-files action when the share sheet accepts it.
  const showSaveAll = sinks.length > 0 && (!touch || shareAll);

  ui.btnSaveAll.classList.toggle('hidden', !showSaveAll);
  ui.btnSaveAll.disabled = false;
  if (showSaveAll) {
    if (touch && shareAll) ui.btnSaveAll.textContent = sinks.length > 1 ? 'Save all' : 'Save file';
    else ui.btnSaveAll.textContent = sinks.length > 1 ? 'Download all' : 'Download file';
    ui.btnNew.classList.remove('btn-primary');
    ui.btnNew.classList.add('btn-secondary');
  } else {
    ui.btnNew.classList.add('btn-primary');
    ui.btnNew.classList.remove('btn-secondary');
  }

  if (touch) {
    ui.saveHint.classList.remove('hidden');
    if (!anyShare) {
      ui.saveHint.textContent = 'This browser cannot save through the share sheet. Tap Download to store files in your Downloads or Files app.';
    } else if (sinks.length > 1) {
      ui.saveHint.textContent = 'Tap Save to Gallery on each photo or video to open your phone’s share sheet, then choose Save Image / Save Video on iPhone or Save to Photos / Gallery on Android. Browsers cannot write to the gallery silently.';
    } else {
      ui.saveHint.textContent = 'Save to Gallery opens your phone’s share sheet: choose Save Image / Save Video on iPhone, or Save to Photos / Gallery on Android. Browsers cannot write to the gallery silently.';
    }
  } else {
    ui.saveHint.classList.add('hidden');
    ui.saveHint.textContent = '';
  }
}

function renderDoneList(sinks) {
  ui.doneList.replaceChildren();
  const touch = isTouchDevice();
  for (const sink of sinks) {
    const row = buildFileRow(sink.displayName, sink.size, '');
    row.li.classList.add('is-done');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'file-action';
    const file = sinkAsFile(sink);
    const share = touch && file && canShareFiles([file]);
    button.textContent = share ? (isGalleryMedia(sink) ? 'Save to Gallery' : 'Save') : 'Download';
    button.title = share ? 'Open the share sheet to save this file' : 'Download this file';
    button.addEventListener('click', () => saveSink(sink));
    row.side.replaceChildren(button);
    ui.doneList.append(row.li);
  }
}

async function saveSink(sink) {
  if (!sink?.file) return;
  const file = sinkAsFile(sink);

  if (isTouchDevice() && file && canShareFiles([file])) {
    try {
      await navigator.share({ files: [file], title: sink.displayName });
      toast('Choose Save Image / Save Video or Save to Photos in the share sheet to add it to your gallery.', 'ok');
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
      log('share failed: ' + error.message);
    }
  }

  downloadSink(sink);
}

function downloadSink(sink) {
  if (!sink?.file) return;
  try {
    const url = sink.url || URL.createObjectURL(sink.file);
    sink.url = url;
    const link = document.createElement('a');
    link.href = url;
    link.download = sink.name;
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
    toast(isTouchDevice() ? 'Download started. Check your Downloads or Files app.' : 'Download started.', 'ok');
  } catch (error) {
    log('download failed: ' + error.message);
    toast('Could not save the file.', 'error');
  }
}

async function saveAllSinks() {
  const session = state.recv;
  const sinks = session?.sinks || [];
  if (!sinks.length) return;
  const files = sinks.map(sinkAsFile).filter(Boolean);

  if (isTouchDevice() && files.length && canShareFiles(files)) {
    try {
      await navigator.share({
        files,
        title: files.length === 1 ? sinks[0].displayName : `${files.length} files from Beam`,
      });
      if (files.length > 1) {
        toast('Shared. For gallery copies of each photo or video, use each Save to Gallery button.', 'ok');
      }
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
      log('share all failed: ' + error.message);
    }
  }

  ui.btnSaveAll.disabled = true;
  for (let index = 0; index < sinks.length; index += 1) {
    downloadSink(sinks[index]);
    if (index < sinks.length - 1) await new Promise((resolve) => setTimeout(resolve, 350));
  }
  ui.btnSaveAll.disabled = false;
}

async function clearReceivedFiles() {
  const session = state.recv;
  if (!session) return;
  ui.btnClearFiles.disabled = true;
  await cleanupReceiveSession(session);

  ui.doneList.replaceChildren();
  ui.btnClearFiles.classList.add('hidden');
  ui.btnClearFiles.disabled = false;
  ui.btnSaveAll.classList.add('hidden');
  ui.saveHint.classList.add('hidden');
  ui.btnNew.classList.add('btn-primary');
  ui.btnNew.classList.remove('btn-secondary');
  ui.storageNote.textContent = 'Received files deleted.';
  toast('Received files deleted.', 'ok');
}

async function cleanupReceiveSession(session) {
  if (!session) return;
  for (const sink of session.sinks || []) {
    if (sink.url) {
      URL.revokeObjectURL(sink.url);
      sink.url = null;
    }
    // Let an in-flight open finish, then close or abort the writer so the
    // directory can be removed on every browser.
    if (sink.opening) {
      try {
        await sink.opening;
      } catch {}
    }
    await abortSink(sink);
  }
  if (session.root && session.dirName) {
    try {
      await session.root.removeEntry(session.dirName, { recursive: true });
    } catch (error) {
      log('delete failed: ' + error.message);
    }
  }
}

// ── Progress / stats ──────────────────────────────────────────────────────

function freshTransfer() {
  return {
    active: false,
    direction: null,
    total: 0,
    bytes: 0,
    startedAt: 0,
    meter: [],
    fileRows: [],
    currentIndex: -1,
    currentOffset: 0,
  };
}

function renderTransferRows(files) {
  ui.transferList.replaceChildren();
  state.transfer.fileRows = [];
  files.forEach((file, index) => {
    const row = buildFileRow(file.name, file.size, 'Waiting', { withBar: true });
    row.li.dataset.index = String(index);
    ui.transferList.append(row.li);
    state.transfer.fileRows[index] = { ...row, size: file.size };
  });
}

function markRowActive(index, label) {
  const row = state.transfer.fileRows[index];
  if (!row) return;
  row.li.classList.remove('is-done', 'is-error');
  row.li.classList.add('is-active');
  row.side.textContent = label;
}

function markRowDone(index, label) {
  const row = state.transfer.fileRows[index];
  if (!row) return;
  row.li.classList.remove('is-active', 'is-error');
  row.li.classList.add('is-done');
  row.side.textContent = label;
  if (row.barFill) row.barFill.style.width = '100%';
}

function updateRowProgress(index, fraction) {
  const row = state.transfer.fileRows[index];
  if (!row || !row.barFill) return;
  const clamped = Math.max(0, Math.min(1, fraction));
  row.barFill.style.width = (clamped * 100).toFixed(1) + '%';
  if (row.li.classList.contains('is-active')) {
    row.side.textContent = `${Math.floor(clamped * 100)}%`;
  }
}

function maybeRefreshConnectionPath() {
  if (!state.peerReady || !state.pc || state.pc.connectionState !== 'connected') return;
  if (performance.now() - state.lastPathCheck < 3000) return;
  checkConnectionPath();
}

async function checkConnectionPath(force = false) {
  const pc = state.pc;
  if (!pc || pc.connectionState !== 'connected' || state.pathCheckBusy) return;
  const now = performance.now();
  if (!force && now - state.lastPathCheck < 3000) return;
  state.lastPathCheck = now;
  state.pathCheckBusy = true;

  try {
    const stats = await pc.getStats();
    let pair = null;
    stats.forEach((report) => {
      if (!pair && report.type === 'transport' && report.selectedCandidatePairId) {
        pair = stats.get(report.selectedCandidatePairId) || null;
      }
    });
    if (!pair) {
      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
          pair = report;
        }
      });
    }
    if (!pair || state.pc !== pc || state.transport === 'relay' || state.relayRequested) return;

    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    if (!local || !remote) return;

    const localType = local.candidateType || 'host';
    const remoteType = remote.candidateType || 'host';
    const kind = localType === 'relay' || remoteType === 'relay'
      ? 'relay'
      : localType === 'host' && remoteType === 'host'
        ? 'local'
        : 'internet';
    const rtt = Number.isFinite(pair.currentRoundTripTime)
      ? Math.round(pair.currentRoundTripTime * 1000)
      : null;

    if (!state.path || state.path.kind !== kind) {
      log(`path: ${kind} (${localType} → ${remoteType}${rtt !== null ? `, ${rtt} ms` : ''})`);
      if (kind === 'internet') {
        toast('This transfer is going over the internet. Put both devices on the same Wi-Fi for much higher speed.');
      }
    }
    state.path = { kind, rtt, localType, remoteType };
    setPath(state.path);
  } catch (error) {
    log('connection stats failed: ' + error.message);
  } finally {
    state.pathCheckBusy = false;
  }
}

function setPath(path) {
  const badge = ui.pathBadge;
  if (!badge) return;
  badge.classList.remove('is-local', 'is-internet', 'is-relay');
  if (!path) {
    badge.classList.add('hidden');
    badge.textContent = '';
    badge.removeAttribute('title');
    return;
  }
  const label = path.kind === 'local' ? 'Local' : path.kind === 'relay' ? 'Relay' : 'Internet';
  badge.textContent = path.rtt !== null ? `${label} · ${path.rtt} ms` : label;
  badge.title = path.kind === 'local'
    ? 'Direct peer-to-peer on your local network'
    : path.kind === 'relay'
      ? 'Traffic is going through a relay'
      : 'Peer-to-peer across the internet — same Wi-Fi would be much faster';
  badge.classList.remove('hidden');
  badge.classList.add('is-' + path.kind);
}

function tick() {
  maybeRefreshConnectionPath();
  const transfer = state.transfer;
  if (!transfer.active) return;

  const speed = speedAt(transfer.meter);
  setSpeed(speed > 0 ? fmtSpeed(speed) : '—');

  const percent = transfer.total > 0 ? Math.min(100, (transfer.bytes / transfer.total) * 100) : 0;
  ui.progressBar.style.width = percent.toFixed(2) + '%';
  ui.progressPercent.textContent = `${Math.floor(percent)}%`;
  ui.progressTrack.setAttribute('aria-valuenow', String(Math.floor(percent)));
  ui.progressBytes.textContent = `${fmtBytes(transfer.bytes)} / ${fmtBytes(transfer.total)}`;

  if (transfer.bytes < transfer.total && speed > 0) {
    ui.progressEta.textContent = `~${fmtEta((transfer.total - transfer.bytes) / speed)}`;
  } else {
    ui.progressEta.textContent = '';
  }

  const index = transfer.currentIndex;
  if (index >= 0 && transfer.fileRows[index]) {
    const size = transfer.fileRows[index].size || 0;
    let done = 0;
    if (transfer.direction === 'send') done = transfer.currentOffset;
    else done = state.recv?.sinks[index]?.received || 0;
    if (size > 0) updateRowProgress(index, done / size);
  }
}

function pushSample(meter, bytes) {
  const now = performance.now();
  meter.push({ t: now, b: bytes });
  while (meter.length > 2 && now - meter[0].t > TUNE.statsWindow) meter.shift();
}

function speedAt(meter) {
  if (!meter || meter.length < 2) return 0;
  const first = meter[0];
  const last = meter[meter.length - 1];
  const seconds = (last.t - first.t) / 1000;
  if (seconds <= 0.12) return 0;
  return Math.max(0, (last.b - first.b) / seconds);
}

function setSpeed(text) {
  ui.speedText.textContent = text;
  ui.speedText.classList.toggle('hidden', !text || text === '—');
}

// ── UI builders/helpers ───────────────────────────────────────────────────

function buildFileRow(name, size, sideText, options = {}) {
  const li = document.createElement('li');
  li.className = 'file-row';
  if (options.withBar) li.classList.add('has-bar');

  const badge = document.createElement('div');
  badge.className = 'file-badge';
  badge.textContent = fileExtension(name);

  const main = document.createElement('div');
  main.className = 'file-main';

  const nameEl = document.createElement('div');
  nameEl.className = 'file-name';
  nameEl.textContent = name;
  nameEl.title = name;

  const sub = document.createElement('div');
  sub.className = 'file-sub';
  sub.textContent = fmtBytes(size);

  main.append(nameEl, sub);

  let bar = null;
  let barFill = null;
  if (options.withBar) {
    bar = document.createElement('div');
    bar.className = 'file-bar';
    barFill = document.createElement('i');
    bar.append(barFill);
    main.append(bar);
  }

  const side = document.createElement('div');
  side.className = 'file-side';
  side.textContent = sideText || '';

  li.append(badge, main, side);
  return { li, side, bar, barFill, nameEl, sub, size };
}

function fileExtension(name) {
  const match = /\.([a-z0-9]{1,5})$/i.exec(name || '');
  return match ? match[1].toUpperCase() : 'FILE';
}

function sanitizeFileName(name) {
  let clean = String(name || 'file')
    .replace(/[/\\\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!clean) clean = 'file';
  if (clean.length > 180) {
    const dot = clean.lastIndexOf('.');
    const ext = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : '';
    clean = clean.slice(0, 180 - ext.length) + ext;
  }
  return clean;
}

function uniqueFileName(name, used) {
  let candidate = name;
  let counter = 1;
  while (used.has(candidate.toLowerCase())) {
    const dot = name.lastIndexOf('.');
    candidate = dot > 0
      ? `${name.slice(0, dot)} (${counter})${name.slice(dot)}`
      : `${name} (${counter})`;
    counter += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function normalizeCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-HJ-NP-Z2-9]/g, '').slice(0, 6);
}

function isValidCode(value) {
  return CODE_RE.test(String(value || '').toUpperCase());
}

function extractRoomCode(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (isValidCode(raw)) return normalizeCode(raw);

  if (raw.includes('://')) {
    try {
      const url = new URL(raw);
      const candidates = [url.hash.replace(/^#\/?/, ''), url.searchParams.get('code') || ''];
      for (const candidate of candidates) {
        const match = String(candidate).toUpperCase().match(/[A-HJ-NP-Z2-9]{6}/);
        if (match && isValidCode(match[0])) return match[0];
      }
      return '';
    } catch {
      return '';
    }
  }

  const hash = raw.toUpperCase().match(/#\/?([A-HJ-NP-Z2-9]{6})(?:$|[?&/])/);
  if (hash) return hash[1];
  const tokens = raw.toUpperCase().match(/[A-HJ-NP-Z2-9]{6}/g) || [];
  return tokens.find(isValidCode) || '';
}

function inviteLink() {
  return `${location.origin}${location.pathname}#${state.code}`;
}

function renderQr() {
  if (state.role !== 'sender' || !state.code) return;
  if (typeof window.qrcode !== 'function') {
    ui.inviteCard.classList.add('hidden');
    return;
  }
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(inviteLink());
    qr.make();
    ui.qrBox.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 1, scalable: true });
    ui.qrBox.setAttribute('role', 'img');
    ui.qrBox.setAttribute('aria-label', 'QR code with the invite link');
  } catch (error) {
    log('QR failed: ' + error.message);
    ui.inviteCard.classList.add('hidden');
  }
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message, 'ok');
  } catch {
    const field = document.createElement('textarea');
    field.value = text;
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.append(field);
    field.select();
    try {
      document.execCommand('copy');
      toast(message, 'ok');
    } catch {
      toast('Copy failed — select the code manually.', 'error');
    }
    field.remove();
  }
}

function toast(message, kind = '') {
  ui.toast.textContent = message;
  ui.toast.className = 'toast show' + (kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.className = 'toast' + (kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : '');
  }, 3600);
}

function log(message) {
  const stamp = new Date().toLocaleTimeString([], { hour12: false });
  logLines.push(`${stamp}  ${message}`);
  if (logLines.length > 120) logLines.shift();
  ui.log.textContent = logLines.join('\n');
  ui.log.scrollTop = ui.log.scrollHeight;
  console.log('[beam]', message);
}

function makeWaiter() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function waitWithTimeout(promise, ms, message) {
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exponent;
  const digits = exponent === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[exponent]}`;
}

function fmtSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
  if (bytesPerSecond >= 100 * MB) return `${(bytesPerSecond / MB).toFixed(0)} MB/s`;
  if (bytesPerSecond >= MB) return `${(bytesPerSecond / MB).toFixed(1)} MB/s`;
  if (bytesPerSecond >= 1024) return `${(bytesPerSecond / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bytesPerSecond)} B/s`;
}

function fmtEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s left';
  if (seconds < 60) return `${Math.ceil(seconds)}s left`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s left`;
}
