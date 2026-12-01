/**
 * BeatCollab — Results Page
 * ---------------------------------------------------------------
 * Renders the round results, plays a slot-accurate final mix, handles
 * voting and lets the host run the next round without rebuilding the room.
 */
if (!requireAuth()) throw new Error('Not authenticated');

const AudioEngine = window.BeatCollabAudio;

// ─── URL Params ────────────────────────────────────────────────
const params = new URLSearchParams(window.location.search);
const ROOM = (params.get('room') || '').toUpperCase();
if (!ROOM) window.location.href = '/lobby.html';

// ─── DOM Refs ──────────────────────────────────────────────────
const user = getUser();
const navRoom = document.getElementById('nav-room-code');
const navUsername = document.getElementById('nav-username');
const grid = document.getElementById('submissions-grid');
const leaderboard = document.getElementById('leaderboard');
const winnerBox = document.getElementById('winner-box');
const winnerName = document.getElementById('winner-name');
const winnerContent = document.getElementById('winner-content');
const winnerDownloadState = document.getElementById('winner-download-state');
const hostControls = document.getElementById('host-controls');
const guestControls = document.getElementById('guest-controls');
const leaveBtn = document.getElementById('leave-btn');
const guestLeaveBtn = document.getElementById('guest-leave-btn');
const nextRoundBtn = document.getElementById('next-round-btn');

navRoom.textContent = ROOM;
navUsername.textContent = user.username;

// ─── State ─────────────────────────────────────────────────────
let socket = null;
let isHost = false;
let submissions = [];
let scores = [];
let myVotes = {};
let storedBeatType = 'hiphop';
let storedCustomBeatUrl = null;
let storedCustomBeatName = null;
let roundNumber = parseInt(params.get('round') || '1', 10);
let exportState = { status: 'idle', url: null, error: null };
let exportTaskStarted = false;
let userHasInteracted = false;

let renderedBuffer = null;
let mixToken = 0;
let mixSignature = '';
let mixBusy = false;
let mixDirty = false;

let playbackCtx = null;
let playbackSource = null;
let playbackGain = null;
let playbackStartTime = 0;
let playbackOffset = 0;
let isPlaying = false;
let playbackRaf = null;
let playbackTotal = 0;

let audioPlayers = {};
let submissionSignature = '';

const decodeCache = new Map(); // URL → AudioBuffer
const beatBufferCache = new Map(); // URL → AudioBuffer

// ─── Small helpers ─────────────────────────────────────────────
function formatTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function escHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function beatMeta(type) {
  return AudioEngine.BEATS[type] || AudioEngine.BEATS.hiphop;
}

function subsSignature(subs) {
  return (subs || []).map(s => `${s.id}:${s.audioUrl}:${s.startTime || 0}:${s.duration || 0}`).join('|');
}

// ─── Host controls ─────────────────────────────────────────────
function setHostControls(nextIsHost) {
  const changed = isHost !== !!nextIsHost;
  isHost = !!nextIsHost;
  hostControls.style.display = isHost ? 'flex' : 'none';
  guestControls.style.display = isHost ? 'none' : 'flex';
  if (changed) {
    refreshDownloadButton();
    if (isHost && renderedBuffer && userHasInteracted) maybeStartHostedExport();
  }
}

function persistResultsState() {
  try {
    sessionStorage.setItem('bc_results', JSON.stringify({
      submissions,
      scores,
      beatType: storedBeatType,
      customBeatUrl: storedCustomBeatUrl,
      customBeatName: storedCustomBeatName,
      round: roundNumber,
      export: exportState,
    }));
  } catch (_) { /* storage can be unavailable */ }
}

// ─── Export UI ─────────────────────────────────────────────────
function updateExportState(nextExport) {
  exportState = {
    status: nextExport?.status || 'idle',
    url: nextExport?.url || null,
    error: nextExport?.error || null,
  };
  if (exportState.status !== 'processing') exportTaskStarted = false;
  syncWinnerDownloadState();
  refreshDownloadButton();
}

function syncWinnerDownloadState() {
  if (!winnerBox || !winnerContent || !winnerDownloadState) return;
  const isPreparing = exportState.status === 'processing';
  winnerBox.style.display = 'block';
  winnerBox.classList.toggle('is-preparing', isPreparing);
  winnerContent.style.display = isPreparing ? 'none' : '';
  winnerDownloadState.style.display = isPreparing ? 'flex' : 'none';
  winnerDownloadState.classList.toggle('is-visible', isPreparing);
}

