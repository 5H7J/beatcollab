/**
 * BeatCollab — Game Page
 * ---------------------------------------------------------------
 * The server owns the round clock. This page renders that clock,
 * plays the beat from the player's slot and records a clean take.
 */
if (!requireAuth()) throw new Error('Not authenticated');

const AudioEngine = window.BeatCollabAudio;
const BEATS = AudioEngine.BEATS;

const params = new URLSearchParams(window.location.search);
const ROOM = (params.get('room') || '').toUpperCase();
const ROUND = parseInt(params.get('round') || '1', 10);

if (!ROOM) window.location.href = '/lobby.html';

const user = getUser();
const navRoom = document.getElementById('nav-room-code');
const navUser = document.getElementById('nav-username');
const timerNum = document.getElementById('timer-num');
const timerCircle = document.getElementById('timer-circle');
const recordBtn = document.getElementById('record-btn');
const recordWrap = document.getElementById('record-wrap');
const recordHint = document.getElementById('record-hint');
const statusBanner = document.getElementById('status-banner');
const submitArea = document.getElementById('submit-area');
const submittedMsg = document.getElementById('submitted-msg');
const previewPlayBtn = document.getElementById('preview-play-btn');
const previewFill = document.getElementById('preview-fill');
const previewTime = document.getElementById('preview-time');
const reRecordBtn = document.getElementById('re-record-btn');
const submitBtn = document.getElementById('submit-btn');
const playerList = document.getElementById('player-list');
const roundNum = document.getElementById('round-num');
const vizCanvas = document.getElementById('viz-canvas');
const beatBadge = document.getElementById('beat-badge');
const levelCanvas = document.getElementById('level-canvas');
const levelStatus = document.getElementById('level-status');
const roleBanner = document.getElementById('role-banner');
const roleBannerText = document.getElementById('role-banner-text');
const replayBtn = document.getElementById('replay-beat-btn');

navRoom.textContent = ROOM;
navUser.textContent = user.username;
if (roundNum) roundNum.textContent = `Round ${ROUND}`;

/* ── Constants ───────────────────────────────────────────────── */
const DASH_TOTAL = 2 * Math.PI * 56;
const BEAT_VOLUME = 0.7;
const MIN_RECORDING_MS = 600;

/* ── Shared state ────────────────────────────────────────────── */
const engine = new AudioEngine.BeatEngine();
engine.setVolume(BEAT_VOLUME);

let socket = null;
let roomState = null;
let roundInfo = null;
let roundActive = false;
let phase = 'waiting'; // waiting | armed | recording | reviewing | uploading | submitted | ended
let audioUnlocked = false;
let armed = false;
let submitted = false;
let myRole = 'verse';
let myVerseNum = 0;
let mySlotStart = 0;
let mySlotDuration = 0;

let mediaRecorder = null;
let micStream = null;
let micAnalyser = null;
let recordingChunks = [];
let recordingMime = '';
let audioBlob = null;
let autoSubmitOnStop = false;
let stoppingRecorder = false;
let recordStopTimer = null;
let recordStartedAt = 0;
let previewAudio = null;
let previewAudioUrl = null;

let serverOffsetMs = 0;
let hasServerOffset = false;

/* ── Server clock ────────────────────────────────────────────── */
function syncServerNow(serverNow) {
  if (!Number.isFinite(Number(serverNow))) return;
  const sample = Number(serverNow) - Date.now();
  if (!hasServerOffset) {
    serverOffsetMs = sample;
    hasServerOffset = true;
  } else {
    serverOffsetMs = (serverOffsetMs * 0.8) + (sample * 0.2);
  }
}

function serverNow() {
  return Date.now() + serverOffsetMs;
}

function remainingSeconds() {
  if (!roundInfo || !roundInfo.phaseEndsAt) return 0;
  return Math.max(0, (roundInfo.phaseEndsAt - serverNow()) / 1000);
}

/* ── UI helpers ──────────────────────────────────────────────── */
function setStatus(html, type = 'waiting') {
  statusBanner.innerHTML = html;
  statusBanner.className = 'status-banner status-' + type;
}

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function escHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function beatMeta(beatType) {
  return BEATS[beatType] || BEATS.hiphop;
}

const MIC_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <rect x="9" y="2.5" width="6" height="11" rx="3"></rect>
  <path d="M5.5 11a6.5 6.5 0 0 0 13 0"></path>
  <path d="M12 17.5V21"></path>
  <path d="M8.5 21h7"></path>
</svg>`;

const STOP_ICON = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
  <rect x="6.5" y="6.5" width="11" height="11" rx="2"></rect>
</svg>`;

function setRecordIcon(mode = 'mic') {
  recordBtn.innerHTML = mode === 'stop' ? STOP_ICON : MIC_ICON;
  recordBtn.setAttribute('aria-label', mode === 'stop' ? 'Stop recording' : 'Start recording');
  recordBtn.title = mode === 'stop' ? 'Stop recording' : 'Record';
}

/* ── Canvas / visualizer ─────────────────────────────────────── */
const vizCtx = vizCanvas.getContext('2d');
const levelCtx = levelCanvas.getContext('2d');
const LEVEL_BARS = 20;

let vizWidth = 0;
let vizHeight = 0;
let vizBars = 64;
let levelWidth = 0;
let levelHeight = 0;
let levelSmooth = 0;
let levelPeak = 0;
let levelIdlePhase = 0;
let freqData = null;
let timeData = null;
let lastFrameTime = 0;

