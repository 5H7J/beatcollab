/**
 * BeatCollab — Game Page Script
 */

if (!requireAuth()) throw new Error('Not authenticated');

const params  = new URLSearchParams(window.location.search);
const ROOM    = params.get('room') || '';
const BEAT    = params.get('beat') || 'hiphop';
const ROUND   = parseInt(params.get('round') || '1', 10);
let TOTAL_TIME = 60; // updated when round-started/room-joined arrives
let customBeatUrl = null; // set if host uploaded a custom beat

if (!ROOM) { window.location.href = '/lobby.html'; }

const user          = getUser();
const navRoom       = document.getElementById('nav-room-code');
const navUser       = document.getElementById('nav-username');
const timerNum      = document.getElementById('timer-num');
const timerCircle   = document.getElementById('timer-circle');
const recordBtn     = document.getElementById('record-btn');
const recordWrap    = document.getElementById('record-wrap');
const recordHint    = document.getElementById('record-hint');
const statusBanner  = document.getElementById('status-banner');
const submitArea    = document.getElementById('submit-area');
const submittedMsg  = document.getElementById('submitted-msg');
const previewPlayBtn = document.getElementById('preview-play-btn');
const previewFill   = document.getElementById('preview-fill');
const previewTime   = document.getElementById('preview-time');
const reRecordBtn   = document.getElementById('re-record-btn');
const submitBtn     = document.getElementById('submit-btn');
const playerList    = document.getElementById('player-list');
const roundNum      = document.getElementById('round-num');
const vizCanvas     = document.getElementById('viz-canvas');
const beatBadge     = document.getElementById('beat-badge');

navRoom.textContent = ROOM;
navUser.textContent = '🎤 ' + user.username;
if (roundNum) roundNum.textContent = `Round ${ROUND}`;

// ─── Beat Metadata ─────────────────────────────────────────────
const BEAT_META = {
  hiphop: { name: 'Hip-Hop', bpm: 95,  emoji: '🎤' },
  trap:   { name: 'Trap',    bpm: 140, emoji: '🔥' },
  lofi:   { name: 'Lo-Fi',  bpm: 85,  emoji: '☁️' },
};
const meta = BEAT_META[BEAT] || BEAT_META.hiphop;
beatBadge.textContent = `${meta.name} · ${meta.bpm} BPM`;

// ─── Web Audio Beat Engine ─────────────────────────────────────
const BEAT_PATTERNS = {
  hiphop: {
    kick:  [1,0,0,0, 0,0,0,0, 1,0,0,0, 0,0,0,0],
    snare: [0,0,0,0, 1,0,0,0, 0,0,0,0, 1,0,0,0],
    hihat: [1,0,1,0, 1,0,1,0, 1,0,1,0, 1,0,1,0],
  },
  trap: {
    kick:  [1,0,0,1, 0,0,0,0, 1,0,0,0, 0,1,0,0],
    snare: [0,0,0,0, 1,0,0,0, 0,0,0,0, 1,0,1,0],
    hihat: [1,1,1,1, 1,1,1,1, 1,1,1,1, 1,1,1,1],
  },
  lofi: {
    kick:  [1,0,0,0, 0,0,0,0, 1,0,0,0, 0,0,0,0],
    snare: [0,0,0,0, 1,0,0,0, 0,0,0,0, 1,0,0,0],
    hihat: [1,0,0,1, 0,0,1,0, 1,0,0,1, 0,0,1,0],
  },
};

class BeatEngine {
  constructor(beatType) {
    this.beatType = beatType;
    this.bpm = BEAT_META[beatType]?.bpm || 95;
    this.step = 0;
    this.running = false;
    this.nextTime = 0;
    this.lookahead = 25;
    this.scheduleAhead = 0.12;
    this.timer = null;
    this.pat = BEAT_PATTERNS[beatType] || BEAT_PATTERNS.hiphop;
    this.analyser = null;
    this.gainNode = null;
    this.ctx = null;
    this.onStep = null;
  }