function refreshDownloadButton(progressText = '') {
  const button = document.getElementById('final-download');
  if (!button) return;
  button.onclick = null;

  if (!renderedBuffer) {
    button.style.display = 'none';
    button.disabled = true;
    return;
  }

  if (exportState.status === 'ready' && exportState.url) {
    button.style.display = '';
    button.disabled = false;
    button.textContent = 'Download';
    button.onclick = (event) => {
      event.preventDefault();
      window.location.href = assetUrl(exportState.url);
    };
    return;
  }

  if (exportState.status === 'processing') {
    button.style.display = '';
    button.disabled = true;
    button.textContent = progressText || 'Preparing...';
    return;
  }

  if (exportState.status === 'failed') {
    button.style.display = '';
    button.disabled = !isHost;
    button.textContent = isHost ? 'Retry download' : 'Download failed';
    if (isHost) {
      button.onclick = async (event) => {
        event.preventDefault();
        await maybeStartHostedExport(true);
      };
    }
    return;
  }

  if (isHost) {
    button.style.display = '';
    button.disabled = false;
    button.textContent = 'Prepare download';
    button.onclick = async (event) => {
      event.preventDefault();
      await maybeStartHostedExport(true);
    };
    return;
  }

  button.style.display = '';
  button.disabled = true;
  button.textContent = 'Preparing...';
}

async function uploadPreparedExport(blob, extension = 'webm') {
  const form = new FormData();
  form.append('export', blob, `beatcollab-final.${extension}`);
  const response = await fetch(apiUrl('/api/audio/upload-export'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + getToken() },
    body: form,
  });
  if (!response.ok) throw new Error('Export upload failed');
  return response.json();
}

async function maybeStartHostedExport(force = false) {
  if (!renderedBuffer || !isHost) return;
  if (!force && exportTaskStarted) return;
  if (!force && !['idle', 'pending', 'failed'].includes(exportState.status)) return;
  if (force && exportState.status === 'processing') return;

  exportTaskStarted = true;
  socket.emit('set-export-status', { status: 'processing' });
  updateExportState({ status: 'processing', url: null, error: null });

  try {
    const result = await createWebMBlob(renderedBuffer, (progress) => {
      const pct = Math.max(1, Math.min(99, Math.round(progress * 100)));
      refreshDownloadButton(`Preparing ${pct}%`);
    });
    const upload = await uploadPreparedExport(result.blob, result.extension);
    socket.emit('set-export-status', { status: 'ready', url: upload.url });
  } catch (error) {
    exportTaskStarted = false;
    socket.emit('set-export-status', { status: 'failed', error: error.message });
    showToast('Download preparation failed: ' + error.message, 'error');
  }
}

// First gesture is needed before a MediaRecorder/AudioContext can run.
window.addEventListener('pointerdown', function onFirstGesture() {
  userHasInteracted = true;
  if (isHost && renderedBuffer && exportState.status !== 'ready') {
    maybeStartHostedExport();
  }
}, { once: true });
window.addEventListener('keydown', function onFirstKey() {
  userHasInteracted = true;
  if (isHost && renderedBuffer && exportState.status !== 'ready') {
    maybeStartHostedExport();
  }
}, { once: true });

// ─── Playback ──────────────────────────────────────────────────
function stopPlayback({ reset = false } = {}) {
  isPlaying = false;
  if (playbackSource) {
    try { playbackSource.stop(); } catch (_) { /* ignore */ }
    try { playbackSource.disconnect(); } catch (_) { /* ignore */ }
    playbackSource = null;
  }
  if (playbackRaf) {
    cancelAnimationFrame(playbackRaf);
    playbackRaf = null;
  }
  if (reset) {
    playbackOffset = 0;
    setPlaybackProgress(0);
  }
  const playBtn = document.getElementById('final-play-btn');
  if (playBtn) setPlayIcon(playBtn, false);
}

function setPlaybackProgress(seconds) {
  const fill = document.getElementById('final-fill');
  const time = document.getElementById('final-time');
  if (fill) fill.style.width = playbackTotal ? `${Math.min(100, (seconds / playbackTotal) * 100)}%` : '0%';
  if (time) time.textContent = formatTime(seconds);
}

function startPlayback(fromOffset) {
  if (!renderedBuffer) return;
  stopPlayback();

  try {
    playbackCtx = AudioEngine.getAudioContext();
    if (playbackCtx.state === 'suspended') playbackCtx.resume().catch(() => {});
  } catch (err) {
    showToast('Audio playback failed: ' + err.message, 'error');
    return;
  }

  playbackOffset = Math.max(0, Math.min(fromOffset, renderedBuffer.duration - 0.01));
  playbackGain = playbackCtx.createGain();
  playbackGain.gain.value = 0.95;
  playbackSource = playbackCtx.createBufferSource();
  playbackSource.buffer = renderedBuffer;
  playbackSource.connect(playbackGain);
  playbackGain.connect(playbackCtx.destination);

  playbackStartTime = playbackCtx.currentTime;
  playbackSource.start(0, playbackOffset);
  playbackTotal = renderedBuffer.duration;
  isPlaying = true;

  playbackSource.onended = () => {
    if (!isPlaying) return;
    stopPlayback({ reset: true });
  };

  const playBtn = document.getElementById('final-play-btn');
  if (playBtn) setPlayIcon(playBtn, true);

  const tick = () => {
    if (!isPlaying || !playbackCtx) return;
    const elapsed = playbackOffset + (playbackCtx.currentTime - playbackStartTime);
    setPlaybackProgress(Math.min(elapsed, playbackTotal));
    if (elapsed < playbackTotal) playbackRaf = requestAnimationFrame(tick);
    else stopPlayback({ reset: true });
  };
  playbackRaf = requestAnimationFrame(tick);
}

