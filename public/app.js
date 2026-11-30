'use strict';

// ── Tuning ────────────────────────────────────────────────────────────────
// Big enough to keep the SCTP pipe full on a LAN or a 50–100 ms internet path.
const TUNE = {
  chunkMax: 256 * 1024, // Safari/Chrome negotiate up to 256 KB SCTP messages
  highWater: 8 * 1024 * 1024,
  lowWater: 4 * 1024 * 1024,
  opfsBatch: 2 * 1024 * 1024,
  statsWindow: 3000,
  tickMs: 200,
  readAhead: 2,
};

const RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
  iceCandidatePoolSize: 2,
  bundlePolicy: 'max-bundle',
};

const SIGNAL_OVERRIDE = (document.querySelector('meta[name="beam-signal"]')?.content || '').trim();
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const MB = 1024 * 1024;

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
  btnJoin: $('btnJoin'),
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
  debug: new URLSearchParams(location.search).has('debug'),
  path: null,
  pathCheckBusy: false,
  lastPathCheck: 0,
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

  const hash = location.hash.slice(1);
  if (isValidCode(hash)) {
    ui.codeInput.value = normalizeCode(hash);
    joinRoom(hash);
  }

  if (state.debug) {
    // Applies tuning overrides from the query string (?chunk=128&hw=4&read=2&mem=1).
    const params = new URLSearchParams(location.search);
    const number = (key, min, max) => {
      const value = Number(params.get(key));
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

    window.__beam = { state, ui, TUNE };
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

  ui.btnJoin.addEventListener('click', () => joinRoom(ui.codeInput.value.trim()));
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
  state.role = role;
  state.peerReady = false;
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
  ui.btnClearFiles.classList.add('hidden');
  ui.btnClearFiles.disabled = false;
  ui.btnNew.textContent = 'New transfer';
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
  try {
    sendCtrl({ t: 'cancel' });
  } catch {}
  try {
    state.ws?.close(1000, 'bye');
  } catch {}
  try {
    state.pc?.close();
  } catch {}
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
  setStatus('Receiver joined — connecting…', 'wait');
  ui.roomTitle.textContent = 'Connecting directly';
  setRoomHint('Negotiating a peer-to-peer channel. This usually takes a second.');
  startSenderPeer();
}

async function startSenderPeer() {
  try {
    const pc = createPeer(true);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    wsSend({ t: 'signal', data: { sdp: pc.localDescription } });
    log('offer sent');
  } catch (error) {
    log('offer failed: ' + error.message);
    setStatus('Could not start the connection', 'error');
    toast('Could not start the peer connection.', 'error');
  }
}

async function onRemoteSignal(data) {
  if (!data || typeof data !== 'object') return;
  try {
    if (data.sdp) {
      if (data.sdp.type === 'offer' && state.role === 'receiver') {
        log('offer received');
        const pc = createPeer(false);
        await pc.setRemoteDescription(data.sdp);
        await flushIce();
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        wsSend({ t: 'signal', data: { sdp: pc.localDescription } });
        setStatus('Negotiating direct connection…', 'wait');
        log('answer sent');
      } else if (data.sdp.type === 'answer' && state.role === 'sender') {
        if (!state.pc) return;
        await state.pc.setRemoteDescription(data.sdp);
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
    toast('Connection negotiation failed. Try again.', 'error');
  }
}

async function flushIce() {
  const candidates = state.pendingIce.splice(0);
  for (const candidate of candidates) {
    try {
      await state.pc.addIceCandidate(candidate);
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
    if (event.candidate) wsSend({ t: 'signal', data: { candidate: event.candidate } });
  };

  pc.onconnectionstatechange = () => {
    log('connection state: ' + pc.connectionState);
    if (pc.connectionState === 'connected') {
      setStatus('Connected — direct peer-to-peer', 'ok');
      setRoomHint('The channel is encrypted and direct. No server touches the file data.');
    } else if (pc.connectionState === 'failed') {
      setStatus('Direct connection failed', 'error');
      setRoomHint('A strict NAT or firewall blocked the direct path. A TURN relay would be needed here.');
      toast('Could not establish a direct connection.', 'error');
    } else if (pc.connectionState === 'disconnected') {
      setStatus('Connection interrupted…', 'wait');
    }
  };

  pc.ondatachannel = (event) => {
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
    state.channels.ctrl = true;
    maybePeerReady();
  };
  channel.onmessage = (event) => onCtrlMessage(event.data);
  channel.onclose = () => {
    state.channels.ctrl = false;
    log('control channel closed');
  };
  channel.onerror = () => log('control channel error');
}

function attachData(channel) {
  state.data = channel;
  channel.binaryType = 'arraybuffer';
  channel.onopen = () => {
    state.channels.data = true;
    maybePeerReady();
  };
  channel.onmessage = (event) => onBinaryChunk(event.data);
  channel.onclose = () => {
    state.channels.data = false;
    log('data channel closed');
  };
  channel.onerror = () => log('data channel error');
}

function maybePeerReady() {
  if (state.peerReady || !state.channels.ctrl || !state.channels.data) return;
  state.peerReady = true;
  log('direct channels open');
  setStatus('Connected — direct peer-to-peer', 'ok');
  ui.roomTitle.textContent = state.role === 'sender' ? 'Receiver connected' : 'Connected to sender';
  setRoomHint(state.role === 'sender'
    ? 'Add files if you need to, then start the transfer.'
    : 'Connected. Waiting for the sender to offer files…');
  updateStartState();
  if (state.role === 'receiver') sendCtrl({ t: 'ready' });
  checkConnectionPath(true);
}

function resetPeerState() {
  if (state.pc) {
    try {
      state.pc.close();
    } catch {}
  }
  state.pc = null;
  state.ctrl = null;
  state.data = null;
  state.channels = { ctrl: false, data: false };
  state.peerReady = false;
  state.pendingIce = [];
  state.path = null;
  state.lastPathCheck = 0;
  setPath(null);
}

function onPeerLeft() {
  if (state.resetting) return;
  log('peer left');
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

function sendCtrl(message) {
  if (state.ctrl?.readyState === 'open') {
    try {
      state.ctrl.send(JSON.stringify(message));
    } catch (error) {
      log('control send failed: ' + error.message);
    }
  }
}

function onCtrlMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message.t !== 'string') return;

  switch (message.t) {
    case 'ready':
      log('receiver ready');
      updateStartState();
      break;

    case 'accept':
      state.send?.waitAccept?.resolve();
      break;

    case 'decline':
      onDeclined();
      break;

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
      if (session?.waitFile && Number(message.index) === session.currentIndex) {
        session.waitFile.resolve();
        session.waitFile = null;
      }
      break;
    }

    case 'all-done':
      if (state.recv) {
        state.recv.allDone = true;
        setStatus('Finishing writes…', 'wait');
        maybeFinishReceive();
      }
      break;

    case 'cancel':
      onRemoteCancel();
      break;

    case 'error':
      toast(message.message || 'The other device reported an error.', 'error');
      break;

    default:
      break;
  }
}

// ── Sending ───────────────────────────────────────────────────────────────

async function startSend() {
  if (ui.btnStart.disabled || state.transfer.active) return;
  if (!state.peerReady || !state.files.length) return;

  const files = [...state.files];
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const now = performance.now();

  state.sendFinished = false;
  state.send = {
    cancelled: false,
    accepted: false,
    baseBytes: 0,
    currentIndex: -1,
    waitAccept: makeWaiter(),
    waitFile: null,
  };
  state.transfer = {
    ...freshTransfer(),
    active: true,
    direction: 'send',
    total,
    startedAt: now,
    meter: [{ t: now, b: 0 }],
  };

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
    files: files.map((file) => ({ name: file.name, size: file.size, type: file.type || '' })),
  });

  try {
    await state.send.waitAccept.promise;
    if (state.send.cancelled) throw new Error('cancelled');

    state.send.accepted = true;
    // Start the clock when the receiver accepts, not while it is reviewing.
    state.transfer.startedAt = performance.now();
    state.transfer.meter = [{ t: state.transfer.startedAt, b: 0 }];
    ui.progressTitle.textContent = 'Sending';
    setStatus('Sending — direct P2P', 'ok');
    setRoomHint('Files are streaming straight to the other device. Keep this tab open.');

    for (let index = 0; index < files.length; index += 1) {
      if (state.send.cancelled) throw new Error('cancelled');
      const file = files[index];

      state.transfer.currentIndex = index;
      state.transfer.currentOffset = 0;
      state.send.currentIndex = index;
      markRowActive(index, 'Sending');
      setStatus(`Sending ${file.name}`, 'ok');

      sendCtrl({ t: 'file-start', index, name: file.name, size: file.size });
      const waiter = makeWaiter();
      state.send.waitFile = waiter;

      await sendFile(file, index);
      state.send.baseBytes += file.size;
      sendCtrl({ t: 'file-done', index });
      await waiter.promise;

      markRowDone(index, 'Sent');
      state.transfer.currentIndex = -1;
      log(`sent ${file.name} (${fmtBytes(file.size)})`);
    }

    sendCtrl({ t: 'all-done' });
    finishSend(total, files.length);
  } catch (error) {
    if (error.message === 'cancelled' || error.message === 'declined') return;
    log('send failed: ' + error.message);
    abortSend('Transfer failed');
    toast('Transfer failed: ' + error.message, 'error');
  }
}