  // Must be called from a user-gesture context
  init(existingCtx) {
    this.ctx = existingCtx || new (window.AudioContext || window.webkitAudioContext)();
    this.gainNode = this.ctx.createGain();
    this.gainNode.gain.value = 0.7;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.gainNode.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
  }

  start() {
    if (this.running || !this.ctx) return;
    this.running = true;
    this.step = 0;
    this.nextTime = this.ctx.currentTime + 0.05;
    this._schedule();
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }

  _stepDuration() { return (60 / this.bpm) / 4; }

  _schedule() {
    while (this.nextTime < this.ctx.currentTime + this.scheduleAhead) {
      this._playStep(this.step % 16, this.nextTime);
      if (this.onStep) this.onStep(this.step % 16, this.nextTime);
      this.nextTime += this._stepDuration();
      this.step++;
    }
    this.timer = setTimeout(() => { if (this.running) this._schedule(); }, this.lookahead);
  }

  _playStep(s, t) {
    if (this.pat.kick[s])  this._kick(t);
    if (this.pat.snare[s]) this._snare(t);
    if (this.pat.hihat[s]) this._hihat(t);
  }

  _kick(t) {
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.connect(g); g.connect(this.gainNode);
    osc.frequency.setValueAtTime(160, t);
    osc.frequency.exponentialRampToValueAtTime(0.001, t + 0.55);
    g.gain.setValueAtTime(1.2, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
    osc.start(t); osc.stop(t + 0.6);
  }

  _snare(t) {
    const dur = 0.18;
    const buf = this.ctx.createBuffer(1, this.ctx.sampleRate * dur, this.ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'bandpass'; filt.frequency.value = 3000; filt.Q.value = 0.5;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.7, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(filt); filt.connect(g); g.connect(this.gainNode);
    src.start(t); src.stop(t + dur);
  }

  _hihat(t) {
    const dur = 0.045;
    const buf = this.ctx.createBuffer(1, this.ctx.sampleRate * dur, this.ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const filt = this.ctx.createBiquadFilter();
    filt.type = 'highpass'; filt.frequency.value = 8000;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.35, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(filt); filt.connect(g); g.connect(this.gainNode);
    src.start(t);
  }
}

// ─── AudioContext — created on first user gesture ──────────────
let sharedAudioCtx = null;

function getAudioCtx() {
  if (!sharedAudioCtx) {
    sharedAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume();
  return sharedAudioCtx;
}

// ─── Canvas Visualizer ─────────────────────────────────────────
const ctx2d = vizCanvas.getContext('2d');
let beatEngine = null;
let micAnalyser = null;
let animFrame = null;

function resizeCanvas() {
  vizCanvas.width  = vizCanvas.parentElement.offsetWidth;
  vizCanvas.height = vizCanvas.parentElement.offsetHeight;
}
resizeCanvas();
window.addEventListener('resize', resizeCanvas);

// ─── Level Meter ───────────────────────────────────────────────
const levelCanvas  = document.getElementById('level-canvas');
const levelStatus  = document.getElementById('level-status');
const levelCtx     = levelCanvas.getContext('2d');
const LEVEL_BARS   = 20;
let   levelPeak    = 0;      // smoothed peak for peak-hold line
let   levelSmooth  = 0;      // smoothed RMS for bar fill

function resizeLevelCanvas() {
  levelCanvas.width  = levelCanvas.parentElement.offsetWidth;
  levelCanvas.height = levelCanvas.parentElement.offsetHeight || 56;
}
resizeLevelCanvas();
window.addEventListener('resize', resizeLevelCanvas);

function getLevelRMS() {
  if (!micAnalyser) return 0;
  const buf = new Uint8Array(micAnalyser.frequencyBinCount);
  micAnalyser.getByteFrequencyData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i];
  return sum / buf.length / 255; // 0–1
}

function drawLevelMeter() {
  const W = levelCanvas.width;
  const H = levelCanvas.height;
  levelCtx.clearRect(0, 0, W, H);

  const raw = getLevelRMS();
  // smooth: fast attack, slow decay
  levelSmooth = raw > levelSmooth
    ? levelSmooth + (raw - levelSmooth) * 0.55
    : levelSmooth * 0.88;
  levelPeak = Math.max(levelPeak * 0.97, levelSmooth);

  const filled = Math.round(levelSmooth * LEVEL_BARS);
  const peakBar = Math.min(Math.round(levelPeak * LEVEL_BARS), LEVEL_BARS - 1);

  const barW = Math.floor((W - (LEVEL_BARS - 1) * 3) / LEVEL_BARS);
  const barH = H - 2;

  for (let i = 0; i < LEVEL_BARS; i++) {
    const x = i * (barW + 3);
    const active = i < filled;
    // color gradient: cyan → purple → pink → orange at high levels
    const t = i / (LEVEL_BARS - 1);
    let color;
    if (!active) {
      color = 'rgba(124,58,237,0.15)';
    } else if (t < 0.5) {
      // cyan → purple
      const r = Math.round(103 + (124 - 103) * (t / 0.5));
      const g = Math.round(232 - (232 - 58) * (t / 0.5));
      const b = Math.round(249 - (249 - 237) * (t / 0.5));
      color = `rgb(${r},${g},${b})`;
    } else if (t < 0.8) {
      // purple → pink
      const tt = (t - 0.5) / 0.3;
      const r = Math.round(124 + (236 - 124) * tt);
      const g = Math.round(58 - (58 - 72) * tt);
      const b = Math.round(237 - (237 - 153) * tt);
      color = `rgb(${r},${g},${b})`;
    } else {
      // pink → orange
      const tt = (t - 0.8) / 0.2;
      const r = Math.round(236 + (249 - 236) * tt);
      const g = Math.round(72 + (115 - 72) * tt);
      const b = Math.round(153 - 153 * tt);
      color = `rgb(${r},${g},${b})`;
    }

    levelCtx.fillStyle = color;
    levelCtx.beginPath();
    levelCtx.roundRect(x, 1, barW, barH, 2);
    levelCtx.fill();

    // glow on active bars
    if (active) {
      levelCtx.shadowColor = color;
      levelCtx.shadowBlur  = 6;
      levelCtx.fillStyle   = color;
      levelCtx.beginPath();
      levelCtx.roundRect(x, 1, barW, barH, 2);
      levelCtx.fill();
      levelCtx.shadowBlur = 0;
    }
  }

  // peak-hold tick
  if (levelPeak > 0.05) {
    const px = peakBar * (barW + 3);
    const t2 = peakBar / (LEVEL_BARS - 1);
    levelCtx.fillStyle = t2 > 0.75 ? '#fb923c' : '#c084fc';
    levelCtx.fillRect(px, 0, barW, 2);
  }
}

// idle animation for level meter when mic is off
let levelIdlePhase = 0;
function drawLevelIdle() {
  const W = levelCanvas.width;
  const H = levelCanvas.height;
  levelCtx.clearRect(0, 0, W, H);
  levelIdlePhase += 0.04;
  const barW = Math.floor((W - (LEVEL_BARS - 1) * 3) / LEVEL_BARS);
  for (let i = 0; i < LEVEL_BARS; i++) {
    const x = i * (barW + 3);
    const h = (Math.sin(levelIdlePhase + i * 0.45) * 0.5 + 0.5) * (H * 0.25) + 2;
    levelCtx.fillStyle = 'rgba(124,58,237,0.18)';
    levelCtx.beginPath();
    levelCtx.roundRect(x, H - h, barW, h, 2);
    levelCtx.fill();
  }
}

function drawVisualizer() {
  animFrame = requestAnimationFrame(drawVisualizer);
  const W = vizCanvas.width, H = vizCanvas.height;
  ctx2d.clearRect(0, 0, W, H);

  const analyser = micAnalyser || beatEngine?.analyser;
  if (!analyser) { drawLevelIdle(); return; }

  const bufLen = analyser.frequencyBinCount;
  const data = new Uint8Array(bufLen);
  analyser.getByteFrequencyData(data);

  const bars = Math.min(bufLen, 80);
  const barW = (W / bars) - 1.5;

  for (let i = 0; i < bars; i++) {
    const barH = (data[i] / 255) * (H * 0.85);
    const x = i * (barW + 1.5);
    const y = H - barH;
    const grad = ctx2d.createLinearGradient(0, y, 0, H);
    const hue = 260 + (i / bars) * 80;
    grad.addColorStop(0, `hsl(${hue},80%,65%)`);
    grad.addColorStop(1, `hsl(${hue + 30},90%,45%)`);
    ctx2d.fillStyle = grad;
    const radius = Math.min(barW / 2, 4);
    ctx2d.beginPath();
    ctx2d.roundRect(x, y, barW, barH, [radius, radius, 0, 0]);
    ctx2d.fill();
  }

  drawLevelMeter();
}

// ─── Start Beat ────────────────────────────────────────────────
let customBeatAudio = null;

function startBeat(beatType, beatUrl, beatOffset) {
  if (beatEngine) { beatEngine.stop(); }
  if (customBeatAudio) { customBeatAudio.pause(); customBeatAudio = null; }
  if (animFrame) cancelAnimationFrame(animFrame);

  const offset = beatOffset || 0;

  if (beatUrl) {
    // Play uploaded beat file starting at the player's slot offset
    customBeatAudio = new Audio(assetUrl(beatUrl));
    customBeatAudio.loop = true;
    customBeatAudio.volume = 0.7;
    // Seek to the slot offset (wraps if beat is shorter)
    customBeatAudio.addEventListener('loadedmetadata', () => {
      const dur = customBeatAudio.duration;
      customBeatAudio.currentTime = dur > 0 ? offset % dur : 0;
      customBeatAudio.play().catch(() => {});
    }, { once: true });
    // If metadata already loaded
    if (customBeatAudio.readyState >= 1) {
      const dur = customBeatAudio.duration;
      customBeatAudio.currentTime = dur > 0 ? offset % dur : 0;
      customBeatAudio.play().catch(() => {});
    }
    drawVisualizer();
  } else {
    // Synthesized beat — start the sequencer at the right step for this offset
    beatEngine = new BeatEngine(beatType);
    beatEngine.init(getAudioCtx());
    // Calculate which step corresponds to the offset
    const bpm = BEAT_META[beatType]?.bpm || 95;
    const stepDur = (60 / bpm) / 4;
    const startStep = Math.round(offset / stepDur);
    beatEngine.step = startStep;
    beatEngine.start();
    drawVisualizer();
  }
}

// ─── Tap-to-start overlay ──────────────────────────────────────
// We show this overlay so the user gesture unlocks AudioContext
let audioUnlocked = false;

function showTapOverlay(onTap) {
  const overlay = document.createElement('div');
  overlay.id = 'tap-overlay';
  overlay.className = 'tap-overlay-game';
  overlay.innerHTML = `
    <div class="tap-overlay-bg"></div>
    <div class="tap-overlay-content">
      <div class="tap-overlay-icon">🎵</div>
      <div class="tap-overlay-eyebrow">Round Starting</div>
      <h2 class="tap-overlay-title">Beat is Ready!</h2>
      <p class="tap-overlay-sub">Tap anywhere to unlock audio and start</p>
      <button class="tap-overlay-btn">▶ &nbsp;Start Beat</button>
    </div>
  `;
  overlay.addEventListener('click', () => {
    overlay.classList.add('tap-overlay-exit');
    setTimeout(() => overlay.remove(), 400);
    audioUnlocked = true;
    onTap();
  });
  document.body.appendChild(overlay);
}

// ─── MediaRecorder ─────────────────────────────────────────────
let mediaRecorder = null;
let audioChunks   = [];
let audioBlob     = null;
let previewAudio  = null;
let previewAudioUrl = null;
let isRecording   = false;
let submitted     = false;
let roundActive   = false;
let micStream     = null;
let recordingTimer = null; // auto-stop after personal duration
let recordingTick  = null; // interval for live countdown display
let recordingElapsed = 0;

async function startRecording() {
  if (isRecording || !roundActive || submitted) return;
  try {
    // Restart beat from my slot offset so it's in sync with the recording
    startBeat(BEAT, customBeatUrl, myBeatOffset);
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        sampleRate: 48000,
        channelCount: 1,
      },
      video: false,
    });
    const actx = getAudioCtx();
    const micSrc = actx.createMediaStreamSource(micStream);
    micAnalyser = actx.createAnalyser();
    micAnalyser.fftSize = 256;
    micSrc.connect(micAnalyser);

    audioChunks = [];
    mediaRecorder = new MediaRecorder(micStream, getMediaRecorderOptions());
    mediaRecorder.ondataavailable = e => { if (e.data.size > 0) audioChunks.push(e.data); };
    mediaRecorder.onstop = handleRecordingStop;
    mediaRecorder.start(100);
    isRecording = true;
    recordingElapsed = 0;

    // Live countdown in the hint
    if (recordingTick) clearInterval(recordingTick);
    recordingTick = setInterval(() => {
      recordingElapsed++;
      const remaining = myRecordDuration - recordingElapsed;
      recordHint.textContent = `⏱ ${recordingElapsed}s / ${myRecordDuration}s${remaining > 0 ? ' — ' + remaining + 's left' : ' — time up!'}`;
    }, 1000);

    // Auto-stop after personal recording duration
    if (recordingTimer) clearTimeout(recordingTimer);
    recordingTimer = setTimeout(() => {
      if (isRecording) {
        stopRecording();
        showToast(`Time's up. ${myRecordDuration}s on the clock.`, 'info');
      }
    }, myRecordDuration * 1000);

    recordBtn.classList.add('recording');
    recordWrap.classList.add('recording');
    recordBtn.textContent = '⏹️';
    recordHint.textContent = `Recording... (max ${myRecordDuration}s) — tap to stop`;
    setStatus('🔴 &nbsp;Recording live. Drop your verse.', 'recording');
    if (levelStatus) { levelStatus.textContent = 'Live input'; levelStatus.classList.add('live'); }
  } catch (err) {
    showToast('Mic check failed: ' + err.message, 'error');
  }
}