function setupFinalPlayer() {
  const playBtn = document.getElementById('final-play-btn');
  const progressWrap = document.getElementById('final-progress-wrap');
  const finalWrap = document.getElementById('final-song-wrap');
  if (finalWrap) finalWrap.style.display = 'block';

  playbackTotal = renderedBuffer ? renderedBuffer.duration : 0;
  setPlaybackProgress(0);

  if (playBtn) {
    setPlayIcon(playBtn, false);
    playBtn.onclick = () => {
      Object.values(audioPlayers).forEach(audio => {
        try { audio.pause(); } catch (_) { /* ignore */ }
      });
      document.querySelectorAll('.play-btn').forEach(button => { setPlayIcon(button, false); });

      if (isPlaying) stopPlayback();
      else startPlayback(playbackOffset);
    };
  }

  if (progressWrap) {
    progressWrap.onclick = (event) => {
      if (!renderedBuffer) return;
      const rect = progressWrap.getBoundingClientRect();
      const offset = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * renderedBuffer.duration;
      playbackOffset = offset;
      if (isPlaying) startPlayback(offset);
      else setPlaybackProgress(offset);
    };
  }
}

function clearSubmissionAudio() {
  Object.values(audioPlayers).forEach(audio => {
    try { audio.pause(); } catch (_) { /* ignore */ }
  });
  audioPlayers = {};
}

function clearMixer() {
  stopPlayback({ reset: true });
  renderedBuffer = null;
  mixSignature = '';
  mixBusy = false;
  mixDirty = false;
  decodeCache.clear();
  beatBufferCache.clear();
  const wrap = document.getElementById('final-song-wrap');
  if (wrap) wrap.style.display = 'none';
  refreshDownloadButton();
}

// ─── Submission rendering ──────────────────────────────────────
function renderSubmissions(subs, { force = false } = {}) {
  const nextSignature = subsSignature(subs);
  if (!force && nextSignature === submissionSignature) {
    updateVoteCounts(subs);
    return;
  }
  submissionSignature = nextSignature;

  clearSubmissionAudio();
  grid.innerHTML = '';

  if (!subs || subs.length === 0) {
    grid.innerHTML = `
      <div class="rs-empty">
        <strong>No takes submitted</strong>
        <p>Run it back next round.</p>
      </div>`;
    return;
  }

  const ordered = [...subs].sort((a, b) => {
    const at = Number(a.startTime || 0);
    const bt = Number(b.startTime || 0);
    if (at !== bt) return at - bt;
    if ((a.role === 'chorus') !== (b.role === 'chorus')) return a.role === 'chorus' ? 1 : -1;
    return (a.verseNum || 0) - (b.verseNum || 0);
  });

  ordered.forEach((sub, index) => {
    grid.appendChild(buildSubmissionCard(sub, index + 1));
  });
}

function roleLabel(sub) {
  if (sub.role === 'chorus') return 'Chorus';
  return `Verse ${sub.verseNum || '?'}`;
}