function resizeCanvases() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  const vizParent = vizCanvas.parentElement;
  const vw = Math.max(1, vizParent.clientWidth);
  const vh = Math.max(1, vizParent.clientHeight);
  vizWidth = vw;
  vizHeight = vh;
  vizCanvas.width = Math.floor(vw * dpr);
  vizCanvas.height = Math.floor(vh * dpr);
  vizCanvas.style.width = vw + 'px';
  vizCanvas.style.height = vh + 'px';
  vizCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

  vizBars = Math.max(28, Math.min(72, Math.floor(vw / 9)));

  const lw = Math.max(1, levelCanvas.parentElement.clientWidth);
  const lh = Math.max(1, levelCanvas.parentElement.clientHeight || 36);
  levelWidth = lw;
  levelHeight = lh;
  levelCanvas.width = Math.floor(lw * dpr);
  levelCanvas.height = Math.floor(lh * dpr);
  levelCanvas.style.width = lw + 'px';
  levelCanvas.style.height = lh + 'px';
  levelCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

resizeCanvases();
if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(() => resizeCanvases());
  ro.observe(vizCanvas.parentElement);
  ro.observe(levelCanvas.parentElement);
} else {
  window.addEventListener('resize', resizeCanvases);
}

function activeAnalyser() {
  if (micAnalyser) return micAnalyser;
  if (engine.analyser) return engine.analyser;
  return null;
}

function drawVisualizer(now) {
  const W = vizWidth;
  const H = vizHeight;
  vizCtx.clearRect(0, 0, W, H);

  const analyser = activeAnalyser();
  if (!analyser) {
    drawIdleBars(now);
    drawIdleLevel();
    return;
  }

  if (!freqData || freqData.length !== analyser.frequencyBinCount) {
    freqData = new Uint8Array(analyser.frequencyBinCount);
  }
  analyser.getByteFrequencyData(freqData);

  const drawable = Math.min(freqData.length, 96);
  const step = Math.max(1, Math.floor(drawable / vizBars));
  const gap = 2;
  const barWidth = Math.max(2, (W - (vizBars - 1) * gap) / vizBars);
  const radius = Math.min(barWidth / 2, 3);

  for (let i = 0; i < vizBars; i++) {
    let sum = 0;
    const start = Math.floor(i * drawable / vizBars);
    const end = Math.max(start + 1, Math.floor((i + 1) * drawable / vizBars));
    for (let j = start; j < end; j++) sum += freqData[j] || 0;
    const value = sum / (end - start) / 255;
    const eased = Math.pow(value, 0.82);
    const barHeight = Math.max(2, eased * H * 0.92);
    const x = i * (barWidth + gap);
    const y = H - barHeight;

    vizCtx.fillStyle = `rgba(255, 91, 46, ${(0.35 + eased * 0.6).toFixed(3)})`;
    vizCtx.beginPath();
    vizCtx.roundRect(x, y, barWidth, barHeight, [radius, radius, 0, 0]);
    vizCtx.fill();
  }

  drawLevelMeter(analyser);
}

function drawIdleBars(now) {
  const W = vizWidth;
  const H = vizHeight;
  const gap = 2;
  const barWidth = Math.max(2, (W - (vizBars - 1) * gap) / vizBars);
  const t = now / 1000;

  for (let i = 0; i < vizBars; i++) {
    const wave = Math.sin(t * 1.35 + i * 0.22) * 0.5 + 0.5;
    const barHeight = Math.max(2, wave * H * 0.36);
    const x = i * (barWidth + gap);
    vizCtx.fillStyle = 'rgba(255, 91, 46, 0.14)';
    vizCtx.beginPath();
    vizCtx.roundRect(x, H - barHeight, barWidth, barHeight, [2, 2, 0, 0]);
    vizCtx.fill();
  }
}

function drawLevelMeter(analyser) {
  const W = levelWidth;
  const H = levelHeight;
  levelCtx.clearRect(0, 0, W, H);

  if (!timeData || timeData.length !== analyser.fftSize) {
    timeData = new Uint8Array(analyser.fftSize);
  }
  analyser.getByteTimeDomainData(timeData);

  let sum = 0;
  for (let i = 0; i < timeData.length; i++) {
    const v = (timeData[i] - 128) / 128;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / timeData.length);
  const boosted = Math.min(1, rms * 3.4);

  levelSmooth = boosted > levelSmooth
    ? levelSmooth + (boosted - levelSmooth) * 0.55
    : levelSmooth * 0.86;
  levelPeak = Math.max(levelPeak * 0.965, levelSmooth);

  const filled = Math.min(LEVEL_BARS, Math.round(levelSmooth * LEVEL_BARS));
  const barGap = 3;
  const barWidth = Math.max(2, (W - (LEVEL_BARS - 1) * barGap) / LEVEL_BARS);
  const barHeight = H - 2;

  for (let i = 0; i < LEVEL_BARS; i++) {
    const x = i * (barWidth + barGap);
    levelCtx.fillStyle = i < filled ? 'rgba(255, 91, 46, 0.9)' : 'rgba(242, 237, 228, 0.08)';
    levelCtx.beginPath();
    levelCtx.roundRect(x, 1, barWidth, barHeight, 2);
    levelCtx.fill();
  }

  if (levelPeak > 0.05) {
    const peakBar = Math.min(LEVEL_BARS - 1, Math.round(levelPeak * LEVEL_BARS));
    const px = peakBar * (barWidth + barGap);
    levelCtx.fillStyle = '#ff5b2e';
    levelCtx.fillRect(px, 0, barWidth, 2);
  }
}