function stopRecording() {
  if (!isRecording || !mediaRecorder) return;
  if (recordingTimer) { clearTimeout(recordingTimer); recordingTimer = null; }
  if (recordingTick)  { clearInterval(recordingTick);  recordingTick = null; }
  mediaRecorder.stop();
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  micAnalyser = null;
  isRecording = false;
  recordBtn.classList.remove('recording');
  recordWrap.classList.remove('recording');
  recordBtn.textContent = '🎙️';
  if (levelStatus) { levelStatus.textContent = 'Mic inactive'; levelStatus.classList.remove('live'); levelSmooth = 0; levelPeak = 0; }
}

function handleRecordingStop() {
  audioBlob = new Blob(audioChunks, { type: getMediaRecorderOptions().mimeType || 'audio/webm' });

  if (previewAudioUrl) {
    URL.revokeObjectURL(previewAudioUrl);
    previewAudioUrl = null;
  }

  previewAudioUrl = URL.createObjectURL(audioBlob);
  previewAudio = new Audio(previewAudioUrl);
  previewAudio.ontimeupdate = () => {
    if (!previewAudio.duration) return;
    const pct = (previewAudio.currentTime / previewAudio.duration) * 100;
    previewFill.style.width = pct + '%';
    previewTime.textContent = formatTime(previewAudio.currentTime);
  };
  previewAudio.onended = () => { previewPlayBtn.textContent = '▶'; };

  submitArea.style.display = 'flex';
  recordHint.textContent = 'Recording ready!';
  setStatus('✅ &nbsp;Playback ready. Lock it in.', 'ready');
}