function buildSubmissionCard(sub, rank) {
  const card = document.createElement('div');
  card.className = 'submission-card';
  card.id = `sub-card-${sub.id}`;

  const isOwn = isCurrentUser(sub);

  const header = document.createElement('div');
  header.className = 'submission-header';

  const rankEl = document.createElement('div');
  rankEl.className = `submission-rank${rank <= 3 ? ` rank-${rank}` : ''}`;
  rankEl.textContent = `#${rank}`;

  const avatar = makeAvatar(sub.username, 'avatar-lg');

  const info = document.createElement('div');
  info.className = 'submission-info';
  const slot = Number(sub.startTime || 0);
  const duration = Number(sub.duration || sub.recordDuration || 0);
  const slotLine = duration > 0
    ? ` · slot ${formatTime(slot)}–${formatTime(slot + duration)}`
    : '';
  info.innerHTML = `
    <div class="submission-name">${escHtml(sub.username)}${isOwn ? ' <span class="you">(you)</span>' : ''}</div>
    <div class="submission-meta">${roleLabel(sub)}${slotLine}</div>`;

  const scoreEl = document.createElement('div');
  scoreEl.className = 'vote-score';
  scoreEl.id = `sub-score-${sub.id}`;
  const points = (sub.upvotes * 10) - (sub.downvotes * 5);
  scoreEl.textContent = `${points >= 0 ? '+' : ''}${points} pts`;

  header.appendChild(rankEl);
  header.appendChild(avatar);
  header.appendChild(info);
  header.appendChild(scoreEl);

  // ── Audio player ──
  const playerWrap = document.createElement('div');
  playerWrap.className = 'audio-player';

  const audio = new Audio(assetUrl(sub.audioUrl));
  audio.preload = 'metadata';
  audioPlayers[sub.id] = audio;

  const playBtn = document.createElement('button');
  playBtn.className = 'play-btn';
  playBtn.id = `play-${sub.id}`;
  setPlayIcon(playBtn, false);

  const progressWrap = document.createElement('div');
  progressWrap.className = 'progress-bar-wrap';
  const progressBg = document.createElement('div');
  progressBg.className = 'progress-bar-bg';
  const fill = document.createElement('div');
  fill.className = 'progress-bar-fill';
  fill.id = `fill-${sub.id}`;
  progressBg.appendChild(fill);
  progressWrap.appendChild(progressBg);

  const timeEl = document.createElement('span');
  timeEl.className = 'audio-time';
  timeEl.id = `time-${sub.id}`;
  timeEl.textContent = '0:00';

  playBtn.addEventListener('click', () => {
    stopPlayback();
    Object.entries(audioPlayers).forEach(([sid, other]) => {
      if (sid !== sub.id && !other.paused) {
        other.pause();
        const otherBtn = document.getElementById(`play-${sid}`);
        if (otherBtn) setPlayIcon(otherBtn, false);
      }
    });
    if (audio.paused) {
      audio.play().then(() => { setPlayIcon(playBtn, true); }).catch(() => {});
    } else {
      audio.pause();
      setPlayIcon(playBtn, false);
    }
  });

  audio.ontimeupdate = () => {
    if (!audio.duration) return;
    fill.style.width = `${(audio.currentTime / audio.duration) * 100}%`;
    timeEl.textContent = formatTime(audio.currentTime);
  };

  audio.onended = () => {
    setPlayIcon(playBtn, false);
    fill.style.width = '0%';
    timeEl.textContent = '0:00';
  };

  progressWrap.addEventListener('click', (event) => {
    if (!audio.duration) return;
    const rect = progressWrap.getBoundingClientRect();
    audio.currentTime = ((event.clientX - rect.left) / rect.width) * audio.duration;
  });

  playerWrap.appendChild(playBtn);
  playerWrap.appendChild(progressWrap);
  playerWrap.appendChild(timeEl);

  // ── Votes ──
  const voteRow = document.createElement('div');
  voteRow.className = 'vote-row';
  voteRow.id = `vote-row-${sub.id}`;

  if (isOwn) {
    voteRow.innerHTML = '<span class="vote-note">You can\'t vote on your own take</span>';
  } else {
    const upBtn = document.createElement('button');
    upBtn.className = 'vote-btn';
    upBtn.id = `up-${sub.id}`;
    upBtn.innerHTML = `Up <span class="vote-count" id="up-count-${sub.id}">${sub.upvotes}</span>`;
    upBtn.addEventListener('click', () => castVote(sub.id, 'up'));

    const downBtn = document.createElement('button');
    downBtn.className = 'vote-btn';
    downBtn.id = `down-${sub.id}`;
    downBtn.innerHTML = `Down <span class="vote-count" id="down-count-${sub.id}">${sub.downvotes}</span>`;
    downBtn.addEventListener('click', () => castVote(sub.id, 'down'));

    voteRow.appendChild(upBtn);
    voteRow.appendChild(downBtn);
  }

  card.appendChild(header);
  card.appendChild(playerWrap);
  card.appendChild(voteRow);
  return card;
}

// ─── Voting ────────────────────────────────────────────────────
function applyVoteButtons(submissionId, vote) {
  const upBtn = document.getElementById(`up-${submissionId}`);
  const downBtn = document.getElementById(`down-${submissionId}`);
  if (upBtn) upBtn.className = 'vote-btn' + (vote === 'up' ? ' up-active' : '');
  if (downBtn) downBtn.className = 'vote-btn' + (vote === 'down' ? ' down-active' : '');
}

function castVote(submissionId, voteType) {
  if (!submissionId) return;
  const previous = myVotes[submissionId] || null;
  const next = previous === voteType ? null : voteType;
  myVotes[submissionId] = next;
  applyVoteButtons(submissionId, next);
  socket.emit('vote', { submissionId, voteType: next });
}

function updateVoteCounts(subs) {
  subs.forEach(sub => {
    const upCount = document.getElementById(`up-count-${sub.id}`);
    const downCount = document.getElementById(`down-count-${sub.id}`);
    const scoreEl = document.getElementById(`sub-score-${sub.id}`);
    if (upCount) upCount.textContent = sub.upvotes;
    if (downCount) downCount.textContent = sub.downvotes;
    if (scoreEl) {
      const points = (sub.upvotes * 10) - (sub.downvotes * 5);
      scoreEl.textContent = `${points >= 0 ? '+' : ''}${points} pts`;
    }
  });
}