function drawIdleLevel() {
  const W = levelWidth;
  const H = levelHeight;
  levelCtx.clearRect(0, 0, W, H);
  levelIdlePhase += 0.035;
  const barGap = 3;
  const barWidth = Math.max(2, (W - (LEVEL_BARS - 1) * barGap) / LEVEL_BARS);
  for (let i = 0; i < LEVEL_BARS; i++) {
    const x = i * (barWidth + barGap);
    const h = (Math.sin(levelIdlePhase + i * 0.5) * 0.5 + 0.5) * (H * 0.22) + 2;
    levelCtx.fillStyle = 'rgba(255, 91, 46, 0.14)';
    levelCtx.beginPath();
    levelCtx.roundRect(x, H - h, barWidth, h, 2);
    levelCtx.fill();
  }
}

/* ── Timer UI ────────────────────────────────────────────────── */
let lastShownSecond = -1;
let clockZeroHandled = false;

function updateClockUI(now) {
  if (!roundActive || !roundInfo) {
    if (lastShownSecond !== 0) {
      timerNum.textContent = '0';
      lastShownSecond = 0;
    }
    return;
  }

  const remaining = remainingSeconds();
  const seconds = Math.ceil(remaining);
  const total = Math.max(1, roundInfo.totalTime || 60);

  if (seconds !== lastShownSecond) {
    lastShownSecond = seconds;
    timerNum.textContent = String(seconds);
    timerNum.classList.toggle('timer-warn', seconds <= 10 && seconds > 0);
    timerCircle.style.stroke = '#ff5b2e';
  }

  const pct = Math.max(0, Math.min(1, remaining / total));
  timerCircle.style.strokeDashoffset = String(DASH_TOTAL * (1 - pct));

  if (remaining <= 0 && !clockZeroHandled) {
    clockZeroHandled = true;
    onRoundClockZero();
  }

  if (phase === 'recording') {
    const elapsed = Math.max(0, (performance.now() - recordStartedAt) / 1000);
    const left = Math.max(0, Math.ceil(mySlotDuration - elapsed));
    recordHint.textContent = `Recording... ${left}s left · tap to stop`;
  }

  // Keep the visualizer alive while the tab is visible.
  void now;
}

function onRoundClockZero() {
  if (phase === 'recording' || stoppingRecorder) {
    stopRecording({ autoSubmit: true, reason: 'clock' });
    setStatus('Time. Submitting your take...', 'recording');
  } else if (phase !== 'submitted' && phase !== 'ended') {
    recordBtn.disabled = true;
    if (!submitted) {
      setStatus('Time is up. Waiting for results...', 'ready');
    }
  }
}

/* ── Single render loop ──────────────────────────────────────── */
function frame(now) {
  window.requestAnimationFrame(frame);
  // Cap to ~60fps and skip heavy drawing while the tab is hidden.
  if (now - lastFrameTime < 13) return;
  lastFrameTime = now;
  if (document.hidden) return;

  drawVisualizer(now);
  updateClockUI(now);
}

window.requestAnimationFrame(frame);

/* ── Toast / audio unlock ────────────────────────────────────── */
async function unlockAudio() {
  try {
    await AudioEngine.unlockAudio();
    audioUnlocked = true;
    return true;
  } catch (err) {
    showToast('Audio could not start: ' + err.message, 'error');
    return false;
  }
}

/* ── Beat loading / playback ─────────────────────────────────── */
let beatLoadToken = 0;

async function ensureBeatLoaded() {
  if (!roundInfo) return false;
  const token = ++beatLoadToken;
  const url = roundInfo.customBeatUrl ? assetUrl(roundInfo.customBeatUrl) : null;
  try {
    await engine.load(roundInfo.beatType, url);
    return token === beatLoadToken;
  } catch (_) {
    if (token === beatLoadToken) {
      const fallback = beatMeta(roundInfo.beatType);
      beatBadge.textContent = `${fallback.name} · house beat`;
      showToast('Custom beat could not load — using the house beat.', 'error');
    }
    return false;
  }
}

async function startBeatPreview() {
  if (!roundActive || !audioUnlocked) return false;
  const loaded = await ensureBeatLoaded();
  if (!loaded && !roundInfo) return false;
  try {
    await engine.start(mySlotStart);
    return true;
  } catch (err) {
    console.warn('[game] beat start failed', err);
    return false;
  }
}

/* ── Tap overlay ─────────────────────────────────────────────── */
function showTapOverlay({ title, subtitle, button, onTap }) {
  const old = document.getElementById('tap-overlay');
  if (old) old.remove();

  const overlay = document.createElement('div');
  overlay.id = 'tap-overlay';
  overlay.className = 'tap-overlay-game';
  overlay.innerHTML = `
    <div class="tap-overlay-content">
      <div class="tap-overlay-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 18V5l10-2v13"></path>
          <circle cx="6" cy="18" r="3"></circle>
          <circle cx="16" cy="16" r="3"></circle>
        </svg>
      </div>
      <div class="tap-overlay-eyebrow">Round ${roundInfo?.round || ROUND}</div>
      <h2 class="tap-overlay-title">${escHtml(title)}</h2>
      <p class="tap-overlay-sub">${escHtml(subtitle)}</p>
      <button class="tap-overlay-btn" type="button">${escHtml(button)}</button>
    </div>
  `;

  const begin = async () => {
    if (overlay.dataset.started) return;
    overlay.dataset.started = '1';
    overlay.classList.add('tap-overlay-exit');
    window.setTimeout(() => overlay.remove(), 380);
    await unlockAudio();
    await onTap();
  };

  overlay.addEventListener('click', begin);
  document.body.appendChild(overlay);
}