previewPlayBtn.addEventListener('click', () => {
  if (!previewAudio) return;
  if (previewAudio.paused) { previewAudio.play(); previewPlayBtn.textContent = '⏸'; }
  else { previewAudio.pause(); previewPlayBtn.textContent = '▶'; }
});

document.getElementById('preview-progress-wrap').addEventListener('click', (e) => {
  if (!previewAudio?.duration) return;
  const rect = e.currentTarget.getBoundingClientRect();
  previewAudio.currentTime = ((e.clientX - rect.left) / rect.width) * previewAudio.duration;
});

reRecordBtn.addEventListener('click', () => {
  audioBlob = null;
  if (previewAudio) previewAudio.pause();
  previewAudio = null;
  if (previewAudioUrl) {
    URL.revokeObjectURL(previewAudioUrl);
    previewAudioUrl = null;
  }
  submitArea.style.display = 'none';
  recordHint.textContent = 'Tap to record again';
  setStatus('⏳ &nbsp;Hit record when you are ready.', 'waiting');
});

submitBtn.addEventListener('click', async () => {
  if (!audioBlob || submitted) return;
  submitBtn.disabled = true;
  submitBtn.textContent = 'Submitting...';

  try {
    const form = new FormData();
    form.append('audio', audioBlob, 'recording.webm');
    const res = await fetch(apiUrl('/api/audio/upload'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + getToken() },
      body: form,
    });
    if (!res.ok) throw new Error('Upload failed');
    const { url } = await res.json();
    socket.emit('submit-recording', { audioUrl: url });
    submitted = true;

    submitArea.style.display = 'none';
    submittedMsg.classList.remove('hidden');
    recordBtn.disabled = true;
    setStatus('🏆 &nbsp;Verse locked. Waiting on the room...', 'ready');
    showToast('Verse locked in! 🎉', 'success');
  } catch (err) {
    showToast('Submission failed: ' + err.message, 'error');
    submitBtn.disabled = false;
    submitBtn.textContent = '✓ Submit';
  }
});