// ─── Leaderboard ───────────────────────────────────────────────
function renderLeaderboard(nextScores) {
  if (!leaderboard) return;
  scores = nextScores || [];
  leaderboard.innerHTML = '';

  if (!scores.length) {
    winnerBox.style.display = 'none';
    return;
  }

  winnerBox.style.display = 'block';
  winnerName.textContent = scores[0].username;

  scores.forEach((entry, index) => {
    const item = document.createElement('div');
    item.className = 'lb-item';

    const pos = document.createElement('div');
    pos.className = 'lb-pos';
    pos.textContent = `#${index + 1}`;

    const avatar = makeAvatar(entry.username, 'avatar-sm');

    const name = document.createElement('div');
    name.className = 'lb-name';
    name.textContent = entry.username;
    if (isCurrentUser(entry)) {
      name.innerHTML += ' <span class="you">(you)</span>';
    }

    const scoreWrap = document.createElement('div');
    scoreWrap.className = 'lb-score-wrap';
    const score = document.createElement('div');
    score.className = 'lb-score';
    score.textContent = entry.score;
    const pts = document.createElement('div');
    pts.className = 'lb-pts';
    pts.textContent = 'pts';
    scoreWrap.appendChild(score);
    scoreWrap.appendChild(pts);

    item.appendChild(pos);
    item.appendChild(avatar);
    item.appendChild(name);
    item.appendChild(scoreWrap);
    leaderboard.appendChild(item);
  });

  syncWinnerDownloadState();
}

// ─── Final mix ─────────────────────────────────────────────────
function arrangementFromSubmissions(subs) {
  const withSlots = (subs || []).filter(s => Number.isFinite(Number(s.startTime)));
  if (withSlots.length === subs.length && subs.length) {
    const ordered = [...subs].sort((a, b) => Number(a.startTime) - Number(b.startTime));
    const end = ordered.reduce((max, sub) => Math.max(max, Number(sub.startTime || 0) + Number(sub.duration || 0)), 0);
    return { ordered, total: Math.max(0.5, end) };
  }

  // Legacy fallback: rebuild the same verse/chorus arrangement server-side.
  const chorus = subs.find(s => s.role === 'chorus');
  const verses = subs
    .filter(s => s.role !== 'chorus')
    .sort((a, b) => (a.verseNum || 0) - (b.verseNum || 0));
  const ordered = [];
  let cursor = 0;

  for (const verse of verses) {
    const duration = Number(verse.duration || verse.recordDuration || 15);
    ordered.push({ ...verse, startTime: cursor, duration });
    cursor += duration;
    if (chorus) {
      const chorusDuration = Number(chorus.duration || chorus.recordDuration || 20);
      ordered.push({ ...chorus, startTime: cursor, duration: chorusDuration });
      cursor += chorusDuration;
    }
  }
  if (!verses.length && chorus) {
    const duration = Number(chorus.duration || chorus.recordDuration || 20);
    ordered.push({ ...chorus, startTime: 0, duration });
    cursor = duration;
  }
  return { ordered, total: Math.max(0.5, cursor) };
}

async function decodeUrl(url, cache) {
  const finalUrl = assetUrl(url);
  if (cache.has(finalUrl)) return cache.get(finalUrl);

  const ctx = AudioEngine.getAudioContext();
  const response = await fetch(finalUrl);
  if (!response.ok) throw new Error('Audio download failed');
  const arrayBuffer = await response.arrayBuffer();
  const buffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
  cache.set(finalUrl, buffer);
  return buffer;
}

function mixIndicator(show, text = 'Mixing final track...') {
  const indicator = document.getElementById('mix-indicator');
  const wrap = document.getElementById('final-song-wrap');
  const volRow = document.getElementById('beat-vol-row');
  const remixBtn = document.getElementById('remix-btn');
  if (indicator) {
    if (text) indicator.querySelector('span').textContent = text;
    indicator.style.display = show ? 'flex' : 'none';
  }
  if (show) {
    if (wrap) wrap.style.display = 'none';
    if (volRow) volRow.style.display = 'none';
    if (remixBtn) remixBtn.style.display = 'none';
  } else {
    if (wrap) wrap.style.display = 'block';
    if (volRow) volRow.style.display = 'flex';
    if (remixBtn) remixBtn.style.display = '';
  }
}