/* ── Round activation ────────────────────────────────────────── */
function normalizeRound(payload) {
  const source = payload || {};
  const total = Number(source.totalTime || source.roundDuration || 60);
  const timeLeft = Number(source.timeLeft);
  let endsAt = Number(source.phaseEndsAt) || 0;
  if (!endsAt && Number.isFinite(timeLeft)) {
    endsAt = Date.now() + Math.max(0, timeLeft) * 1000;
  }
  return {
    round: Number(source.round || ROUND || 1),
    beatType: source.beatType || 'hiphop',
    customBeatUrl: source.customBeatUrl || null,
    customBeatName: source.customBeatName || null,
    totalTime: total,
    phaseEndsAt: endsAt,
    serverNow: Number(source.serverNow) || Date.now(),
    players: Array.isArray(source.players) ? source.players : [],
    timeline: Array.isArray(source.timeline) ? source.timeline : [],
  };
}

async function activateRound(payload, { rejoined = false } = {}) {
  if (!payload) return;

  const next = normalizeRound(payload);
  const alreadyActive = roundActive && roundInfo && roundInfo.round === next.round;

  if (alreadyActive) {
    roundInfo.players = next.players.length ? next.players : roundInfo.players;
    roundInfo.timeline = next.timeline.length ? next.timeline : roundInfo.timeline;
    roundInfo.phaseEndsAt = next.phaseEndsAt || roundInfo.phaseEndsAt;
    syncServerNow(next.serverNow);
    updateMySlot();
    renderPlayers();
    return;
  }

  // Stop anything left over from a previous round.
  cleanupRecorder();
  if (previewAudio) { previewAudio.pause(); previewAudio = null; }
  engine.stop();

  roundActive = true;
  armed = false;
  submitted = false;
  phase = 'waiting';
  audioBlob = null;
  autoSubmitOnStop = false;
  stoppingRecorder = false;
  clockZeroHandled = false;
  lastShownSecond = -1;
  submitArea.style.display = 'none';
  submittedMsg.classList.add('hidden');
  recordBtn.disabled = true;
  recordBtn.classList.remove('recording');
  recordWrap.classList.remove('recording');
  setRecordIcon('mic');
  recordHint.textContent = 'Tap to record';
  if (levelStatus) {
    levelStatus.textContent = 'Mic inactive';
    levelStatus.classList.remove('live');
  }

  roundInfo = next;
  syncServerNow(next.serverNow);
  roundNum.textContent = `Round ${roundInfo.round}`;

  updateMySlot();
  renderBeatBadge();
  renderPlayers();
  renderRoleBanner();
  setTimerFromClock();

  const me = getMe();
  submitted = !!(me && me.submitted);
  if (submitted) {
    phase = 'submitted';
    submitArea.style.display = 'none';
    submittedMsg.classList.remove('hidden');
    recordBtn.disabled = true;
    setStatus('You already dropped your take. Waiting on the room...', 'ready');
    return;
  }

  if (!mySlotDuration) {
    phase = 'waiting';
    recordBtn.disabled = true;
    setStatus('You joined after this round began. Spectating.', 'waiting');
    return;
  }

  if (rejoined) {
    showToast('Reconnected to the round.', 'info');
  }

  if (audioUnlocked) {
    await armRound();
  } else {
    setStatus('Tap the screen to unlock audio.', 'waiting');
    showTapOverlay({
      title: 'Your beat is ready',
      subtitle: `${roleShortLabel()} — tap to unlock audio and start`,
      button: 'Start beat',
      onTap: armRound,
    });
  }
}

function getMe() {
  if (!roundInfo) return null;
  return roundInfo.players.find(p => isCurrentUser(p)) || null;
}

function updateMySlot() {
  const me = getMe();
  if (!me) {
    myRole = 'verse';
    myVerseNum = 0;
    mySlotStart = 0;
    mySlotDuration = 0;
    return;
  }
  myRole = me.role || 'verse';
  myVerseNum = me.verseNum || 0;
  mySlotStart = Number(me.slotStart || 0);
  mySlotDuration = Number(me.slotDuration || me.recordDuration || 0);
}

function roleShortLabel() {
  if (!mySlotDuration) return 'Spectator';
  if (myRole === 'chorus') {
    return roundInfo && roundInfo.players.length <= 1 ? `Full track · ${mySlotDuration}s` : `Chorus · ${mySlotDuration}s`;
  }
  return `Verse ${myVerseNum} · ${mySlotDuration}s`;
}