// Record button — also unlocks AudioContext on first click
recordBtn.addEventListener('click', () => {
  if (!roundActive) return showToast('The round has not started yet!', 'error');
  if (submitted) return;
  // Ensure AudioContext is running (user gesture)
  getAudioCtx();
  if (isRecording) stopRecording();
  else startRecording();
});

// ─── Timer ─────────────────────────────────────────────────────
const DASH_TOTAL = 2 * Math.PI * 56;

function setTimer(seconds, total = 60) {
  timerNum.textContent = seconds;
  const pct = seconds / total;
  timerCircle.style.strokeDashoffset = DASH_TOTAL * (1 - pct);
  if (seconds <= 10) {
    timerNum.classList.add('timer-warn');
    if (seconds <= 5) timerCircle.style.stroke = '#ef4444';
  }
}

// ─── Player List ───────────────────────────────────────────────
function renderPlayers(players) {
  playerList.innerHTML = '';
  players.forEach(p => {
    const item = document.createElement('div');
    item.className = `player-item${p.submitted ? ' submitted' : ''}`;
    const av = makeAvatar(p.username, 'avatar-sm');
    const info = document.createElement('div');
    info.className = 'player-info';
    info.innerHTML = `<div class="player-name">${escHtml(p.username)}${isCurrentUser(p) ? ' <span style="color:var(--text-muted);font-size:0.75rem;">(you)</span>' : ''}</div>`;
    const badge = document.createElement('span');
    badge.className = 'player-badge ' + (p.submitted ? 'badge-ready' : 'badge-waiting');
    badge.innerHTML = p.submitted ? '✅ Done' : (p.isHost ? '👑' : '⏳');
    item.appendChild(av); item.appendChild(info); item.appendChild(badge);
    playerList.appendChild(item);
  });
}