async function sendFile(file, index) {
  const channel = state.data;
  if (!channel || channel.readyState !== 'open') throw new Error('The data channel is not open.');

  const sctpMax = state.pc?.sctp?.maxMessageSize || 65536;
  const chunkSize = Math.max(16 * 1024, Math.min(TUNE.chunkMax, sctpMax) - 8);
  const session = state.send;
  const queue = [];

  // Read a couple of chunks ahead so disk latency never gaps the network pipe.
  let readOffset = 0;
  const enqueue = () => {
    if (readOffset >= file.size) return;
    const start = readOffset;
    const end = Math.min(start + chunkSize, file.size);
    readOffset = end;
    queue.push(readFrame(file, start, end, index));
  };
  for (let i = 0; i <= TUNE.readAhead; i += 1) enqueue();

  let sentOffset = 0;
  while (queue.length) {
    const { frame, bytes } = await queue.shift();
    sentOffset += bytes;
    enqueue();

    if (session.cancelled) throw new Error('cancelled');
    if (channel.bufferedAmount > TUNE.highWater) {
      await waitForCapacity(channel);
      if (session.cancelled) throw new Error('cancelled');
    }

    channel.send(frame);
    state.transfer.bytes = session.baseBytes + sentOffset;
    state.transfer.currentOffset = sentOffset;
    pushSample(state.transfer.meter, state.transfer.bytes);
  }
}