function renderRoleBanner() {
  if (!roleBanner) return;
  if (!roundInfo) {
    roleBanner.style.display = 'none';
    return;
  }

  roleBanner.style.display = 'flex';
  const slotHint = mySlotDuration ? ` — <span class="you">${mySlotDuration}s</span>` : '';
  const roleLine = myRole === 'chorus'
    ? (roundInfo.players.length <= 1 ? 'You are on the <strong>FULL TRACK</strong>' : 'You are on the <strong>CHORUS</strong>')
    : `You are on <strong>VERSE ${myVerseNum}</strong>`;
  roleBannerText.innerHTML = `${roleLine}${slotHint}`;

  if (replayBtn) {
    replayBtn.style.display = mySlotDuration ? '' : 'none';
    replayBtn.disabled = !armed;
    replayBtn.onclick = () => {
      if (!armed || !audioUnlocked) return;
      startBeatPreview();
    };
  }
}

function renderBeatBadge() {
  if (!roundInfo) return;
  if (roundInfo.customBeatUrl) {
    const raw = roundInfo.customBeatName || roundInfo.customBeatUrl.split('/').pop().replace(/\.[^.]+$/, '');
    beatBadge.textContent = raw || 'Custom Beat';
  } else {
    const meta = beatMeta(roundInfo.beatType);
    beatBadge.textContent = `${meta.name} · ${meta.bpm} BPM`;
  }
}

async function armRound() {
  if (!roundActive || armed || submitted || !mySlotDuration) return;
  armed = true;
  phase = 'armed';
  setStatus('Loading your beat...', 'waiting');
  recordBtn.disabled = true;

  await ensureBeatLoaded();
  if (!roundActive) return;

  const started = await startBeatPreview();
  if (!roundActive) return;

  if (!started) {
    setStatus('Audio could not start. Tap Record to retry.', 'waiting');
  } else {
    setStatus('Beat is rolling. Hit record when you are ready.', 'waiting');
  }
  recordBtn.disabled = false;
  renderRoleBanner();
}

/* ── Player list ─────────────────────────────────────────────── */
function renderPlayers() {
  if (!playerList) return;
  const players = roundInfo?.players?.length
    ? roundInfo.players
    : (roomState?.players || []);

  playerList.innerHTML = '';
  players.forEach(p => {
    const item = document.createElement('div');
    item.className = 'player-item' + (p.submitted ? ' submitted' : '') + (p.connected === false ? ' disconnected' : '');

    const avatar = makeAvatar(p.username, 'avatar-sm');
    const info = document.createElement('div');
    info.className = 'player-info';

    let role = '';
    if (p.role === 'chorus') role = 'Chorus';
    else if (p.role === 'verse') role = `Verse ${p.verseNum || ''}`;

    info.innerHTML = `
      <div class="player-name">${escHtml(p.username)}${isCurrentUser(p) ? ' <span class="you">(you)</span>' : ''}</div>
      <div class="player-role">${role || (p.isHost ? 'Host' : '')}</div>
    `;

    const badge = document.createElement('span');
    if (p.connected === false) {
      badge.className = 'player-badge badge-waiting';
      badge.textContent = 'Away';
    } else if (p.submitted) {
      badge.className = 'player-badge badge-ready';
      badge.textContent = 'Ready';
    } else if (p.isHost) {
      badge.className = 'player-badge badge-host';
      badge.textContent = 'Host';
    } else {
      badge.className = 'player-badge badge-waiting';
      badge.textContent = 'Player';
    }

    item.appendChild(avatar);
    item.appendChild(info);
    item.appendChild(badge);
    playerList.appendChild(item);
  });
}

/* ── Timer helpers ───────────────────────────────────────────── */
function setTimerFromClock() {
  const remaining = Math.max(0, Math.ceil(remainingSeconds()));
  lastShownSecond = -1;
  timerNum.textContent = String(remaining);
  timerNum.classList.toggle('timer-warn', remaining <= 10 && remaining > 0);
  timerCircle.style.strokeDasharray = String(DASH_TOTAL);
  const total = Math.max(1, roundInfo?.totalTime || 60);
  timerCircle.style.strokeDashoffset = String(DASH_TOTAL * (1 - Math.min(1, remaining / total)));
  timerCircle.style.stroke = '#ff5b2e';
}

/* ── Recording ───────────────────────────────────────────────── */
function supportedMimeTypes() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
    'audio/ogg',
  ];
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return candidates;
  }
  return candidates.filter(type => {
    try { return MediaRecorder.isTypeSupported(type); } catch (_) { return false; }
  });
}

function pickMimeType() {
  const supported = supportedMimeTypes();
  if (supported.length) return supported[0];
  return '';
}

function extensionForMime(mime) {
  if (/mp4/i.test(mime)) return 'm4a';
  if (/ogg/i.test(mime)) return 'ogg';
  return 'webm';
}

function buildRecorderOptions() {
  const mimeType = pickMimeType();
  recordingMime = mimeType || 'audio/webm';
  const options = {};
  if (mimeType) options.mimeType = mimeType;
  if (/opus/i.test(mimeType)) options.audioBitsPerSecond = 128000;
  return options;
}