async function buildFinalSong(subs, beatType, customBeatUrl, beatVolume) {
  if (!subs || !subs.length) {
    clearMixer();
    return;
  }

  const signature = `${subsSignature(subs)}::${beatType}::${customBeatUrl || ''}`;
  if (signature === mixSignature && renderedBuffer) {
    mixIndicator(false);
    return;
  }

  const token = ++mixToken;
  mixBusy = true;
  mixIndicator(true, 'Decoding takes...');

  try {
    const { ordered, total } = arrangementFromSubmissions(subs);
    const safeTotal = Math.max(1, total + 0.6);

    // Decode vocals + custom beat in parallel (cached by URL).
    const [decodedVocalEntries, beatBuffer] = await Promise.all([
      Promise.all(ordered.map(async sub => {
        try {
          const buffer = await decodeUrl(sub.audioUrl, decodeCache);
          return [sub.id, buffer];
        } catch (error) {
          console.warn('[mix] vocal decode failed', sub.audioUrl, error);
          return [sub.id, null];
        }
      })),
      customBeatUrl
        ? decodeUrl(customBeatUrl, beatBufferCache).catch(error => {
            console.warn('[mix]beat decode failed', error);
            return null;
          })
        : Promise.resolve(null),
    ]);

    if (token !== mixToken) return;

    const vocals = new Map(decodedVocalEntries);
    const sampleRate = AudioEngine.getAudioContext().sampleRate;
    const frameCount = Math.max(1, Math.ceil(safeTotal * sampleRate));
    const offline = new OfflineAudioContext(2, frameCount, sampleRate);

    const master = offline.createGain();
    master.gain.value = 1;
    const limiter = offline.createDynamicsCompressor();
    limiter.threshold.value = -4;
    limiter.knee.value = 8;
    limiter.ratio.value = 6;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.2;
    master.connect(limiter);
    limiter.connect(offline.destination);

    // Beat bed.
    if (beatBuffer) {
      AudioEngine.renderLoopedBuffer(offline, beatBuffer, {
        duration: safeTotal,
        volume: beatVolume,
        destination: master,
      });
    } else {
      AudioEngine.renderBeat(offline, {
        beatType,
        bpm: beatMeta(beatType).bpm,
        duration: safeTotal,
        volume: beatVolume,
        destination: master,
      });
    }

    // Vocal slots.
    const tracklist = [];
    let placed = 0;
    for (const sub of ordered) {
      const buffer = vocals.get(sub.id);
      if (!buffer) continue;
      const startAt = Math.max(0, Number(sub.startTime || 0));
      const available = Math.max(0, safeTotal - startAt);
      const playDuration = Math.min(Number(sub.duration || buffer.duration), buffer.duration, available);
      if (playDuration <= 0.01) continue;

      const source = offline.createBufferSource();
      source.buffer = buffer;

      const highpass = offline.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 65;

      const gain = offline.createGain();
      const fade = Math.min(0.012, playDuration / 4);
      gain.gain.setValueAtTime(0.0001, startAt);
      gain.gain.exponentialRampToValueAtTime(1, startAt + fade);
      gain.gain.setValueAtTime(1, startAt + playDuration - fade);
      gain.gain.exponentialRampToValueAtTime(0.0001, startAt + playDuration);

      source.connect(highpass);
      highpass.connect(gain);
      gain.connect(master);
      source.start(startAt, 0, playDuration);
      placed += 1;

      const label = sub.role === 'chorus' ? 'Chorus' : `Verse ${sub.verseNum || ''}`;
      tracklist.push(`${label}: ${sub.username} @ ${formatTime(startAt)}`);
    }

    if (token !== mixToken) return;
    mixIndicator(true, 'Mixing final track...');

    const rendered = await offline.startRendering();
    if (token !== mixToken) return;

    renderedBuffer = rendered;
    mixSignature = signature;
    playbackOffset = 0;
    setupFinalPlayer();
    mixIndicator(false);
    refreshDownloadButton();

    const tracklistEl = document.getElementById('mix-tracklist');
    if (tracklistEl) {
      tracklistEl.innerHTML = tracklist.map(item =>
        `<span class="track-pill">${escHtml(item)}</span>`
      ).join('');
    }

    if (!placed) {
      showToast('No playable vocal takes this round — playing the beat only.', 'info');
    }

    if (isHost && userHasInteracted) {
      maybeStartHostedExport();
    }
    return;
  } catch (error) {
    console.error('[mix] failed', error);
    if (token === mixToken) {
      mixIndicator(false, '');
      showToast('Final mix failed: ' + (error?.message || String(error)), 'error');
    }
    return;
  } finally {
    if (token === mixToken) { mixBusy = false; mixDirty = false; }
  }
}


function autoMix(subs = submissions, beatType = storedBeatType, customUrl = storedCustomBeatUrl) {
  const wrap = document.getElementById('final-song-wrap');
  if (wrap) wrap.style.display = 'none';
  mixIndicator(true);
  return buildFinalSong(subs, beatType, customUrl, getBeatVolume())
    .catch(error => {
      console.error('[mix] autoMix error', error);
      mixIndicator(false, '');
    });
}

function getBeatVolume() {
  const slider = document.getElementById('beat-vol-slider');
  return slider ? parseFloat(slider.value) : 0.5;
}

// ─── Beat volume / remix controls ──────────────────────────────
let remixDebounce = null;
document.getElementById('beat-vol-slider')?.addEventListener('input', (event) => {
  const pct = Math.round(parseFloat(event.target.value) * 100);
  const label = document.getElementById('beat-vol-label');
  if (label) label.textContent = `${pct}%`;

  clearTimeout(remixDebounce);
  remixDebounce = setTimeout(() => {
    if (!submissions.length) return;
    stopPlayback();
    mixSignature = '';
    autoMix();
  }, 450);
});