// ─── Activate round UI ─────────────────────────────────────────
let myRole = 'verse';
let myRecordDuration = 15;
let myBeatOffset = 0; // seconds into the beat where my slot starts

function calcMyBeatOffset(players, me) {
  // Arrangement order: 1 bar intro, then verse1→chorus→verse2→chorus...
  // Keep the recording beat aligned with the same second-based arrangement as the final mix.

  const chorus = players.find(p => p.role === 'chorus');
  const verses = players.filter(p => p.role !== 'chorus')
    .sort((a, b) => (a.verseNum || 0) - (b.verseNum || 0));

  let cursor = 0;
  const slots = [];

  for (let i = 0; i < verses.length; i++) {
    const verseDuration = Math.max(0, verses[i].recordDuration || 15);
    slots.push({ userId: verses[i].userId, username: verses[i].username, startTime: cursor, duration: verseDuration });
    cursor += verseDuration;
    if (chorus) {
      const chorusDuration = Math.max(0, chorus.recordDuration || 20);
      slots.push({ userId: chorus.userId, username: chorus.username, startTime: cursor, duration: chorusDuration });
      cursor += chorusDuration;
    }
  }
  if (verses.length === 0 && chorus) {
    const chorusDuration = Math.max(0, chorus.recordDuration || 20);
    slots.push({ userId: chorus.userId, username: chorus.username, startTime: cursor, duration: chorusDuration });
  }

  const mySlot = slots.find(s => isCurrentUser(s) || s.username === me.username);
  return mySlot ? mySlot.startTime : 0;
}

