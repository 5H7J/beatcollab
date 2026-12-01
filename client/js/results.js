/**
 * BeatCollab — Results Page Script
 * Loads submissions from sessionStorage, renders audio players,
 * handles voting, and syncs live leaderboard via Socket.io.
 */

if (!requireAuth()) throw new Error('Not authenticated');

// ─── URL Params ────────────────────────────────────────────────
const params = new URLSearchParams(window.location.search);
const ROOM   = params.get('room') || '';
if (!ROOM) { window.location.href = '/lobby.html'; }

// ─── DOM Refs ──────────────────────────────────────────────────
const user           = getUser();
const navRoom        = document.getElementById('nav-room-code');
const navUsername    = document.getElementById('nav-username');
const grid           = document.getElementById('submissions-grid');
const leaderboard    = document.getElementById('leaderboard');
const winnerBox      = document.getElementById('winner-box');
const winnerName     = document.getElementById('winner-name');
const winnerContent  = document.getElementById('winner-content');
const winnerDownloadState = document.getElementById('winner-download-state');
const hostControls   = document.getElementById('host-controls');
const guestControls  = document.getElementById('guest-controls');
const leaveBtn       = document.getElementById('leave-btn');
const guestLeaveBtn  = document.getElementById('guest-leave-btn');

navRoom.textContent    = ROOM;
navUsername.textContent = '🎤 ' + user.username;

// ─── Mixer constants (must be before sessionStorage load) ──────
const BEAT_META = {
  hiphop: { bpm: 95 },
  trap:   { bpm: 140 },
  lofi:   { bpm: 85 },
};
const PATTERNS = {
  hiphop: {
    kick:  [1,0,0,0,0,0,0,0,1,0,0,0,0,0,0,0],
    snare: [0,0,0,0,1,0,0,0,0,0,0,0,1,0,0,0],
    hihat: [1,0,1,0,1,0,1,0,1,0,1,0,1,0,1,0],
  },
  trap: {
    kick:  [1,0,0,1,0,0,0,0,1,0,0,0,0,1,0,0],
    snare: [0,0,0,0,1,0,0,0,0,0,0,0,1,0,1,0],
    hihat: [1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1],
  },
  lofi: {
    kick:  [1,0,0,0,0,0,0,0,1,0,0,0,0,0,0,0],
    snare: [0,0,0,0,1,0,0,0,0,0,0,0,1,0,0,0],
    hihat: [1,0,0,1,0,0,1,0,1,0,0,1,0,0,1,0],
  },
};

// ─── Mixer state (must be before sessionStorage load) ──────────
let _decodedCache = {};
let _beatBufCache = null;
let _lastMixSubs = null;
let _lastMixBeatType = null;
let _lastMixCustomUrl = null;
let _renderedBuffer = null;
let _playbackCtx = null;
let _playbackSource = null;
let _playbackStartTime = 0;
let _playbackOffset = 0;
let _isPlaying = false;

// ─── State ─────────────────────────────────────────────────────
let socket       = null;
let isHost       = false;
let submissions  = [];
let audioPlayers = {}; // submissionId → HTMLAudioElement
let myVotes      = {}; // submissionId → 'up'|'down'|null
let storedBeatType = 'hiphop';
let storedCustomBeatUrl = null;
let exportState = { status: 'idle', url: null, error: null };
let exportTaskStarted = false;

function setHostControls(nextIsHost) {
  isHost = !!nextIsHost;
  hostControls.style.display = isHost ? 'block' : 'none';
  guestControls.style.display = isHost ? 'none' : 'block';
}

function persistResultsState(scores = []) {
  sessionStorage.setItem('bc_results', JSON.stringify({
    submissions,
    scores,
    beatType: storedBeatType,
    customBeatUrl: storedCustomBeatUrl,
  }));
}

function clearResultsAudio() {
  Object.values(audioPlayers).forEach(audio => {
    try { audio.pause(); } catch {}
  });
  audioPlayers = {};

  if (_playbackSource) {
    try { _playbackSource.stop(); } catch {}
    _playbackSource = null;
  }
  if (_playbackCtx) {
    try { _playbackCtx.close(); } catch {}
    _playbackCtx = null;
  }
  _isPlaying = false;
}

function updateExportState(nextExport) {
  exportState = {
    status: nextExport?.status || 'idle',
    url: nextExport?.url || null,
    error: nextExport?.error || null,
  };
  if (exportState.status !== 'processing') {
    exportTaskStarted = false;
  }
  syncWinnerDownloadState();
  refreshDownloadButton();
}

function syncWinnerDownloadState() {
  if (!winnerBox || !winnerContent || !winnerDownloadState) return;
  const isPreparing = exportState.status === 'pending' || exportState.status === 'processing';

  winnerBox.style.display = 'block';
  winnerBox.classList.toggle('is-preparing', isPreparing);
  winnerContent.style.display = isPreparing ? 'none' : '';
  winnerDownloadState.style.display = isPreparing ? 'flex' : 'none';
  winnerDownloadState.classList.toggle('is-visible', isPreparing);
}

function refreshDownloadButton(progressText = '') {
  const dl = document.getElementById('final-download');
  if (!dl) return;

  dl.style.display = '';

  if (exportState.status === 'ready' && exportState.url) {
    dl.style.display = '';
    dl.disabled = false;
    dl.textContent = '⬇ Download';
    dl.onclick = (event) => {
      event.preventDefault();
      window.location.href = assetUrl(exportState.url);
    };
    return;
  }

  if (exportState.status === 'processing') {
    dl.style.display = 'none';
    dl.disabled = true;
    dl.textContent = progressText || 'Preparing...';
    dl.onclick = null;
    return;
  }

  if (exportState.status === 'failed') {
    dl.style.display = '';
    dl.disabled = !isHost;
    dl.textContent = isHost ? '↻ Retry Download' : 'Preparing failed';
    dl.onclick = isHost ? async (event) => {
      event.preventDefault();
      await maybeStartHostedExport(true);
    } : null;
    return;
  }

  if (exportState.status === 'pending') {
    dl.style.display = 'none';
    dl.disabled = true;
    dl.textContent = isHost ? 'Preparing...' : 'Preparing...';
    dl.onclick = null;
    return;
  }

  dl.style.display = 'none';
  dl.disabled = true;
  dl.textContent = 'Preparing...';
  dl.onclick = null;
}