document.getElementById('remix-btn')?.addEventListener('click', () => {
  if (!submissions.length) return;
  const button = document.getElementById('remix-btn');
  button.disabled = true;
  button.textContent = 'Mixing...';
  stopPlayback();
  mixSignature = '';
  autoMix().finally(() => {
    button.disabled = false;
    button.textContent = 'Remix';
  });
});

// ─── Leave / next round ────────────────────────────────────────
function leaveResultsRoom(event) {
  event?.preventDefault();
  sessionStorage.removeItem('bc_results');
  sessionStorage.removeItem('bc_room');
  clearSubmissionAudio();
  stopPlayback();
  if (typeof destroyChat === 'function') destroyChat();

  clearTimeout(remixDebounce);

  const goLobby = () => { window.location.href = '/lobby.html'; };
  if (!socket?.connected) {
    goLobby();
    return;
  }

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    goLobby();
  };

  socket.emit('leave-room', {}, finish);
  window.setTimeout(finish, 400);
}

leaveBtn?.addEventListener('click', leaveResultsRoom);
guestLeaveBtn?.addEventListener('click', leaveResultsRoom);

nextRoundBtn?.addEventListener('click', () => {
  if (!isHost) return;
  nextRoundBtn.disabled = true;
  nextRoundBtn.textContent = 'Starting next round...';
  socket.emit('start-round');
  window.setTimeout(() => {
    if (nextRoundBtn) {
      nextRoundBtn.disabled = false;
      nextRoundBtn.textContent = 'Start next round';
    }
  }, 3000);
});

// ─── Data loading ──────────────────────────────────────────────
function applyResultsPayload(payload, { forceRender = false } = {}) {
  if (!payload) return;

  const nextSubs = payload.submissions || [];
  const nextScores = payload.scores || scores;
  const nextBeatType = payload.beatType || storedBeatType;
  const nextCustomUrl = payload.customBeatUrl || null;
  const nextCustomName = payload.customBeatName || null;

  const beatChanged = nextBeatType !== storedBeatType || nextCustomUrl !== storedCustomBeatUrl;
  const subsChanged = subsSignature(nextSubs) !== subsSignature(submissions);

  submissions = nextSubs;
  scores = nextScores;
  storedBeatType = nextBeatType;
  storedCustomBeatUrl = nextCustomUrl;
  storedCustomBeatName = nextCustomName;
  if (payload.round) roundNumber = payload.round;
  if (payload.export) updateExportState(payload.export);

  renderSubmissions(submissions, { force: forceRender });
  renderLeaderboard(scores);
  persistResultsState();

  if ((beatChanged || subsChanged || forceRender) && submissions.length) {
    autoMix(submissions, storedBeatType, storedCustomBeatUrl);
  }
}

const stored = sessionStorage.getItem('bc_results');
if (stored) {
  try {
    const data = JSON.parse(stored);
    submissions = data.submissions || [];
    scores = data.scores || [];
    storedBeatType = data.beatType || 'hiphop';
    storedCustomBeatUrl = data.customBeatUrl || null;
    storedCustomBeatName = data.customBeatName || null;
    roundNumber = data.round || roundNumber;
    if (data.export) updateExportState(data.export);
    renderSubmissions(submissions, { force: true });
    renderLeaderboard(scores);
    if (submissions.length) autoMix(submissions, storedBeatType, storedCustomBeatUrl);
  } catch (_) {
    sessionStorage.removeItem('bc_results');
  }
}

// ─── Socket ────────────────────────────────────────────────────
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

socket.on('error', ({ message }) => {
  if (message && message.toLowerCase().includes('host')) setHostControls(false);
  showToast(message, 'error');
});

socket.on('room-joined', ({ room }) => {
  if (!room) return;

  const me = room.players?.find(p => isCurrentUser(p));
  const wasHost = isHost;
  setHostControls(!!me?.isHost);

  if (room.state === 'results') {
    applyResultsPayload(room, { forceRender: !!room.submissions?.length });
  } else if (room.state === 'recording') {
    window.location.href = `/game.html?room=${ROOM}&beat=${room.beatType || 'hiphop'}&round=${room.round || 1}`;
    return;
  } else if (room.state === 'lobby') {
    sessionStorage.removeItem('bc_results');
    if (typeof destroyChat === 'function') destroyChat();
    window.location.href = '/lobby.html';
    return;
  }

  if (!wasHost && isHost) showToast('You are the new host.', 'success');
});

socket.on('room-state', ({ room }) => {
  if (!room) return;
  if (room.state === 'results') applyResultsPayload(room);
});

socket.on('round-ended', (payload) => {
  applyResultsPayload(payload, { forceRender: true });
});

socket.on('vote-update', ({ submissions: subs, scores: nextScores }) => {
  if (Array.isArray(subs)) {
    submissions = subs;
    updateVoteCounts(submissions);
    submissions.forEach(sub => applyVoteButtons(sub.id, myVotes[sub.id] || null));
  }
  renderLeaderboard(nextScores || []);
  persistResultsState();
});