async function readFrame(file, start, end, index) {
  const buffer = await file.slice(start, end).arrayBuffer();
  const frame = new Uint8Array(2 + buffer.byteLength);
  frame[0] = index & 0xff;
  frame[1] = (index >>> 8) & 0xff;
  frame.set(new Uint8Array(buffer), 2);
  return { frame, bytes: buffer.byteLength };
}

function waitForCapacity(channel) {
  const shouldRelease = () =>
    !state.data
    || state.data !== channel
    || channel.readyState !== 'open'
    || channel.bufferedAmount <= TUNE.lowWater
    || Boolean(state.send?.cancelled);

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
  setRoomHint('Everything is delivered. You can start another transfer.');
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
  ui.btnClearFiles.classList.add('hidden');
  ui.btnNew.textContent = 'New transfer';
  updateStartState();

  const send = state.send;
  state.send = null;
  log(`transfer complete: ${fmtBytes(total)} in ${elapsed.toFixed(2)}s (${fmtSpeed(average)})`);
  if (send) send.cancelled = true;
  toast('Files delivered.', 'ok');
}

function abortSend(reason) {
  const session = state.send;
  if (session) {
    session.cancelled = true;
    session.waitAccept?.reject(new Error('cancelled'));
    session.waitFile?.reject(new Error('cancelled'));
  }
  state.send = null;
  state.transfer.active = false;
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
  session.cancelled = true;
  session.waitAccept?.reject(new Error('declined'));
  session.waitFile?.reject(new Error('declined'));
  state.send = null;
  state.transfer.active = false;
  ui.progressCard.classList.add('hidden');
  ui.doneCard.classList.add('hidden');
  ui.senderCard.classList.remove('hidden');
  setSpeed('—');
  updateStartState();
  setStatus('Receiver declined', 'error');
  setRoomHint('The receiver declined the offer. Pick different files or try again.');
  toast('The receiver declined the files.', 'error');
}

// ── Receiving ─────────────────────────────────────────────────────────────

function onManifest(message) {
  if (state.role !== 'receiver') return;
  if (state.transfer.active) {
    sendCtrl({ t: 'error', message: 'The receiver is busy with another transfer.' });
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
    toast('The sender offered no usable files.', 'error');
    return;
  }

  const total = files.reduce((sum, file) => sum + file.size, 0);
  state.manifest = { files, total };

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
  setRoomHint('Accept to start receiving directly from the sender.');
}