async function startRecording() {
  if (!roundActive || submitted || phase === 'recording' || phase === 'starting' || stoppingRecorder) return;
  if (!mySlotDuration) return;
  if (remainingSeconds() < 1.2) {
    showToast('There is not enough time left to record.', 'error');
    return;
  }

  phase = 'starting';
  recordBtn.disabled = true;

  await unlockAudio();
  if (!roundActive) { phase = 'waiting'; resetRecordingUI(); return; }

  await ensureBeatLoaded();
  if (!roundActive) { phase = 'waiting'; resetRecordingUI(); return; }

  // Fresh beat + fresh take, always starting at this player's slot.
  try { await engine.start(mySlotStart); } catch (_) { /* beat is optional */ }

  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Microphone access is not supported in this browser');
    }
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
        sampleRate: 48000,
      },
      video: false,
    });

    if (!roundActive || remainingSeconds() <= 0.4) {
      cleanupMic();
      resetRecordingUI();
      phase = armed ? 'armed' : 'waiting';
      return;
    }

    const ctx = AudioEngine.getAudioContext();
    const source = ctx.createMediaStreamSource(micStream);
    micAnalyser = ctx.createAnalyser();
    micAnalyser.fftSize = 512;
    micAnalyser.smoothingTimeConstant = 0.75;
    source.connect(micAnalyser);

    recordingChunks = [];
    const options = buildRecorderOptions();
    mediaRecorder = new MediaRecorder(micStream, options);
    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) recordingChunks.push(event.data);
    };
    mediaRecorder.onstop = handleRecorderStop;
    mediaRecorder.onerror = (event) => {
      console.error('[game] recorder error', event.error || event);
      showToast('Recording error. Try again.', 'error');
      cleanupRecorder();
      resetRecordingUI();
      phase = armed ? 'armed' : 'waiting';
    };

    mediaRecorder.start(200);
    recordStartedAt = performance.now();
    phase = 'recording';
    autoSubmitOnStop = false;
    stoppingRecorder = false;

    const maxSeconds = Math.max(0.8, Math.min(mySlotDuration, remainingSeconds() - 0.8));
    if (recordStopTimer) clearTimeout(recordStopTimer);
    recordStopTimer = window.setTimeout(() => {
      stopRecording({ autoSubmit: true, reason: 'slot' });
    }, maxSeconds * 1000);

    recordBtn.disabled = false;
    recordBtn.classList.add('recording');
    recordWrap.classList.add('recording');
    setRecordIcon('stop');
    setStatus('Recording live. Drop your take.', 'recording');
    if (levelStatus) {
      levelStatus.textContent = 'Live input';
      levelStatus.classList.add('live');
    }
  } catch (err) {
    console.error('[game] mic failed', err);
    showToast('Mic check failed: ' + err.message, 'error');
    cleanupMic();
    resetRecordingUI();
    phase = armed ? 'armed' : 'waiting';
  }
}

function stopRecording({ autoSubmit = false, reason = 'manual' } = {}) {
  if (phase !== 'recording' || !mediaRecorder || stoppingRecorder) return;
  stoppingRecorder = true;
  autoSubmitOnStop = !!autoSubmit;

  if (recordStopTimer) {
    clearTimeout(recordStopTimer);
    recordStopTimer = null;
  }

  recordBtn.disabled = true;
  recordBtn.classList.remove('recording');
  recordWrap.classList.remove('recording');
  setRecordIcon('mic');
  recordHint.textContent = 'Finishing your take...';

  if (reason === 'clock') {
    setStatus('Time. Finishing your take...', 'recording');
  } else if (reason === 'slot') {
    setStatus('Take complete. Locking it in...', 'ready');
  } else {
    setStatus('Finishing your take...', 'waiting');
  }

  try {
    mediaRecorder.stop();
  } catch (err) {
    console.warn('[game] recorder stop failed', err);
    cleanupRecorder();
    resetRecordingUI();
    phase = 'armed';
  }
}

function handleRecorderStop() {
  const chunks = recordingChunks.slice();
  recordingChunks = [];

  // Stop the mic only after the recorder has flushed its final data.
  cleanupMic();

  if (!chunks.length) {
    showToast('No audio was captured. Try again.', 'error');
    cleanupRecorder();
    resetRecordingUI();
    phase = 'armed';
    return;
  }

  const blob = new Blob(chunks, { type: recordingMime || 'audio/webm' });
  if (blob.size < MIN_RECORDING_MS) {
    showToast('That take was too short. Record at least a second.', 'error');
    cleanupRecorder();
    resetRecordingUI();
    phase = 'armed';
    return;
  }

  audioBlob = blob;
  stoppingRecorder = false;
  phase = 'reviewing';
  buildPreview();

  if (autoSubmitOnStop) {
    autoSubmitOnStop = false;
    submitRecording({ auto: true });
  } else {
    submitArea.style.display = 'flex';
    submittedMsg.classList.add('hidden');
    recordBtn.disabled = false;
    recordHint.textContent = 'Take ready — preview it or send it.';
    setStatus('Take ready. Preview it and lock it in.', 'ready');
  }
}

function buildPreview() {
  if (previewAudioUrl) {
    URL.revokeObjectURL(previewAudioUrl);
    previewAudioUrl = null;
  }
  if (!audioBlob) return;

  previewAudioUrl = URL.createObjectURL(audioBlob);
  previewAudio = new Audio(previewAudioUrl);
  previewAudio.ontimeupdate = () => {
    if (!previewAudio || !previewAudio.duration) return;
    const pct = (previewAudio.currentTime / previewAudio.duration) * 100;
    previewFill.style.width = pct + '%';
    previewTime.textContent = formatTime(previewAudio.currentTime);
  };
  previewAudio.onended = () => {
    setPlayIcon(previewPlayBtn, false);
    if (previewFill) previewFill.style.width = '0%';
    if (previewTime) previewTime.textContent = '0:00';
  };
  previewFill.style.width = '0%';
  previewTime.textContent = '0:00';
  setPlayIcon(previewPlayBtn, false);
}

