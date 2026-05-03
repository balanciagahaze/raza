/* ═══════════════════════════════════════════════
   Raza – Video Chat Engine
   WebRTC via PeerJS (public broker server)
   Matching: time-slot algorithm (no backend needed)
═══════════════════════════════════════════════ */

const SLOT_DURATION = 20000;   // 20-second matching window
const MAX_WAIT      = 18000;   // wait up to 18 s before giving up
const PEER_CFG = {
  host: '0.peerjs.com',
  port: 443,
  path: '/',
  secure: true,
  debug: 0,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:global.stun.twilio.com:3478' }
    ]
  }
};

/* ── DOM refs ── */
const screens = {
  landing:  document.getElementById('landing'),
  matching: document.getElementById('matching'),
  chat:     document.getElementById('chat')
};
const localPreview     = document.getElementById('localPreview');
const localVideo       = document.getElementById('localVideo');
const remoteVideo      = document.getElementById('remoteVideo');
const remotePlaceholder= document.getElementById('remotePlaceholder');
const timerBadge       = document.getElementById('timerBadge');
const noCamMsg         = document.getElementById('noCamMsg');
const camBadge         = document.getElementById('camBadge');
const onlineCountEl    = document.getElementById('onlineCount');
const toast            = document.getElementById('toast');

const btnStart  = document.getElementById('btnStart');
const btnCancel = document.getElementById('btnCancel');
const btnNext   = document.getElementById('btnNext');
const btnEnd    = document.getElementById('btnEnd');
const btnMic    = document.getElementById('btnMic');
const btnCam    = document.getElementById('btnCam');

/* ── State ── */
let localStream  = null;
let peer         = null;
let currentCall  = null;
let matchTimeout = null;
let chatTimer    = null;
let chatSeconds  = 0;
let micOn        = true;
let camOn        = true;
let slotId       = null;

/* ════════════════════════════════
   INIT: animated dots background
════════════════════════════════ */
(function spawnDots() {
  const bg = document.getElementById('dotsBg');
  for (let i = 0; i < 18; i++) {
    const d = document.createElement('div');
    const size = Math.random() * 6 + 3;
    d.className = 'dot-item';
    d.style.cssText = `
      width:${size}px; height:${size}px;
      left:${Math.random() * 100}%;
      bottom:-${size}px;
      animation-duration:${8 + Math.random() * 14}s;
      animation-delay:${Math.random() * 12}s;
      opacity:${Math.random() * .6 + .2};
    `;
    bg.appendChild(d);
  }
})();

/* ════════════════════════════════
   Simulated online count
════════════════════════════════ */
function updateOnlineCount() {
  const base = 3200;
  const variance = Math.floor(Math.random() * 800) - 400;
  onlineCountEl.textContent = (base + variance).toLocaleString('tr-TR');
}
updateOnlineCount();
setInterval(updateOnlineCount, 7000);

/* ════════════════════════════════
   SCREEN NAVIGATION
════════════════════════════════ */
function showScreen(name) {
  Object.entries(screens).forEach(([k, el]) => {
    el.classList.toggle('hidden', k !== name);
  });
}

/* ════════════════════════════════
   TOAST
════════════════════════════════ */
let toastTimer;
function showToast(msg, duration = 3000) {
  toast.textContent = msg;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), duration);
}

/* ════════════════════════════════
   MEDIA: get local stream
════════════════════════════════ */
async function getLocalStream() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      audio: true
    });
    localStream = stream;
    localPreview.srcObject = stream;
    localVideo.srcObject    = stream;
    noCamMsg.style.display  = 'none';
    camBadge.style.display  = 'flex';
    return true;
  } catch (e) {
    showToast('⚠ Kamera/mikrofon erişimi reddedildi.');
    return false;
  }
}

/* ════════════════════════════════
   PEER: create new PeerJS instance
════════════════════════════════ */
function createPeer(id = undefined) {
  return new Promise((resolve, reject) => {
    const p = id ? new Peer(id, PEER_CFG) : new Peer(PEER_CFG);
    p.on('open', () => resolve(p));
    p.on('error', reject);
    setTimeout(() => reject(new Error('peer_timeout')), 12000);
  });
}

/* ════════════════════════════════
   MATCHING ALGORITHM
   Uses time-slot IDs so two users
   who click at the same time will
   try the same slot peer ID.
════════════════════════════════ */
function getCurrentSlotId(offset = 0) {
  const slot = Math.floor((Date.now() + offset) / SLOT_DURATION);
  return `raza-slot-${slot}`;
}

async function startMatching() {
  if (!localStream) {
    const ok = await getLocalStream();
    if (!ok) return;
  }
  showScreen('matching');

  // Try current and next slot
  const slots = [
    getCurrentSlotId(0),
    getCurrentSlotId(SLOT_DURATION),
    getCurrentSlotId(-SLOT_DURATION)
  ];

  // Destroy old peer
  if (peer && !peer.destroyed) peer.destroy();
  peer = null;

  let connected = false;

  // Phase 1: try to connect AS CLIENT to existing hosts
  for (const sid of slots) {
    if (connected) break;
    try {
      peer = await createPeer();
      const call = peer.call(sid, localStream);
      const result = await waitForStream(call, 4000);
      if (result) {
        connected = true;
        slotId = sid;
        setupCall(call);
        break;
      } else {
        peer.destroy();
        peer = null;
      }
    } catch {
      if (peer && !peer.destroyed) peer.destroy();
      peer = null;
    }
  }

  if (connected) return;

  // Phase 2: register AS HOST under current slot ID
  slotId = getCurrentSlotId(0);
  try {
    peer = await createPeer(slotId);
    showToast('🔎 Bağlantı bekleniyor…');
  } catch (e) {
    // Slot taken by another host — use random ID and wait for calls
    peer = await createPeer();
  }

  peer.on('call', (call) => {
    if (connected) return;
    connected = true;
    clearTimeout(matchTimeout);
    call.answer(localStream);
    setupCall(call);
  });

  // Fallback: if no one connects within MAX_WAIT
  matchTimeout = setTimeout(() => {
    if (!connected) {
      showToast('Şu an kimse bulunamadı, tekrar deneniyor…');
      // retry
      if (peer && !peer.destroyed) peer.destroy();
      peer = null;
      startMatching();
    }
  }, MAX_WAIT);
}