async function acceptIncoming() {
  if (!state.manifest || state.transfer.active) return;
  const manifest = state.manifest;

  ui.btnAccept.disabled = true;
  ui.btnAccept.textContent = 'Preparing…';
  ui.btnDecline.disabled = true;

  try {
    await prepareReceive(manifest.files);
    if (!state.peerReady) throw new Error('The peer disconnected.');

    const now = performance.now();
    state.transfer = {
      ...freshTransfer(),
      active: true,
      direction: 'receive',
      total: manifest.total,
      startedAt: now,
      meter: [{ t: now, b: 0 }],
    };

    sendCtrl({ t: 'accept' });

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
    setStatus('Receiving — direct P2P', 'ok');
    setRoomHint('Files are streaming straight into this browser. Keep this tab open.');
  } catch (error) {
    log('receive prep failed: ' + error.message);
    cleanupReceiveSession(state.recv);
    ui.btnAccept.disabled = false;
    ui.btnAccept.textContent = 'Accept & save';
    ui.btnDecline.disabled = false;
    toast('Could not prepare storage: ' + error.message, 'error');
    sendCtrl({ t: 'decline' });
  }
}

function declineIncoming() {
  if (!state.manifest) return;
  sendCtrl({ t: 'decline' });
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
}

async function prepareReceive(files) {
  const session = {
    root: null,
    dir: null,
    dirName: '',
    sinks: [],
    doneCount: 0,
    allDone: false,
    finished: false,
    storageMode: 'memory',
    total: 0,
  };
  state.recv = session;

  const forceMemory = state.debug && new URLSearchParams(location.search).has('mem');
  let root = null;
  let dir = null;
  try {
    if (!forceMemory && navigator.storage?.getDirectory) {
      root = await navigator.storage.getDirectory();
      session.dirName = `beam-${state.code || 'room'}-${Date.now().toString(36)}`;
      dir = await root.getDirectoryHandle(session.dirName, { create: true });
      session.root = root;
      session.dir = dir;
    }
  } catch (error) {
    log('OPFS unavailable: ' + error.message);
    dir = null;
  }

  const usedNames = new Set();
  let allOpfs = Boolean(dir);
  let anyOpfs = false;

  for (let index = 0; index < files.length; index += 1) {
    const info = files[index];
    const safeName = uniqueFileName(sanitizeFileName(info.name), usedNames);
    const sink = {
      index,
      name: safeName,
      displayName: info.name,
      size: info.size,
      type: info.type || 'application/octet-stream',
      received: 0,
      done: false,
      finalizing: false,
      endSeen: false,
      error: null,
      mode: 'memory',
      handle: null,
      writable: null,
      pending: [],
      pendingBytes: 0,
      chain: Promise.resolve(),
      parts: [],
      blob: null,
      file: null,
      url: null,
    };

    if (dir) {
      try {
        sink.handle = await dir.getFileHandle(safeName, { create: true });
        sink.writable = await sink.handle.createWritable();
        sink.mode = 'opfs';
        anyOpfs = true;
      } catch (error) {
        log(`OPFS file failed (${safeName}): ${error.message}`);
        sink.mode = 'memory';
        allOpfs = false;
      }
    } else {
      allOpfs = false;
    }

    session.sinks.push(sink);
    session.total += info.size;
  }

  session.storageMode = allOpfs ? 'opfs' : anyOpfs ? 'mixed' : 'memory';
  log(`receive storage: ${session.storageMode}`);

  if (session.storageMode !== 'opfs') {
    try {
      const estimate = await navigator.storage?.estimate?.();
      if (estimate?.quota && estimate.quota - estimate.usage < session.total) {
        toast('This browser may not have enough room for the whole transfer.', 'error');
      }
    } catch {}
  }
}

function onBinaryChunk(buffer) {
  const session = state.recv;
  if (!session || !state.transfer.active || session.finished) return;
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 2) return;

  const view = new DataView(buffer);
  const index = view.getUint16(0, true);
  const sink = session.sinks[index];
  if (!sink || sink.done || sink.error) return;

  const payload = new Uint8Array(buffer, 2);
  if (sink.received + payload.byteLength > sink.size) {
    log(`protocol error: too many bytes for ${sink.displayName}`);
    onSinkFailure(sink, new Error('Received more bytes than expected.'));
    return;
  }

  sink.received += payload.byteLength;
  state.transfer.bytes += payload.byteLength;

  if (sink.mode === 'opfs') {
    sink.pending.push(payload);
    sink.pendingBytes += payload.byteLength;
    if (sink.pendingBytes >= TUNE.opfsBatch) flushSink(sink);
  } else {
    sink.parts.push(payload);
  }

  pushSample(state.transfer.meter, state.transfer.bytes);
  if (sink.received >= sink.size) finalizeSink(sink);
}