async function uploadPreparedExport(blob, extension = 'webm') {
  const form = new FormData();
  form.append('export', blob, `beatcollab-final.${extension}`);
  const response = await fetch(apiUrl('/api/audio/upload-export'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + getToken() },
    body: form,
  });
  if (!response.ok) {
    throw new Error('Export upload failed');
  }
  return response.json();
}

async function maybeStartHostedExport(force = false) {
  if (!_renderedBuffer || !isHost) return;
  if (!force && exportTaskStarted) return;
  if (!force && !['pending', 'failed', 'idle'].includes(exportState.status)) return;

  exportTaskStarted = true;
  socket.emit('set-export-status', { status: 'processing' });
  updateExportState({ status: 'processing', url: null, error: null });

  try {
    const exportResult = await createWebMBlob(_renderedBuffer, (progress) => {
      const pct = Math.max(1, Math.min(99, Math.round(progress * 100)));
      refreshDownloadButton(`Preparing ${pct}%`);
    });
    const upload = await uploadPreparedExport(exportResult.blob, exportResult.extension);
    socket.emit('set-export-status', { status: 'ready', url: upload.url });
  } catch (error) {
    exportTaskStarted = false;
    socket.emit('set-export-status', { status: 'failed', error: error.message });
    showToast('Download preparation failed: ' + error.message, 'error');
  }
}