socket.on('player-left', ({ room }) => {
  if (!room) return;
  showToast('A player left the room.');
  const me = room.players?.find(p => isCurrentUser(p));
  const wasHost = isHost;
  setHostControls(!!me?.isHost);
  if (!wasHost && isHost) showToast('You are the new host.', 'success');
});

socket.on('player-joined', ({ room }) => {
  if (!room) return;
  const me = room.players?.find(p => isCurrentUser(p));
  setHostControls(!!me?.isHost);
});

socket.on('export-status', ({ export: nextExport }) => {
  updateExportState(nextExport || { status: 'pending', url: null, error: null });
});

socket.on('round-started', (payload) => {
  if (!payload) return;
  sessionStorage.removeItem('bc_results');
  clearSubmissionAudio();
  stopPlayback();
  window.location.href = `/game.html?room=${ROOM}&beat=${payload.beatType || storedBeatType}&round=${payload.round || 1}`;
});

window.addEventListener('beforeunload', () => {
  clearSubmissionAudio();
  stopPlayback();
  clearTimeout(remixDebounce);
  if (typeof destroyChat === 'function') destroyChat();
});

// ─── WebM export ───────────────────────────────────────────────
async function createWebMBlob(audioBuffer, onProgress) {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('This browser does not support media exports');
  }

  const EXPORT_WIDTH = 1280;
  const EXPORT_HEIGHT = 720;

  const preferredFormats = [
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm', videoBitsPerSecond: 6000000 },
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm', videoBitsPerSecond: 4500000 },
    { mimeType: 'video/webm', extension: 'webm', videoBitsPerSecond: 4000000 },
  ];
  const exportFormat = preferredFormats.find(format => {
    try { return MediaRecorder.isTypeSupported(format.mimeType); } catch (_) { return false; }
  });
  if (!exportFormat) throw new Error('This browser cannot export WebM video');

  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('Failed to load the cover image'));
    img.src = assetUrl('/assets/microfon.jpeg');
  });

  const canvas = document.createElement('canvas');
  canvas.width = EXPORT_WIDTH;
  canvas.height = EXPORT_HEIGHT;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Canvas export is unavailable');

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const scale = Math.max(canvas.width / img.width, canvas.height / img.height);
  const x = (canvas.width - img.width * scale) / 2;
  const y = (canvas.height - img.height * scale) / 2;
  ctx.fillStyle = '#121110';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, x, y, img.width * scale, img.height * scale);

  if (typeof canvas.captureStream !== 'function') {
    throw new Error('This browser cannot capture the final mix');
  }

  const canvasStream = canvas.captureStream(4);
  const audioCtx = new AudioContext();
  const sourceNode = audioCtx.createBufferSource();
  sourceNode.buffer = audioBuffer;
  const mediaStreamDest = audioCtx.createMediaStreamDestination();
  sourceNode.connect(mediaStreamDest);

  const videoTrack = canvasStream.getVideoTracks()[0];
  const audioTrack = mediaStreamDest.stream.getAudioTracks()[0];
  if (!videoTrack || !audioTrack) {
    try { await audioCtx.close(); } catch (_) { /* ignore */ }
    throw new Error('Missing audio or video track for export');
  }

  const combinedStream = new MediaStream([videoTrack, audioTrack]);
  const mediaRecorder = new MediaRecorder(combinedStream, {
    mimeType: exportFormat.mimeType,
    videoBitsPerSecond: exportFormat.videoBitsPerSecond,
    audioBitsPerSecond: 256000,
  });

  try { await audioCtx.resume(); } catch (_) { /* ignore */ }

  const chunks = [];
  const blob = await new Promise((resolve, reject) => {
    let cleanedUp = false;
    let progressTimer = null;
    let forceStopTimer = null;
    const startedAt = Date.now();
    const totalMs = Math.max(250, Math.ceil(audioBuffer.duration * 1000));

    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (progressTimer) clearInterval(progressTimer);
      if (forceStopTimer) clearTimeout(forceStopTimer);
      try { combinedStream.getTracks().forEach(track => track.stop()); } catch (_) { /* ignore */ }
      try { await audioCtx.close(); } catch (_) { /* ignore */ }
    };

    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };

    mediaRecorder.onerror = async () => {
      const reason = mediaRecorder.error?.message || 'Export failed';
      await cleanup();
      reject(new Error(reason));
    };

    mediaRecorder.onstop = async () => {
      if (!chunks.length) {
        await cleanup();
        reject(new Error('Export produced an empty file'));
        return;
      }
      const output = new Blob(chunks, { type: exportFormat.mimeType });
      await cleanup();
      resolve(output);
    };

    sourceNode.onended = () => {
      if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    };

    if (typeof onProgress === 'function') {
      onProgress(0);
      progressTimer = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        onProgress(Math.min(elapsed / totalMs, 0.99));
      }, 250);
    }

    mediaRecorder.start(250);
    sourceNode.start(0);
    forceStopTimer = setTimeout(() => {
      if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    }, totalMs + 1500);
  });

  return { blob, extension: exportFormat.extension };
}