function resetRecordingUI() {
  stoppingRecorder = false;
  recordBtn.disabled = false;
  recordBtn.classList.remove('recording');
  recordWrap.classList.remove('recording');
  setRecordIcon('mic');
  recordHint.textContent = 'Tap to record';
  if (levelStatus) {
    levelStatus.textContent = 'Mic inactive';
    levelStatus.classList.remove('live');
  }
  levelSmooth = 0;
  levelPeak = 0;
}

function cleanupMic() {
  if (micStream) {
    micStream.getTracks().forEach(track => {
      try { track.stop(); } catch (_) { /* ignore */ }
    });
    micStream = null;
  }
  micAnalyser = null;
  if (levelStatus) {
    levelStatus.textContent = 'Mic inactive';
    levelStatus.classList.remove('live');
  }
  levelSmooth = 0;
  levelPeak = 0;
}

function cleanupRecorder() {
  if (recordStopTimer) {
    clearTimeout(recordStopTimer);
    recordStopTimer = null;
  }
  if (mediaRecorder) {
    try { mediaRecorder.onstop = null; } catch (_) { /* ignore */ }
    if (mediaRecorder.state !== 'inactive') {
      try { mediaRecorder.stop(); } catch (_) { /* ignore */ }
    }
    mediaRecorder = null;
  }
  cleanupMic();
  recordingChunks = [];
  stoppingRecorder = false;
}

/* ── Submit ──────────────────────────────────────────────────── */
async function uploadBlob(blob) {
  const form = new FormData();
  const extension = extensionForMime(recordingMime);
  form.append('audio', blob, `recording.${extension}`);

  const res = await fetch(apiUrl('/api/audio/upload'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + getToken() },
    body: form,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || 'Upload failed');
  }
  const data = await res.json();
  if (!data.url) throw new Error('Upload did not return a file');
  return data.url;
}

function emitSubmission(url) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.off('submission-accepted', onAccepted);
      reject(new Error('Server did not confirm the submission'));
    }, 12000);

    function onAccepted(payload) {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      socket.off('submission-accepted', onAccepted);
      resolve(payload);
    }

    socket.on('submission-accepted', onAccepted);
    socket.emit('submit-recording', { audioUrl: url });
  });
}

async function submitRecording({ auto = false } = {}) {
  if (!audioBlob || submitted || phase === 'uploading') return;

  phase = 'uploading';
  recordBtn.disabled = true;
  submitBtn.disabled = true;
  submitBtn.textContent = auto ? 'Locking in...' : 'Submitting...';
  setStatus('Uploading your take...', 'waiting');

  try {
    const url = await uploadBlob(audioBlob);
    await emitSubmission(url);
    submitted = true;
    phase = 'submitted';
    submitArea.style.display = 'none';
    submittedMsg.classList.remove('hidden');
    recordBtn.disabled = true;
    setStatus('Take locked. Waiting on the room...', 'ready');
    showToast(auto ? 'Take auto-locked.' : 'Take locked in.', 'success');
    if (previewAudio) previewAudio.pause();
    setPlayIcon(previewPlayBtn, false);
  } catch (err) {
    console.error('[game] submit failed', err);
    showToast('Submission failed: ' + err.message, 'error');
    phase = 'reviewing';
    submitBtn.disabled = false;
    submitBtn.textContent = 'Submit take';
    recordBtn.disabled = false;
    submitArea.style.display = 'flex';
    setStatus('Upload failed. Try submitting again.', 'waiting');
  }
}

/* ── Event wiring ────────────────────────────────────────────── */
recordBtn.addEventListener('click', () => {
  if (!roundActive) return showToast('The round has not started yet.', 'error');
  if (submitted) return;
  if (phase === 'recording') {
    stopRecording({ autoSubmit: false, reason: 'manual' });
  } else {
    startRecording();
  }
});

previewPlayBtn.addEventListener('click', () => {
  if (!previewAudio) return;
  if (previewAudio.paused) {
    previewAudio.play().then(() => {
      setPlayIcon(previewPlayBtn, true);
    }).catch(() => {});
  } else {
    previewAudio.pause();
    setPlayIcon(previewPlayBtn, false);
  }
});

document.getElementById('preview-progress-wrap').addEventListener('click', (event) => {
  if (!previewAudio || !previewAudio.duration) return;
  const rect = event.currentTarget.getBoundingClientRect();
  previewAudio.currentTime = ((event.clientX - rect.left) / rect.width) * previewAudio.duration;
});

reRecordBtn.addEventListener('click', () => {
  if (submitted || phase === 'uploading') return;
  audioBlob = null;
  if (previewAudio) previewAudio.pause();
  previewAudio = null;
  if (previewAudioUrl) {
    URL.revokeObjectURL(previewAudioUrl);
    previewAudioUrl = null;
  }
  submitArea.style.display = 'none';
  phase = armed ? 'armed' : 'waiting';
  resetRecordingUI();
  setStatus('Hit record when you are ready.', 'waiting');
});

submitBtn.addEventListener('click', () => submitRecording({ auto: false }));

/* ── Socket ──────────────────────────────────────────────────── */
socket = createSocket({ auth: { token: getToken() } });

socket.on('connect', () => {
  socket.emit('join-room', { roomCode: ROOM });
  initChat(socket, ROOM);
});