/* Wait for a call to produce a remote stream */
function waitForStream(call, timeout) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { call.close(); resolve(false); }, timeout);
    call.on('stream', () => { clearTimeout(t); resolve(true); });
    call.on('error', () => { clearTimeout(t); resolve(false); });
  });
}

/* ════════════════════════════════
   CALL SETUP
════════════════════════════════ */
function setupCall(call) {
  currentCall = call;

  call.on('stream', (remoteStream) => {
    remoteVideo.srcObject = remoteStream;
    remotePlaceholder.style.display = 'none';
    showScreen('chat');
    startChatTimer();
    showToast('✓ Bağlandı!');
  });

  call.on('close', () => handleDisconnect());
  call.on('error', () => handleDisconnect());

  // Also listen on peer
  if (peer) {
    peer.on('disconnected', () => handleDisconnect());
  }
}

function handleDisconnect() {
  stopChatTimer();
  remoteVideo.srcObject    = null;
  remotePlaceholder.style.display = 'flex';
  showToast('🔌 Bağlantı kesildi.');
  setTimeout(() => showScreen('landing'), 1500);
}

/* ════════════════════════════════
   NEXT PERSON
════════════════════════════════ */
function nextPerson() {
  stopChatTimer();
  if (currentCall) { currentCall.close(); currentCall = null; }
  if (peer && !peer.destroyed) { peer.destroy(); peer = null; }
  remoteVideo.srcObject = null;
  remotePlaceholder.style.display = 'flex';
  startMatching();
}

/* ════════════════════════════════
   END CALL
════════════════════════════════ */
function endCall() {
  stopChatTimer();
  if (currentCall) { currentCall.close(); currentCall = null; }
  if (peer && !peer.destroyed) { peer.destroy(); peer = null; }
  clearTimeout(matchTimeout);
  remoteVideo.srcObject = null;
  remotePlaceholder.style.display = 'flex';
  showScreen('landing');
  showToast('Görüşme sonlandırıldı.');
}

/* ════════════════════════════════
   CHAT TIMER
════════════════════════════════ */
function startChatTimer() {
  chatSeconds = 0;
  updateTimerDisplay();
  clearInterval(chatTimer);
  chatTimer = setInterval(() => {
    chatSeconds++;
    updateTimerDisplay();
  }, 1000);
}

function stopChatTimer() {
  clearInterval(chatTimer);
  chatTimer = null;
  chatSeconds = 0;
  timerBadge.textContent = '00:00';
}

function updateTimerDisplay() {
  const m = String(Math.floor(chatSeconds / 60)).padStart(2, '0');
  const s = String(chatSeconds % 60).padStart(2, '0');
  timerBadge.textContent = `${m}:${s}`;
}

/* ════════════════════════════════
   MEDIA CONTROLS
════════════════════════════════ */
function toggleMic() {
  if (!localStream) return;
  micOn = !micOn;
  localStream.getAudioTracks().forEach(t => t.enabled = micOn);
  btnMic.classList.toggle('active', !micOn);
  showToast(micOn ? '🎙 Mikrofon açıldı' : '🔇 Mikrofon kapatıldı');
}

function toggleCam() {
  if (!localStream) return;
  camOn = !camOn;
  localStream.getVideoTracks().forEach(t => t.enabled = camOn);
  btnCam.classList.toggle('active', !camOn);
  showToast(camOn ? '📹 Kamera açıldı' : '🙈 Kamera kapatıldı');
}

/* ════════════════════════════════
   EVENT LISTENERS
════════════════════════════════ */
btnStart.addEventListener('click', async () => {
  if (!localStream) {
    const ok = await getLocalStream();
    if (!ok) return;
  }
  startMatching();
});

btnCancel.addEventListener('click', () => {
  clearTimeout(matchTimeout);
  if (peer && !peer.destroyed) peer.destroy();
  peer = null;
  showScreen('landing');
});

btnNext.addEventListener('click', nextPerson);
btnEnd.addEventListener('click',  endCall);
btnMic.addEventListener('click',  toggleMic);
btnCam.addEventListener('click',  toggleCam);

/* ════════════════════════════════
   AUTO INIT: request camera on load
════════════════════════════════ */
window.addEventListener('load', async () => {
  // Try to get camera silently so preview works
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    localStream = stream;
    localPreview.srcObject = stream;
    localVideo.srcObject   = stream;
    noCamMsg.style.display  = 'none';
    camBadge.style.display  = 'flex';
  } catch {
    // user hasn't granted yet — will prompt when they click Start
  }
});

/* ════════════════════════════════
   Keyboard shortcuts
════════════════════════════════ */
document.addEventListener('keydown', (e) => {
  if (screens.chat.classList.contains('hidden')) return;
  if (e.key === 'ArrowRight' || e.key === 'n') nextPerson();
  if (e.key === 'Escape')                        endCall();
  if (e.key === 'm')                             toggleMic();
  if (e.key === 'c')                             toggleCam();
});