function flushSink(sink) {
  if (!sink.writable || sink.error || sink.pendingBytes === 0) return;
  const blob = new Blob(sink.pending);
  sink.pending = [];
  sink.pendingBytes = 0;
  sink.chain = sink.chain.then(async () => {
    if (sink.error) return;
    try {
      await sink.writable.write(blob);
    } catch (error) {
      sink.error = error;
      onSinkFailure(sink, error);
    }
  });
}

async function finalizeSink(sink) {
  if (sink.done || sink.finalizing) return;
  sink.finalizing = true;

  try {
    if (sink.error) throw sink.error;
    const session = state.recv;

    if (sink.mode === 'opfs') {
      flushSink(sink);
      await sink.chain;
      if (sink.error) throw sink.error;
      await sink.writable.close();
      sink.writable = null;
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

    sink.url = URL.createObjectURL(sink.file);
    sink.done = true;
    session.doneCount += 1;
    markRowDone(sink.index, 'Saved');
    sendCtrl({ t: 'file-received', index: sink.index });
    log(`received ${sink.displayName} (${fmtBytes(sink.size)})`);
    maybeFinishReceive();
  } catch (error) {
    sink.error = error;
    log('finalize failed: ' + error.message);
    onSinkFailure(sink, error);
  }
}

function onRemoteFileStart(message) {
  if (!state.recv) return;
  const index = Number(message.index);
  if (!Number.isInteger(index) || !state.recv.sinks[index]) return;
  state.transfer.currentIndex = index;
  markRowActive(index, 'Receiving');
  setStatus(`Receiving ${state.recv.sinks[index].displayName}`, 'ok');
}

function onRemoteFileDone(message) {
  if (!state.recv) return;
  const index = Number(message.index);
  const sink = state.recv.sinks[index];
  if (!sink) return;
  sink.endSeen = true;
  if (sink.received >= sink.size) finalizeSink(sink);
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
  ui.btnClearFiles.classList.remove('hidden');
  ui.btnNew.textContent = 'New transfer';
  ui.storageNote.classList.remove('hidden');
  ui.storageNote.textContent = session.storageMode === 'memory'
    ? 'These files are held in memory. Save them before closing this tab — they are not written to disk.'
    : 'Files are stored in this browser’s private storage until you delete them.';

  log(`receive complete: ${fmtBytes(total)} in ${elapsed.toFixed(2)}s (${fmtSpeed(average)})`);
  toast('Transfer complete.', 'ok');
}

function abortReceive(reason) {
  const session = state.recv;
  if (session) {
    session.finished = true;
    cleanupReceiveSession(session);
  }
  state.transfer.active = false;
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
  if (!sink) return;
  sink.error = error;
  log('storage error: ' + error.message);
  sendCtrl({ t: 'cancel' });
  abortReceive('Could not save the incoming file.');
}

function onRemoteCancel() {
  if (state.transfer.active) {
    if (state.role === 'sender') abortSend('The receiver cancelled the transfer.');
    else abortReceive('The sender cancelled the transfer.');
  } else {
    setStatus('Transfer cancelled', 'wait');
  }
}

// ── Done list / saving ────────────────────────────────────────────────────

function renderDoneList(sinks) {
  ui.doneList.replaceChildren();
  const preferShare = matchMedia('(pointer: coarse)').matches;
  for (const sink of sinks) {
    const row = buildFileRow(sink.displayName, sink.size, '');
    row.li.classList.add('is-done');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'file-action';
    button.textContent = preferShare ? 'Save' : 'Download';
    button.addEventListener('click', () => saveSink(sink));
    row.side.replaceChildren(button);
    ui.doneList.append(row.li);
  }
}

async function saveSink(sink) {
  if (!sink.file) return;

  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [sink.file] })) {
    try {
      await navigator.share({ files: [sink.file], title: sink.displayName });
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
      log('share failed: ' + error.message);
    }
  }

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
    toast('Download started.', 'ok');
  } catch (error) {
    log('download failed: ' + error.message);
    toast('Could not save the file.', 'error');
  }
}

async function clearReceivedFiles() {
  const session = state.recv;
  if (!session) return;
  ui.btnClearFiles.disabled = true;
  await cleanupReceiveSession(session);

  ui.doneList.replaceChildren();
  ui.btnClearFiles.classList.add('hidden');
  ui.btnClearFiles.disabled = false;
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
    // Abort unfinished writes so the directory can be removed on every browser.
    const writable = sink.writable;
    sink.writable = null;
    if (writable) {
      try {
        await writable.abort();
      } catch {}
    }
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
    if (!pair) return;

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