socket.on('connect_error', (err) => {
  if (err.message.includes('token') || err.message.includes('auth')) {
    clearAuth();
    window.location.href = '/';
  } else {
    showToast('Connection dropped: ' + err.message, 'error');
  }
});

socket.on('error', ({ message }) => showToast(message, 'error'));

socket.on('room-joined', ({ room, rejoined }) => {
  if (!room) return;
  roomState = room;

  if (room.state === 'recording') {
    activateRound(room, { rejoined: !!rejoined });
  } else if (room.state === 'results') {
    archiveResults(room);
    window.location.href = `/results.html?room=${ROOM}&round=${room.round || ROUND}`;
  } else if (room.state === 'lobby') {
    window.location.href = '/lobby.html';
  }
});

socket.on('room-state', ({ room }) => {
  if (!room) return;
  roomState = room;
  if (room.state === 'recording') {
    if (roundInfo) {
      roundInfo.players = room.players || roundInfo.players;
      roundInfo.timeline = room.timeline || roundInfo.timeline;
      if (room.phaseEndsAt) roundInfo.phaseEndsAt = room.phaseEndsAt;
      syncServerNow(room.serverNow);
      updateMySlot();
      renderPlayers();
      renderRoleBanner();
    } else {
      activateRound(room);
    }
  } else if (room.state === 'results') {
    archiveResults(room);
    window.location.href = `/results.html?room=${ROOM}&round=${room.round || ROUND}`;
  }
});

socket.on('round-started', (payload) => {
  if (!payload) return;
  if (!roundActive || !roundInfo || payload.round !== roundInfo.round) {
    activateRound(payload);
  } else {
    roundInfo.players = payload.players?.length ? payload.players : roundInfo.players;
    roundInfo.phaseEndsAt = payload.phaseEndsAt || roundInfo.phaseEndsAt;
    syncServerNow(payload.serverNow);
    updateMySlot();
    renderPlayers();
  }
});

socket.on('time-update', ({ timeLeft, phaseEndsAt, serverNow }) => {
  if (!roundInfo) return;
  syncServerNow(serverNow);
  if (phaseEndsAt) roundInfo.phaseEndsAt = phaseEndsAt;
  if (!roundActive) return;

  if (timeLeft <= 0 && (phase === 'recording' || stoppingRecorder) && !clockZeroHandled) {
    clockZeroHandled = true;
    stopRecording({ autoSubmit: true, reason: 'clock' });
  }
});

socket.on('player-joined', ({ room }) => {
  if (!room) return;
  roomState = room;
  if (roundInfo) {
    roundInfo.players = room.players || roundInfo.players;
  }
  renderPlayers();
  const newest = room.players?.[room.players.length - 1];
  if (newest) showToast(newest.username + ' joined the room.');
});

socket.on('player-left', ({ room }) => {
  if (!room) {
    window.location.href = '/lobby.html';
    return;
  }
  roomState = room;
  if (roundInfo) {
    roundInfo.players = room.players || roundInfo.players;
  }
  renderPlayers();
  showToast('A player left the room.');
});

socket.on('player-submitted', ({ room, players }) => {
  if (room) {
    roomState = room;
    if (roundInfo) roundInfo.players = room.players || roundInfo.players;
  } else if (players && roundInfo) {
    roundInfo.players = players;
  }
  renderPlayers();
  const list = roundInfo?.players || players || [];
  const count = list.filter(p => p.submitted).length;
  showToast(`${count}/${list.length} takes locked in.`);
});

socket.on('round-ended', (payload) => {
  if (!payload) return;
  roundActive = false;
  phase = 'ended';
  clockZeroHandled = true;
  engine.stop();
  cleanupRecorder();
  if (previewAudio) previewAudio.pause();
  recordBtn.disabled = true;
  setStatus('Round over. Loading the scoreboard...', 'ready');
  archiveResults(payload);
  window.setTimeout(() => {
    window.location.href = `/results.html?room=${ROOM}&round=${payload.round || ROUND}`;
  }, 700);
});

function archiveResults(payload) {
  try {
    sessionStorage.setItem('bc_results', JSON.stringify({
      submissions: payload.submissions || [],
      scores: payload.scores || [],
      beatType: payload.beatType || roundInfo?.beatType || 'hiphop',
      customBeatUrl: payload.customBeatUrl || roundInfo?.customBeatUrl || null,
      customBeatName: payload.customBeatName || roundInfo?.customBeatName || null,
      round: payload.round || roundInfo?.round || ROUND,
      timeline: payload.timeline || roundInfo?.timeline || [],
      export: payload.export || null,
    }));
  } catch (_) { /* storage can be unavailable */ }
}

/* ── Visibility / lifecycle ──────────────────────────────────── */
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && socket && socket.connected) {
    socket.emit('request-room-state');
  }
});

window.addEventListener('beforeunload', () => {
  if (previewAudio) previewAudio.pause();
  if (previewAudioUrl) URL.revokeObjectURL(previewAudioUrl);
  cleanupRecorder();
  engine.destroy();
});

/* ── Init ────────────────────────────────────────────────────── */
recordBtn.disabled = true;
setStatus('Waiting for the drop...', 'waiting');
timerCircle.style.strokeDasharray = String(DASH_TOTAL);
timerCircle.style.strokeDashoffset = String(DASH_TOTAL);
timerNum.textContent = '0';
if (roleBanner) roleBanner.style.display = 'none';