function activateRound(beatType, round, timeLeft, players, totalTime, beatUrl, beatName) {
  roundActive = true;
  TOTAL_TIME = totalTime || timeLeft;
  customBeatUrl = assetUrl(beatUrl || null);
  if (roundNum) roundNum.textContent = `Round ${round}`;

  // Find my role
  const me = players.find(p => isCurrentUser(p));
  myRole = me?.role || 'verse';
  myRecordDuration = me?.recordDuration || 15;

  // Calculate where in the beat my slot starts
  myBeatOffset = calcMyBeatOffset(players, me || { userId: getUserId(), username: user.username });

  // Show role banner
  const roleLabel = myRole === 'chorus'
    ? `You're singing the <strong>CHORUS</strong> — ${myRecordDuration}s`
    : `You're singing <strong>VERSE ${me?.verseNum || ''}</strong> — ${myRecordDuration}s`;
  const roleBanner = document.getElementById('role-banner');
  const roleBannerText = document.getElementById('role-banner-text');
  const replayBtn = document.getElementById('replay-beat-btn');
  if (roleBanner) {
    roleBanner.style.display = 'flex';
    if (roleBannerText) roleBannerText.innerHTML = roleLabel;
    if (replayBtn) {
      replayBtn.style.display = '';
      replayBtn.onclick = () => startBeat(beatType, customBeatUrl, myBeatOffset);
    }
  }

  // Update badge and step sequencer visibility
  if (beatUrl) {
    const displayName = beatName || beatUrl.split('/').pop().replace(/\.[^.]+$/, '') || 'Custom Beat';
    beatBadge.textContent = displayName;
  } else {
    const m = BEAT_META[beatType] || BEAT_META.hiphop;
    beatBadge.textContent = `${m.name} · ${m.bpm} BPM`;
  }

  const doStart = () => {
    startBeat(beatType, customBeatUrl, myBeatOffset);
    setStatus('Beat is rolling. Tap record.', 'waiting');
  };

  setTimer(timeLeft, TOTAL_TIME);
  renderPlayers(players);
  recordBtn.disabled = false;

  if (audioUnlocked) {
    doStart();
  } else {
    setStatus('Tap the screen to drop in.', 'waiting');
    showTapOverlay(doStart);
  }
}

// ─── Socket.io ─────────────────────────────────────────────────
const socket = createSocket({ auth: { token: getToken() } });

socket.on('connect_error', (err) => {
  if (err.message.includes('token') || err.message.includes('auth')) { clearAuth(); window.location.href = '/'; }
  else showToast('Connection dropped: ' + err.message, 'error');
});
socket.on('error', ({ message }) => showToast('⚠️ ' + message, 'error'));

socket.on('connect', () => {
  socket.emit('join-room', { roomCode: ROOM });
  initChat(socket, ROOM);
});