function leaveResultsRoom(event) {
  event?.preventDefault();
  sessionStorage.removeItem('bc_results');
  clearResultsAudio();
  if (typeof destroyChat === 'function') destroyChat();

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

// ─── Load Initial Data from sessionStorage ─────────────────────
const stored = sessionStorage.getItem('bc_results');
if (stored) {
  try {
    const { submissions: subs, scores, beatType: bt, customBeatUrl: cbUrl } = JSON.parse(stored);
    submissions = subs || [];
    storedBeatType = bt || 'hiphop';
    storedCustomBeatUrl = assetUrl(cbUrl || null);
    renderSubmissions(submissions);
    renderLeaderboard(scores || []);
    if (submissions.length > 0) autoMix(submissions, storedBeatType, storedCustomBeatUrl);
  } catch (_error) {
    sessionStorage.removeItem('bc_results');
  }
}

// ─── Socket ────────────────────────────────────────────────────
socket = createSocket({ auth: { token: getToken() } });

socket.on('connect', () => { 
  socket.emit('join-room', { roomCode: ROOM });
  initChat(socket, ROOM);
});

socket.on('room-joined', ({ room }) => {
  const me = room.players.find(p => isCurrentUser(p));
  const wasHost = isHost;
  setHostControls(me?.isHost || false);

  if (room.state === 'results') {
    const shouldAutoMix = !submissions.length || !sessionStorage.getItem('bc_results');
    submissions = room.submissions || [];
    storedBeatType = room.beatType || storedBeatType;
    storedCustomBeatUrl = assetUrl(room.customBeatUrl || null);
    updateExportState(room.export || { status: 'pending', url: null, error: null });
    persistResultsState(room.scores || []);
    renderSubmissions(submissions);
    renderLeaderboard(room.scores || []);
    if (submissions.length > 0 && shouldAutoMix) autoMix(submissions, storedBeatType, storedCustomBeatUrl);
  } else if (room.state === 'recording') {
    window.location.href = `/game.html?room=${ROOM}&beat=${room.beatType || 'hiphop'}&round=${room.round || 1}`;
  } else if (room.state === 'lobby') {
    sessionStorage.removeItem('bc_results');
    if (typeof destroyChat === 'function') destroyChat();
    window.location.href = '/lobby.html';
  }

  if (!wasHost && isHost) {
    showToast('You are the new host. Run it back!', 'success');
  }
});

socket.on('connect_error', (err) => {
  if (err.message.includes('token') || err.message.includes('auth')) {
    clearAuth(); window.location.href = '/';
  } else showToast('Connection dropped: ' + err.message, 'error');
});

socket.on('round-ended', ({ submissions: subs, scores, beatType: bt, customBeatUrl: cbUrl }) => {
  submissions = subs || [];
  storedBeatType = bt || storedBeatType;
  storedCustomBeatUrl = assetUrl(cbUrl || null);
  updateExportState({ status: 'pending', url: null, error: null });
  persistResultsState(scores || []);
  renderSubmissions(submissions);
  renderLeaderboard(scores || []);
  if (submissions.length > 0) autoMix(submissions, storedBeatType, storedCustomBeatUrl);
});

socket.on('vote-update', ({ submissions: subs, scores }) => {
  submissions = subs || [];
  persistResultsState(scores || []);
  updateVoteCounts(submissions);
  renderLeaderboard(scores || []);
});

socket.on('player-left', ({ room }) => {
  showToast('👋 A player dipped out.');
  const me = room.players.find(p => isCurrentUser(p));
  const wasHost = isHost;
  setHostControls(me?.isHost || false);
  if (!wasHost && isHost) {
    showToast('You are the new host. Run it back! 👑', 'success');
  }
});

socket.on('export-status', ({ export: nextExport }) => {
  updateExportState(nextExport || { status: 'pending', url: null, error: null });
});


// ─── Render Submissions ────────────────────────────────────────
function renderSubmissions(subs) {
  clearResultsAudio();
  grid.innerHTML = '';

  if (!subs || subs.length === 0) {
    grid.innerHTML = `
      <div class="rs-empty">
        <div>🎙️</div>
        <div style="margin-top:8px;">No recordings submitted</div>
        <div style="margin-top:4px;font-size:0.8rem;opacity:0.6;">Try again next round!</div>
      </div>`;
    return;
  }

  subs.forEach((sub, idx) => {
    const card = buildSubmissionCard(sub, idx + 1);
    grid.appendChild(card);
  });
}

function buildSubmissionCard(sub, rank) {
  const card = document.createElement('div');
  card.className = 'submission-card';
  card.id = `sub-card-${sub.id}`;

  const isOwn = isCurrentUser(sub);

  // ── Header ──
  const header = document.createElement('div');
  header.className = 'submission-header';

  const rankEl = document.createElement('div');
  rankEl.className = `submission-rank rank-${rank <= 3 ? rank : ''}`;
  rankEl.textContent = rank <= 3 ? ['🥇','🥈','🥉'][rank-1] : `#${rank}`;

  const av = makeAvatar(sub.username, 'avatar-lg');

  const info = document.createElement('div');
  info.style.flex = '1';
  const roleLabel = sub.role === 'chorus' ? '🎵 Chorus' : `🎤 Verse ${sub.verseNum}`;
  info.innerHTML = `
    <div style="font-size:1.1rem;font-weight:700;">${escHtml(sub.username)}${isOwn ? ' <span style="color:rgba(167,139,250,0.45);font-size:0.8rem;">(you)</span>' : ''}</div>
    <div style="font-size:0.82rem;color:rgba(167,139,250,0.5);margin-top:2px;">${roleLabel}</div>`;

  const scoreEl = document.createElement('div');
  scoreEl.className = 'vote-score';
  scoreEl.id = `sub-score-${sub.id}`;
  const pts = (sub.upvotes * 10) - (sub.downvotes * 5);
  scoreEl.textContent = (pts >= 0 ? '+' : '') + pts + ' pts';

  header.appendChild(rankEl);
  header.appendChild(av);
  header.appendChild(info);
  header.appendChild(scoreEl);

  // ── Audio Player ──
  const playerWrap = document.createElement('div');
  playerWrap.className = 'audio-player';

  const audio = new Audio(assetUrl(sub.audioUrl));
  audio.preload = 'metadata';
  audioPlayers[sub.id] = audio;

  const playBtn = document.createElement('button');
  playBtn.className = 'play-btn';
  playBtn.innerHTML = '▶';
  playBtn.id = `play-${sub.id}`;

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

  // Events
  playBtn.addEventListener('click', () => {
    // Pause all others
    Object.entries(audioPlayers).forEach(([sid, a]) => {
      if (sid !== sub.id && !a.paused) {
        a.pause();
        const pb = document.getElementById(`play-${sid}`);
        if (pb) pb.innerHTML = '▶';
      }
    });
    if (audio.paused) { audio.play(); playBtn.innerHTML = '⏸'; }
    else { audio.pause(); playBtn.innerHTML = '▶'; }
  });

  audio.ontimeupdate = () => {
    if (!audio.duration) return;
    const pct = (audio.currentTime / audio.duration) * 100;
    const f = document.getElementById(`fill-${sub.id}`);
    const t = document.getElementById(`time-${sub.id}`);
    if (f) f.style.width = pct + '%';
    if (t) t.textContent = formatTime(audio.currentTime);
  };

  audio.onended = () => { playBtn.innerHTML = '▶'; fill.style.width = '0%'; };

  progressWrap.addEventListener('click', (e) => {
    if (!audio.duration) return;
    const rect = progressWrap.getBoundingClientRect();
    audio.currentTime = ((e.clientX - rect.left) / rect.width) * audio.duration;
  });

  playerWrap.appendChild(playBtn);
  playerWrap.appendChild(progressWrap);
  playerWrap.appendChild(timeEl);

  // ── Vote Buttons ──
  const voteRow = document.createElement('div');
  voteRow.className = 'vote-row';
  voteRow.id = `vote-row-${sub.id}`;

  if (isOwn) {
    voteRow.innerHTML = `<span style="font-size:0.82rem;color:rgba(167,139,250,0.45);font-style:italic;">You can't vote on your own recording</span>`;
  } else {
    const upBtn = document.createElement('button');
    upBtn.className = 'vote-btn';
    upBtn.id = `up-${sub.id}`;
    upBtn.innerHTML = `👍 <span class="vote-count" id="up-count-${sub.id}">${sub.upvotes}</span>`;
    upBtn.addEventListener('click', () => castVote(sub.id, 'up'));

    const downBtn = document.createElement('button');
    downBtn.className = 'vote-btn';
    downBtn.id = `down-${sub.id}`;
    downBtn.innerHTML = `👎 <span class="vote-count" id="down-count-${sub.id}">${sub.downvotes}</span>`;
    downBtn.addEventListener('click', () => castVote(sub.id, 'down'));

    voteRow.appendChild(upBtn);
    voteRow.appendChild(downBtn);
  }

  // ── Assemble ──
  card.appendChild(header);
  card.appendChild(playerWrap);
  card.appendChild(voteRow);

  return card;
}

// ─── Voting ────────────────────────────────────────────────────
function castVote(submissionId, voteType) {
  const prev = myVotes[submissionId];

  // Toggle off if same
  if (prev === voteType) {
    myVotes[submissionId] = null;
    socket.emit('vote', { submissionId, voteType: null });
  } else {
    myVotes[submissionId] = voteType;
    socket.emit('vote', { submissionId, voteType });
  }

  // Optimistic UI update
  const upBtn   = document.getElementById(`up-${submissionId}`);
  const downBtn = document.getElementById(`down-${submissionId}`);
  const newVote = myVotes[submissionId];

  if (upBtn)   upBtn.className   = 'vote-btn' + (newVote === 'up' ? ' up-active' : '');
  if (downBtn) downBtn.className = 'vote-btn' + (newVote === 'down' ? ' down-active' : '');
}

// ─── Update Vote Counts (from server) ─────────────────────────
function updateVoteCounts(subs) {
  subs.forEach((sub, idx) => {
    const upCount   = document.getElementById(`up-count-${sub.id}`);
    const downCount = document.getElementById(`down-count-${sub.id}`);
    const scoreEl   = document.getElementById(`sub-score-${sub.id}`);

    if (upCount)   upCount.textContent   = sub.upvotes;
    if (downCount) downCount.textContent = sub.downvotes;
    if (scoreEl) {
      const pts = (sub.upvotes * 10) - (sub.downvotes * 5);
      scoreEl.textContent = (pts >= 0 ? '+' : '') + pts + ' pts';
    }
  });
}

// ─── Leaderboard ───────────────────────────────────────────────
function renderLeaderboard(scores) {
  if (!leaderboard) return;
  leaderboard.innerHTML = '';

  if (!scores || scores.length === 0) return;

  // Show winner
  if (scores[0]) {
    winnerBox.style.display = 'block';
    winnerName.textContent = scores[0].username;
  }

  scores.forEach((entry, idx) => {
    const item = document.createElement('div');
    item.className = 'lb-item';

    const medals = ['🥇','🥈','🥉'];
    const pos = document.createElement('div');
    pos.className = 'lb-pos';
    pos.textContent = medals[idx] || `#${idx+1}`;

    const av = makeAvatar(entry.username, 'avatar-sm');

    const name = document.createElement('div');
    name.className = 'lb-name';
    name.textContent = entry.username;
    if (isCurrentUser(entry)) {
      name.innerHTML += ' <span style="color:rgba(167,139,250,0.45);font-size:0.75rem;">(you)</span>';
    }

    const scoreWrap = document.createElement('div');
    scoreWrap.style.textAlign = 'right';
    const score = document.createElement('div');
    score.className = 'lb-score';
    score.textContent = entry.score;
    const pts = document.createElement('div');
    pts.className = 'lb-pts';
    pts.textContent = 'pts';
    scoreWrap.appendChild(score);
    scoreWrap.appendChild(pts);

    item.appendChild(pos);
    item.appendChild(av);
    item.appendChild(name);
    item.appendChild(scoreWrap);
    leaderboard.appendChild(item);
  });

  syncWinnerDownloadState();
}

// ─── Beat volume slider + remix ────────────────────────────────
let _remixDebounce = null;
document.getElementById('beat-vol-slider')?.addEventListener('input', (e) => {
  const pct = Math.round(parseFloat(e.target.value) * 100);
  const lbl = document.getElementById('beat-vol-label');
  if (lbl) lbl.textContent = pct + '%';

  // Auto-remix with debounce (500ms after user stops dragging)
  clearTimeout(_remixDebounce);
  _remixDebounce = setTimeout(() => {
    if (!_lastMixSubs) return;
    const btn = document.getElementById('remix-btn');
    if (btn) { btn.disabled = true; btn.textContent = '↺ Mixing...'; }
    if (_isPlaying) {
      _isPlaying = false;
      if (_playbackSource) { try { _playbackSource.stop(); } catch {} _playbackSource = null; }
      const playBtn = document.getElementById('final-play-btn');
      if (playBtn) playBtn.innerHTML = '▶';
    }
    buildFinalSong(_lastMixSubs, _lastMixBeatType, _lastMixCustomUrl, getBeatVolume())
      .then(() => { if (btn) { btn.disabled = false; btn.textContent = '↺ Remix'; } })
      .catch(err => { showToast('Action failed: ' + err.message, 'error'); if (btn) { btn.disabled = false; btn.textContent = '↺ Remix'; } });
  }, 500);
});

document.getElementById('remix-btn')?.addEventListener('click', () => {
  if (!_lastMixSubs) return;
  const btn = document.getElementById('remix-btn');
  btn.disabled = true; btn.textContent = '↺ Mixing...';
  clearResultsAudio();

  buildFinalSong(_lastMixSubs, _lastMixBeatType, _lastMixCustomUrl, getBeatVolume())
    .then(() => { btn.disabled = false; btn.textContent = '↺ Remix'; _playbackOffset = 0; })
    .catch(e => { showToast('Remix failed: ' + e.message, 'error'); btn.disabled = false; btn.textContent = '↺ Remix'; });
});
// Controls are shown based on room-joined state

leaveBtn.addEventListener('click', leaveResultsRoom);
guestLeaveBtn.addEventListener('click', leaveResultsRoom);

socket.on('error', ({ message }) => {
  if (message.includes('host')) {
    setHostControls(false);
  }
  showToast('⚠️ ' + message, 'error');
});

// ─── Helpers ───────────────────────────────────────────────────
function formatTime(s) {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2,'0')}`;
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ─── Final Song Mixer ──────────────────────────────────────────
function getBeatVolume() {
  const s = document.getElementById('beat-vol-slider');
  return s ? parseFloat(s.value) : 0.5;
}

function autoMix(subs, beatType, customBeatUrl) {
  const wrap      = document.getElementById('final-song-wrap');
  const indicator = document.getElementById('mix-indicator');
  const volRow    = document.getElementById('beat-vol-row');
  const remixBtn  = document.getElementById('remix-btn');

  if (wrap)      wrap.style.display = 'none';
  if (indicator) indicator.style.display = 'flex';
  if (volRow)    volRow.style.display = 'none';
  if (remixBtn)  remixBtn.style.display = 'none';

  _lastMixSubs      = subs;
  _lastMixBeatType  = beatType;
  _lastMixCustomUrl = customBeatUrl;
  _decodedCache     = {};
  _beatBufCache     = null;

  buildFinalSong(subs, beatType, customBeatUrl, getBeatVolume())
    .then(() => {
      if (indicator) indicator.style.display = 'none';
      if (wrap)      wrap.style.display = 'block';
      if (volRow)    volRow.style.display = 'flex';
      if (remixBtn)  remixBtn.style.display = '';
    })
    .catch(e => {
      console.error('[MIX ERROR]', e);
      showToast('Final mix failed: ' + (e?.message || String(e)), 'error');
      if (indicator) indicator.style.display = 'none';
    });
}

async function buildFinalSong(subs, beatType, customBeatUrl, beatVolume) {
  console.log('[MIX] start', { subs: subs?.length, beatType, customBeatUrl, beatVolume });
  // ── Arrangement in real seconds (no bars) ─────────────────
  const chorus = subs.find(s => s.role === 'chorus');
  const verses = subs.filter(s => s.role !== 'chorus')
    .sort((a, b) => (a.verseNum || 0) - (b.verseNum || 0));

  const INTRO = 0;
  const arrangement = [];
  let cursor = INTRO;

  for (let i = 0; i < verses.length; i++) {
    const dur = verses[i].recordDuration || 15;
    arrangement.push({ label: `Verse ${verses[i].verseNum}`, sub: verses[i], start: cursor, dur });
    cursor += dur;
    if (chorus) {
      const cdur = chorus.recordDuration || 20;
      arrangement.push({ label: 'Chorus', sub: chorus, start: cursor, dur: cdur });
      cursor += cdur;
    }
  }
  if (verses.length === 0 && chorus) {
    const cdur = chorus.recordDuration || 20;
    arrangement.push({ label: 'Chorus', sub: chorus, start: cursor, dur: cdur });
    cursor += cdur;
  }
  const totalDuration = cursor + 1;
  console.log('[MIX] arrangement', arrangement.map(a => a.label), 'totalDuration', totalDuration);

  // ── Decode vocals ──────────────────────────────────────────
  // Use a temporary AudioContext just for decoding
  const decodeCtx = new AudioContext();
  await Promise.all(subs.map(async s => {
    if (_decodedCache[s.id]) return;
    try {
      const r = await fetch(assetUrl(s.audioUrl));
      const ab = await r.arrayBuffer();
      // decodeAudioData returns a buffer not tied to the context
      _decodedCache[s.id] = await decodeCtx.decodeAudioData(ab);
    } catch (e) { console.warn('vocal decode failed', e); }
  }));

  // ── Decode custom beat ─────────────────────────────────────
  if (customBeatUrl && !_beatBufCache) {
    try {
      const r = await fetch(assetUrl(customBeatUrl));
      const ab = await r.arrayBuffer();
      _beatBufCache = await decodeCtx.decodeAudioData(ab);
    } catch (e) { console.warn('beat decode failed', e); _beatBufCache = null; }
  }

  const sr = decodeCtx.sampleRate;
  decodeCtx.close();
  console.log('[MIX] decoded vocals:', Object.keys(_decodedCache).length, 'sr:', sr);

  // ── Offline render ─────────────────────────────────────────
  console.log('[MIX] creating OfflineAudioContext, samples:', Math.ceil(totalDuration * sr));
  const offline = new OfflineAudioContext(2, Math.ceil(totalDuration * sr), sr);

  // Beat
  const bpm = BEAT_META[beatType]?.bpm || 95;
  const pat = PATTERNS[beatType] || PATTERNS.hiphop;
  if (_beatBufCache) {
    _loopBuffer(offline, _beatBufCache, 0, totalDuration, beatVolume);
  } else {
    renderBeatToOffline(offline, pat, bpm, totalDuration, beatVolume);
  }

  // Vocals
  const tracklist = [];
  for (const seg of arrangement) {
    if (!seg.sub || !_decodedCache[seg.sub.id]) continue;
    const vocalBuffer = _decodedCache[seg.sub.id];
    const vocalDuration = Math.min(seg.dur || 0, vocalBuffer.duration || 0);
    if (vocalDuration <= 0) continue;
    const src = offline.createBufferSource();
    src.buffer = vocalBuffer;
    const g = offline.createGain(); g.gain.value = 1.0;
    src.connect(g); g.connect(offline.destination);
    src.start(seg.start, 0, vocalDuration);
    tracklist.push(`${seg.label}: ${seg.sub.username} @ ${formatTime(seg.start)}`);
  }

  console.log('[MIX] calling startRendering...');
  const rendered = await offline.startRendering();
  console.log('[MIX] rendered! duration:', rendered.duration);

  // ── Player — play directly from AudioBuffer, no WAV encoding ──
  // WAV encoding blocks the main thread for large buffers.
  // Instead we play via a live AudioContext.
  // Store rendered buffer for playback
  _renderedBuffer = rendered;
  _playbackCtx = null;
  _playbackSource = null;
  _playbackStartTime = 0;
  _playbackOffset = 0;
  _isPlaying = false;

  const totalSec = rendered.duration;
  const playBtn = document.getElementById('final-play-btn');
  const fill    = document.getElementById('final-fill');
  const timeEl  = document.getElementById('final-time');
  const dl      = document.getElementById('final-download');

  // Offer WebM download
  if (dl) {
    dl.style.display = '';
    dl.textContent = '⬇ Download';
    dl.disabled = false;
    dl.onclick = async (e) => {
      e.preventDefault();
      dl.disabled = true;
      dl.textContent = '⏳ Creating...';
      try {
        await createWebMDownloadSafe(rendered, (progress) => {
          const pct = Math.max(1, Math.min(100, Math.round(progress * 100)));
          dl.textContent = `⏳ Exporting ${pct}%`;
        });
        dl.textContent = '⬇ Download';
        dl.disabled = false;
      } catch (err) {
        showToast('Download failed: ' + err.message, 'error');
        dl.textContent = '⬇ Download';
        dl.disabled = false;
      }
    };
  }

  let rafId = null;
  function updateProgress() {
    if (!_isPlaying || !_playbackCtx) return;
    const elapsed = _playbackOffset + (_playbackCtx.currentTime - _playbackStartTime);
    const clamped = Math.min(elapsed, totalSec);
    if (fill) fill.style.width = (clamped / totalSec * 100) + '%';
    if (timeEl) timeEl.textContent = formatTime(clamped);
    if (clamped < totalSec) rafId = requestAnimationFrame(updateProgress);
    else stopPlayback();
  }

  function stopPlayback() {
    _isPlaying = false;
    if (_playbackSource) { try { _playbackSource.stop(); } catch {} _playbackSource = null; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    if (playBtn) playBtn.innerHTML = '▶';
  }

  function startPlayback(fromOffset) {
    if (_playbackCtx) { try { _playbackCtx.close(); } catch {} }
    _playbackCtx = new AudioContext();
    _playbackSource = _playbackCtx.createBufferSource();
    _playbackSource.buffer = _renderedBuffer;
    _playbackSource.connect(_playbackCtx.destination);
    _playbackOffset = fromOffset;
    _playbackStartTime = _playbackCtx.currentTime;
    _playbackSource.start(0, fromOffset);
    _isPlaying = true;
    _playbackSource.onended = () => { if (_isPlaying) stopPlayback(); };
    rafId = requestAnimationFrame(updateProgress);
    if (playBtn) playBtn.innerHTML = '⏸';
  }

  if (playBtn) playBtn.onclick = () => {
    Object.values(audioPlayers).forEach(a => a.pause());
    document.querySelectorAll('.play-btn').forEach(b => { b.innerHTML = '▶'; });
    if (_isPlaying) { stopPlayback(); }
    else { startPlayback(_playbackOffset); }
  };

  const pw = document.getElementById('final-progress-wrap');
  if (pw) pw.onclick = (e) => {
    const rect = pw.getBoundingClientRect();
    const newOffset = ((e.clientX - rect.left) / rect.width) * totalSec;
    _playbackOffset = Math.max(0, Math.min(newOffset, totalSec));
    if (_isPlaying) { stopPlayback(); startPlayback(_playbackOffset); }
    else {
      if (fill) fill.style.width = (_playbackOffset / totalSec * 100) + '%';
      if (timeEl) timeEl.textContent = formatTime(_playbackOffset);
    }
  };

  if (timeEl) timeEl.textContent = formatTime(0);
  if (fill) fill.style.width = '0%';

  const tl = document.getElementById('mix-tracklist');
  if (tl) tl.innerHTML = tracklist.map(t =>
    `<span style="background:rgba(200,255,0,0.08);border:1px solid rgba(200,255,0,0.2);border-radius:4px;padding:2px 8px;">${t}</span>`
  ).join('');

  refreshDownloadButton();
  if (isHost) {
    maybeStartHostedExport();
  }
}

window.addEventListener('beforeunload', () => {
  clearResultsAudio();
  if (typeof destroyChat === 'function') destroyChat();
});

// Loop an AudioBuffer across [0, totalDuration] in an OfflineAudioContext
function _loopBuffer(offline, buf, startOffset, totalDuration, volume) {
  const dur = buf.duration;
  if (dur <= 0) return;
  let dst = 0;
  let src0 = startOffset % dur;
  let remaining = totalDuration;
  while (remaining > 0.001) {
    const chunk = Math.min(remaining, dur - src0);
    if (chunk <= 0) { src0 = 0; continue; }
    const node = offline.createBufferSource();
    node.buffer = buf;
    const g = offline.createGain(); g.gain.value = volume;
    node.connect(g); g.connect(offline.destination);
    node.start(dst, src0, chunk);
    dst += chunk;
    remaining -= chunk;
    src0 = 0;
  }
}

function renderBeatToOffline(offline, pat, bpm, duration, volume) {
  const stepDur = (60 / bpm) / 4;
  const totalSteps = Math.ceil(duration / stepDur);
  const masterGain = offline.createGain();
  masterGain.gain.value = volume !== undefined ? volume : 0.5;
  masterGain.connect(offline.destination);

  for (let s = 0; s < totalSteps; s++) {
    const t = s * stepDur;
    const idx = s % 16;
    if (pat.kick[idx])  scheduleKick(offline, masterGain, t);
    if (pat.snare[idx]) scheduleSnare(offline, masterGain, t);
    if (pat.hihat[idx]) scheduleHihat(offline, masterGain, t);
  }
}

function scheduleKick(ctx, dest, t) {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.connect(g); g.connect(dest);
  osc.frequency.setValueAtTime(160, t);
  osc.frequency.exponentialRampToValueAtTime(0.001, t + 0.55);
  g.gain.setValueAtTime(1.2, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
  osc.start(t); osc.stop(t + 0.6);
}

function scheduleSnare(ctx, dest, t) {
  const dur = 0.18;
  const buf = ctx.createBuffer(1, ctx.sampleRate * dur, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const src = ctx.createBufferSource(); src.buffer = buf;
  const filt = ctx.createBiquadFilter(); filt.type = 'bandpass'; filt.frequency.value = 3000;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.7, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  src.connect(filt); filt.connect(g); g.connect(dest);
  src.start(t); src.stop(t + dur);
}

function scheduleHihat(ctx, dest, t) {
  const dur = 0.045;
  const buf = ctx.createBuffer(1, ctx.sampleRate * dur, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const src = ctx.createBufferSource(); src.buffer = buf;
  const filt = ctx.createBiquadFilter(); filt.type = 'highpass'; filt.frequency.value = 8000;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.35, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  src.connect(filt); filt.connect(g); g.connect(dest);
  src.start(t);
}


// ── WebM Video Creator with Static Image ──────────────────────
async function createWebMDownload(audioBuffer) {
  try {
    console.log('[WebM Export] Starting...');
    
    // Load the static image
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const imgLoaded = new Promise((resolve, reject) => {
      img.onload = () => {
        console.log('[WebM Export] Image loaded:', img.width, 'x', img.height);
        resolve();
      };
      img.onerror = () => {
        console.error('[WebM Export] Image load failed');
        reject(new Error('Failed to load image'));
      };
    });
    img.src = '/assets/microfon.jpeg';
    await imgLoaded;

    // Create canvas with image - Full HD resolution
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = 1080;
    const ctx = canvas.getContext('2d', { 
      alpha: false, 
      willReadFrequently: false,
      desynchronized: false // Better quality rendering
    });
    
    // Enable maximum image quality settings
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    
    // Use better quality rendering
    ctx.quality = 'best';
    
    // Calculate image position for fullscreen cover (no padding)
    // Use Math.max instead of Math.min to cover the entire canvas
    const scale = Math.max(canvas.width / img.width, canvas.height / img.height);
    const x = (canvas.width - img.width * scale) / 2;
    const y = (canvas.height - img.height * scale) / 2;
    
    // Draw background once with high quality
    ctx.fillStyle = '#1a0b2e';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    
    // Draw image fullscreen (cover mode) with maximum quality
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, x, y, img.width * scale, img.height * scale);
    ctx.restore();

    // Get canvas stream (video) - 5 fps for better quality while keeping speed
    const canvasStream = canvas.captureStream(5); // 5 fps - good balance
    
    // Create audio context and stream
    const audioCtx = new AudioContext();
    const sourceNode = audioCtx.createBufferSource();
    sourceNode.buffer = audioBuffer;
    
    const mediaStreamDest = audioCtx.createMediaStreamDestination();
    sourceNode.connect(mediaStreamDest);
    
    // Combine video and audio streams
    const videoTrack = canvasStream.getVideoTracks()[0];
    const audioTrack = mediaStreamDest.stream.getAudioTracks()[0];
    const combinedStream = new MediaStream([videoTrack, audioTrack]);
    
    // Create MediaRecorder with optimized settings for faster encoding
    let mimeType = 'video/webm;codecs=vp8,opus'; // VP8 is faster than VP9
    let videoBitsPerSecond = 15000000; // 15 Mbps - much higher quality for Full HD
    
    // Try VP8 first (faster), fallback to VP9 if not supported
    if (!MediaRecorder.isTypeSupported(mimeType)) {
      mimeType = 'video/webm;codecs=vp9,opus';
      videoBitsPerSecond = 12000000; // 12 Mbps for VP9 (better compression)
    }
    
    const mediaRecorder = new MediaRecorder(combinedStream, {
      mimeType: mimeType,
      videoBitsPerSecond: videoBitsPerSecond,
      audioBitsPerSecond: 256000 // 256 kbps audio for best quality
    });
    
    const chunks = [];
    
    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) {
        chunks.push(e.data);
      }
    };
    
    mediaRecorder.onstop = () => {
      const blob = new Blob(chunks, { type: 'video/webm' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'beatcollab-mix.webm';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Video downloaded! 🎥', 'success');
      
      // Cleanup
      audioCtx.close();
      videoTrack.stop();
      audioTrack.stop();
    };
    
    // Request data more frequently for faster processing
    mediaRecorder.start(100); // Get data every 100ms
    sourceNode.start(0);
    
    // Stop recording after the audio duration
    const duration = audioBuffer.duration * 1000;
    setTimeout(() => {
      mediaRecorder.stop();
    }, duration + 100);
    
  } catch (error) {
    console.error('[WebM Export Error]', error);
    throw error;
  }
}

async function createWebMDownloadSafe(audioBuffer, onProgress) {
  console.log('[WebM Export] Starting...');

  if (typeof MediaRecorder === 'undefined') {
    throw new Error('This browser does not support MediaRecorder exports');
  }

  const EXPORT_WIDTH = 1280;
  const EXPORT_HEIGHT = 720;

  const preferredFormats = [
    { mimeType: 'video/webm;codecs=vp8,opus', videoBitsPerSecond: 6000000 },
    { mimeType: 'video/webm;codecs=vp9,opus', videoBitsPerSecond: 4500000 },
    { mimeType: 'video/webm', videoBitsPerSecond: 4000000 },
  ];
  const exportFormat = preferredFormats.find((format) => MediaRecorder.isTypeSupported(format.mimeType));
  if (!exportFormat) {
    throw new Error('This browser cannot export WebM video');
  }

  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = '/assets/microfon.jpeg';
  });

  const canvas = document.createElement('canvas');
  canvas.width = EXPORT_WIDTH;
  canvas.height = EXPORT_HEIGHT;
  const ctx = canvas.getContext('2d', {
    alpha: false,
    willReadFrequently: false,
    desynchronized: false,
  });
  if (!ctx) {
    throw new Error('Canvas export is unavailable');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const scale = Math.max(canvas.width / img.width, canvas.height / img.height);
  const x = (canvas.width - img.width * scale) / 2;
  const y = (canvas.height - img.height * scale) / 2;

  ctx.fillStyle = '#1a0b2e';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, x, y, img.width * scale, img.height * scale);

  if (typeof canvas.captureStream !== 'function') {
    throw new Error('This browser cannot capture the final mix canvas');
  }

  const canvasStream = canvas.captureStream(5);
  const audioCtx = new AudioContext();
  const sourceNode = audioCtx.createBufferSource();
  sourceNode.buffer = audioBuffer;

  const mediaStreamDest = audioCtx.createMediaStreamDestination();
  sourceNode.connect(mediaStreamDest);

  const videoTrack = canvasStream.getVideoTracks()[0];
  const audioTrack = mediaStreamDest.stream.getAudioTracks()[0];
  if (!videoTrack || !audioTrack) {
    try { await audioCtx.close(); } catch {}
    throw new Error('Missing audio or video track for export');
  }

  const combinedStream = new MediaStream([videoTrack, audioTrack]);
  const mediaRecorder = new MediaRecorder(combinedStream, {
    mimeType: exportFormat.mimeType,
    videoBitsPerSecond: exportFormat.videoBitsPerSecond,
    audioBitsPerSecond: 256000,
  });

  await audioCtx.resume();

  const chunks = [];
  await new Promise((resolve, reject) => {
    let cleanedUp = false;
    let progressTimer = null;
    let forceStopTimer = null;
    const startedAt = Date.now();
    const totalMs = Math.max(250, Math.ceil(audioBuffer.duration * 1000));

    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = null;
      }
      if (forceStopTimer) {
        clearTimeout(forceStopTimer);
        forceStopTimer = null;
      }
      try { combinedStream.getTracks().forEach((track) => track.stop()); } catch {}
      try { await audioCtx.close(); } catch {}
    };

    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        chunks.push(event.data);
      }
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

      const blob = new Blob(chunks, { type: exportFormat.mimeType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'beatcollab-mix.webm';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);

      await cleanup();
      showToast('Video downloaded! ðŸŽ¥', 'success');
      resolve();
    };

    sourceNode.onended = () => {
      if (mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
      }
    };

    if (typeof onProgress === 'function') {
      onProgress(0);
      progressTimer = window.setInterval(() => {
        const elapsed = Date.now() - startedAt;
        onProgress(Math.min(elapsed / totalMs, 0.99));
      }, 250);
    }

    mediaRecorder.start(250);
    sourceNode.start(0);
    forceStopTimer = window.setTimeout(() => {
      if (mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
      }
    }, totalMs + 1500);
  });
}

async function createWebMBlob(audioBuffer, onProgress) {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('This browser does not support MediaRecorder exports');
  }

  const EXPORT_WIDTH = 1280;
  const EXPORT_HEIGHT = 720;

  const preferredFormats = [
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm', videoBitsPerSecond: 6000000 },
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm', videoBitsPerSecond: 4500000 },
    { mimeType: 'video/webm', extension: 'webm', videoBitsPerSecond: 4000000 },
  ];
  const exportFormat = preferredFormats.find((format) => MediaRecorder.isTypeSupported(format.mimeType));
  if (!exportFormat) {
    throw new Error('This browser cannot export WebM video');
  }

  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = '/assets/microfon.jpeg';
  });

  const canvas = document.createElement('canvas');
  canvas.width = EXPORT_WIDTH;
  canvas.height = EXPORT_HEIGHT;
  const ctx = canvas.getContext('2d', {
    alpha: false,
    willReadFrequently: false,
    desynchronized: false,
  });
  if (!ctx) {
    throw new Error('Canvas export is unavailable');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const scale = Math.max(canvas.width / img.width, canvas.height / img.height);
  const x = (canvas.width - img.width * scale) / 2;
  const y = (canvas.height - img.height * scale) / 2;

  ctx.fillStyle = '#1a0b2e';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, x, y, img.width * scale, img.height * scale);

  if (typeof canvas.captureStream !== 'function') {
    throw new Error('This browser cannot capture the final mix canvas');
  }

  const canvasStream = canvas.captureStream(5);
  const audioCtx = new AudioContext();
  const sourceNode = audioCtx.createBufferSource();
  sourceNode.buffer = audioBuffer;

  const mediaStreamDest = audioCtx.createMediaStreamDestination();
  sourceNode.connect(mediaStreamDest);

  const videoTrack = canvasStream.getVideoTracks()[0];
  const audioTrack = mediaStreamDest.stream.getAudioTracks()[0];
  if (!videoTrack || !audioTrack) {
    try { await audioCtx.close(); } catch {}
    throw new Error('Missing audio or video track for export');
  }

  const combinedStream = new MediaStream([videoTrack, audioTrack]);
  const mediaRecorder = new MediaRecorder(combinedStream, {
    mimeType: exportFormat.mimeType,
    videoBitsPerSecond: exportFormat.videoBitsPerSecond,
    audioBitsPerSecond: 256000,
  });

  await audioCtx.resume();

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
      if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = null;
      }
      if (forceStopTimer) {
        clearTimeout(forceStopTimer);
        forceStopTimer = null;
      }
      try { combinedStream.getTracks().forEach((track) => track.stop()); } catch {}
      try { await audioCtx.close(); } catch {}
    };

    mediaRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        chunks.push(event.data);
      }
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
      if (mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
      }
    };

    if (typeof onProgress === 'function') {
      onProgress(0);
      progressTimer = window.setInterval(() => {
        const elapsed = Date.now() - startedAt;
        onProgress(Math.min(elapsed / totalMs, 0.99));
      }, 250);
    }

    mediaRecorder.start(250);
    sourceNode.start(0);
    forceStopTimer = window.setTimeout(() => {
      if (mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
      }
    }, totalMs + 1500);
  });

  return { blob, extension: exportFormat.extension };
}

async function createWaveDownload(audioBuffer) {
  console.log('[WAV Export] Starting...');
  const wavBlob = audioBufferToWavBlob(audioBuffer);
  downloadBlob(wavBlob, 'beatcollab-mix.wav');
  showToast('Audio downloaded!', 'success');
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function audioBufferToWavBlob(audioBuffer) {
  const wavBuffer = encodeWavFromAudioBuffer(audioBuffer);
  return new Blob([wavBuffer], { type: 'audio/wav' });
}

function encodeWavFromAudioBuffer(audioBuffer) {
  const numChannels = audioBuffer.numberOfChannels;
  const sampleRate = audioBuffer.sampleRate;
  const format = 1;
  const bitDepth = 16;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const frameCount = audioBuffer.length;
  const dataSize = frameCount * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, format, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  const channels = [];
  for (let channel = 0; channel < numChannels; channel++) {
    channels.push(audioBuffer.getChannelData(channel));
  }

  let offset = 44;
  for (let frame = 0; frame < frameCount; frame++) {
    for (let channel = 0; channel < numChannels; channel++) {
      const sample = Math.max(-1, Math.min(1, channels[channel][frame] || 0));
      const intSample = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      view.setInt16(offset, intSample, true);
      offset += bytesPerSample;
    }
  }

  return buffer;
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}