socket.on('room-joined', ({ room }) => {
  renderPlayers(room.players);
  if (room.state === 'recording' && !roundActive) {
    activateRound(room.beatType, room.round, room.timeLeft, room.players, 60, room.customBeatUrl, room.customBeatName);
  } else if (room.state === 'results') {
    sessionStorage.setItem('bc_results', JSON.stringify({
      submissions: room.submissions || [],
      scores: room.scores || [],
      round: room.round,
      beatType: room.beatType || BEAT,
      customBeatUrl: room.customBeatUrl || null,
      customBeatName: room.customBeatName || null,
    }));
    window.location.href = `/results.html?room=${ROOM}&round=${room.round || ROUND}`;
  } else if (room.state === 'lobby') {
    window.location.href = '/lobby.html';
  }
});

socket.on('round-started', ({ beatType, customBeatUrl: beatUrl, customBeatName: beatName, round, timeLeft, totalTime, players }) => {
  activateRound(beatType, round, timeLeft, players, totalTime || timeLeft, beatUrl, beatName);
});

socket.on('time-update', ({ timeLeft }) => {
  setTimer(timeLeft);
  if (timeLeft <= 0 && isRecording) stopRecording();
});

socket.on('player-submitted', ({ players }) => {
  renderPlayers(players);
  const count = players.filter(p => p.submitted).length;
  showToast(`${count}/${players.length} verses locked in.`);
});

socket.on('round-ended', ({ submissions, scores, beatType: bt, customBeatUrl: beatUrl, customBeatName: beatName }) => {
  roundActive = false;
  if (beatEngine) beatEngine.stop();
  if (customBeatAudio) { customBeatAudio.pause(); customBeatAudio = null; }
  if (animFrame) cancelAnimationFrame(animFrame);  setStatus('⏱️ &nbsp;Round over. Loading the scoreboard...', 'ready');
  sessionStorage.setItem('bc_results', JSON.stringify({
    submissions,
    scores,
    round: ROUND,
    beatType: bt || BEAT,
    customBeatUrl: beatUrl || customBeatUrl || null,
    customBeatName: beatName || null,
  }));
  setTimeout(() => {
    window.location.href = `/results.html?room=${ROOM}&round=${ROUND}`;
  }, 1500);
});

// ─── Helpers ───────────────────────────────────────────────────
function setStatus(html, type) {
  statusBanner.innerHTML = html;
  statusBanner.className = 'status-banner status-' + type;
}

function formatTime(s) {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2,'0')}`;
}

function getSupportedMime() {
  const types = [
    'audio/webm;codecs=opus',
    'audio/ogg;codecs=opus',
    'audio/webm',
    'audio/ogg',
  ];
  return types.find(t => MediaRecorder.isTypeSupported(t)) || '';
}

function getMediaRecorderOptions() {
  const mime = getSupportedMime();
  const opts = { mimeType: mime };
  // Request higher bitrate for better quality
  if (mime.includes('opus')) opts.audioBitsPerSecond = 128000;
  return opts;
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

window.addEventListener('beforeunload', () => {
  if (previewAudio) previewAudio.pause();
  if (previewAudioUrl) {
    URL.revokeObjectURL(previewAudioUrl);
    previewAudioUrl = null;
  }
});

// ─── Init ──────────────────────────────────────────────────────
recordBtn.disabled = true;
setStatus('⏳ &nbsp;Waiting for the drop...', 'waiting');
timerCircle.style.strokeDasharray = DASH_TOTAL;
timerCircle.style.strokeDashoffset = 0;

// Idle visualizer (no audio, just animation)
(function idleViz() {
  if (!beatEngine) {
    animFrame = requestAnimationFrame(idleViz);
    const W = vizCanvas.width, H = vizCanvas.height;
    ctx2d.clearRect(0, 0, W, H);
    const bars = 60;
    const now = Date.now() / 1000;
    for (let i = 0; i < bars; i++) {
      const barH = (Math.sin(now * 1.5 + i * 0.4) * 0.3 + 0.35) * H * 0.5;
      const barW = (W / bars) - 2;
      const x = i * (barW + 2);
      const hue = 260 + (i / bars) * 80;
      ctx2d.fillStyle = `hsla(${hue},70%,60%,0.3)`;
      ctx2d.beginPath();
      ctx2d.roundRect(x, H - barH, barW, barH, [3, 3, 0, 0]);
      ctx2d.fill();
    }
    drawLevelIdle();
  }
})();
