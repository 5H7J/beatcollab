/**
 * BeatCollab — Lobby Page
 * Handles room creation/joining, the waiting room, reconnects and beat previews.
 */
if (!requireAuth()) throw new Error('Not authenticated');

const AudioEngine = window.BeatCollabAudio;
const user = getUser();
document.getElementById('nav-username').textContent = user.username;

const ROOM_STORAGE_KEY = 'bc_room';

// ─── State ─────────────────────────────────────────────────────
let socket = null;
let currentRoom = null;
let selectedBeat = null;
let isHost = false;
let customBeatUrl = null;
let customBeatName = null;
let startingRound = false;
let pendingRejoin = sessionStorage.getItem(ROOM_STORAGE_KEY) || '';

// ─── Beat preview ──────────────────────────────────────────────
const previewEngine = new AudioEngine.BeatEngine();
previewEngine.setVolume(0.42);
let previewTimer = null;

function stopPreview() {
  if (previewTimer) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
  previewEngine.stop();
}

async function previewBeat(beatType) {
  if (!beatType || beatType === 'custom') return;
  stopPreview();
  try {
    await previewEngine.load(beatType, null);
    await previewEngine.start(0);
    previewTimer = window.setTimeout(stopPreview, 4200);
  } catch (_) { /* preview is optional */ }
}

// ─── Custom beat file picker ───────────────────────────────────
document.getElementById('custom-beat-file')?.addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file) return;

  stopPreview();
  const nameNode = document.getElementById('custom-beat-name');
  nameNode.textContent = 'Uploading...';

  document.querySelectorAll('.beat-card').forEach(card => card.classList.remove('selected'));
  document.getElementById('custom-beat-card').classList.add('selected');
  selectedBeat = 'custom';

  try {
    const form = new FormData();
    form.append('beat', file);
    const response = await fetch(apiUrl('/api/audio/upload-beat'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + getToken() },
      body: form,
    });
    if (!response.ok) throw new Error('Upload failed');
    const data = await response.json();
    customBeatUrl = data.url;
    customBeatName = file.name.replace(/\.[^.]+$/, '');
    nameNode.textContent = file.name;
    unlockCreateSection();
    showToast('Beat locked in!', 'success');
  } catch (error) {
    showToast('Beat upload failed: ' + error.message, 'error');
    nameNode.textContent = 'Upload failed — try again';
    customBeatUrl = null;
  }
});

// ─── Socket ────────────────────────────────────────────────────
socket = createSocket({ auth: { token: getToken() } });

socket.on('connect', () => {
  if (pendingRejoin) {
    socket.emit('join-room', { roomCode: pendingRejoin });
  }
});

socket.on('connect_error', (err) => {
  showToast('Connection dropped: ' + err.message, 'error');
  if (err.message.includes('token') || err.message.includes('auth')) {
    clearAuth();
    window.location.href = '/';
  }
});

socket.on('error', ({ message }) => {
  showToast(message, 'error');
  if (/room not found/i.test(message)) {
    pendingRejoin = '';
    sessionStorage.removeItem(ROOM_STORAGE_KEY);
    finishLobbyReturn();
  }
  if (startingRound) resetStartButton();
});

// ─── Room events ───────────────────────────────────────────────
function enterRoom(room, { rejoined = false } = {}) {
  if (!room) return;

  if (room.state === 'recording') {
    window.location.href = `/game.html?room=${room.code}&beat=${room.beatType || 'hiphop'}&round=${room.round || 1}`;
    return;
  }
  if (room.state === 'results') {
    window.location.href = `/results.html?room=${room.code}&round=${room.round || 1}`;
    return;
  }

  pendingRejoin = room.code;
  sessionStorage.setItem(ROOM_STORAGE_KEY, room.code);
  currentRoom = room;
  isHost = !!room.players?.find(p => isCurrentUser(p))?.isHost;
  showWaitingRoom(room);

  if (rejoined) showToast('Back in room ' + room.code, 'success');
  else showToast('Room is live! Code: ' + room.code, 'success');
  initChat(socket, room.code);
}

socket.on('room-created', ({ room }) => enterRoom(room));
socket.on('room-joined', ({ room, rejoined }) => enterRoom(room, { rejoined: !!rejoined }));

socket.on('room-state', ({ room }) => {
  if (!room) return;
  if (room.state !== 'lobby') {
    enterRoom(room);
    return;
  }
  currentRoom = room;
  updateWaitingRoom(room);
});

socket.on('player-joined', ({ room }) => {
  if (!room) return;
  currentRoom = room;
  updateWaitingRoom(room);
  const newest = room.players?.[room.players.length - 1];
  if (newest && !isCurrentUser(newest)) showToast(newest.username + ' joined the room.');
});

socket.on('player-left', ({ room }) => {
  if (!room) {
    finishLobbyReturn();
    return;
  }
  currentRoom = room;
  updateWaitingRoom(room);
  showToast('A player left the room.');
});

socket.on('round-started', ({ room, beatType, round }) => {
  stopPreview();
  const code = room?.code || currentRoom?.code;
  if (!code) return;
  window.location.href = `/game.html?room=${code}&beat=${beatType || room?.beatType || 'hiphop'}&round=${round || room?.round || 1}`;
});

// ─── Beat selection ────────────────────────────────────────────
const BEAT_META = {
  hiphop: { tag: 'HH', name: 'Hip-Hop', bpm: '95 BPM' },
  trap: { tag: 'TR', name: 'Trap', bpm: '140 BPM' },
  lofi: { tag: 'LF', name: 'Lo-Fi', bpm: '85 BPM' },
};

document.querySelectorAll('.beat-card').forEach(card => {
  card.addEventListener('click', () => {
    document.querySelectorAll('.beat-card').forEach(other => other.classList.remove('selected'));
    card.classList.add('selected');
    selectedBeat = card.dataset.beat;
    unlockCreateSection();
    if (selectedBeat && selectedBeat !== 'custom') previewBeat(selectedBeat);
    else stopPreview();
  });
});

function unlockCreateSection() {
  const section = document.getElementById('create-locked-section');
  const createBtn = document.getElementById('create-btn');
  const card = document.getElementById('create-panel');

  if (section) section.classList.add('unlocked');
  if (createBtn) {
    createBtn.disabled = false;
    createBtn.textContent = 'Create room';
  }
  if (card) {
    card.classList.remove('beat-activated');
    void card.offsetWidth;
    card.classList.add('beat-activated');
  }
}

// ─── Create / join ─────────────────────────────────────────────
document.getElementById('create-btn').addEventListener('click', () => {
  if (!selectedBeat) return showToast('Pick your beat first!', 'error');
  if (selectedBeat === 'custom' && !customBeatUrl) {
    return showToast('Let the beat finish uploading first!', 'error');
  }
  stopPreview();
  socket.emit('create-room', {
    beatType: selectedBeat,
    customBeatUrl: customBeatUrl || null,
    customBeatName: customBeatName || null,
  });
});

document.getElementById('join-btn').addEventListener('click', () => {
  const code = document.getElementById('join-code').value.trim().toUpperCase();
  if (code.length < 4) return showToast('Enter a room code first!', 'error');
  stopPreview();
  pendingRejoin = code;
  socket.emit('join-room', { roomCode: code });
});

document.getElementById('join-code').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') document.getElementById('join-btn').click();
});

// ─── Start round ───────────────────────────────────────────────
function resetStartButton() {
  startingRound = false;
  const startBtn = document.getElementById('start-btn');
  if (!startBtn) return;
  startBtn.disabled = !currentRoom || currentRoom.players.length < 1;
  startBtn.textContent = 'Start round';
}

document.getElementById('start-btn').addEventListener('click', () => {
  if (!currentRoom || startingRound) return;
  if (currentRoom.players.length < 1) return showToast('You need at least 1 player to start!', 'error');
  startingRound = true;
  const startBtn = document.getElementById('start-btn');
  startBtn.disabled = true;
  startBtn.textContent = 'Starting...';
  stopPreview();
  socket.emit('start-round');
  window.setTimeout(() => { if (startingRound) resetStartButton(); }, 4000);
});

// ─── Copy code ─────────────────────────────────────────────────
async function copyRoomCode(code) {
  if (!code) return false;

  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(code);
    return true;
  }

  const input = document.createElement('input');
  input.type = 'text';
  input.value = code;
  input.setAttribute('readonly', '');
  input.style.position = 'fixed';
  input.style.opacity = '0';
  input.style.pointerEvents = 'none';
  document.body.appendChild(input);
  input.select();
  input.setSelectionRange(0, input.value.length);

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } finally {
    input.remove();
  }
  return copied;
}

document.getElementById('copy-code-btn').addEventListener('click', async () => {
  if (!currentRoom) return;
  try {
    const copied = await copyRoomCode(currentRoom.code);
    if (copied) showToast('Room code copied.', 'success');
    else showToast('Copy failed. Room code: ' + currentRoom.code, 'error');
  } catch (_) {
    showToast('Copy failed. Room code: ' + currentRoom.code, 'error');
  }
});

// ─── Logout ────────────────────────────────────────────────────
document.getElementById('logout-btn').addEventListener('click', () => {
  const finishLogout = () => {
    stopPreview();
    if (typeof destroyChat === 'function') destroyChat();
    sessionStorage.removeItem(ROOM_STORAGE_KEY);
    clearAuth();
    window.location.href = '/';
  };

  if (!currentRoom) {
    finishLogout();
    return;
  }

  socket.emit('leave-room', {}, finishLogout);
  window.setTimeout(finishLogout, 400);
});

// ─── Back to lobby ─────────────────────────────────────────────
function finishLobbyReturn() {
  stopPreview();
  document.body.classList.add('room-entering');

  setTimeout(() => {
    currentRoom = null;
    isHost = false;
    pendingRejoin = '';
    sessionStorage.removeItem(ROOM_STORAGE_KEY);
    document.body.classList.remove('room-active');
    document.body.classList.add('room-leaving');
    document.getElementById('waiting-panel').classList.add('hidden');
    if (typeof destroyChat === 'function') destroyChat();
    const joinCode = document.getElementById('join-code');
    if (joinCode) joinCode.value = '';
  }, 180);

  setTimeout(() => {
    document.body.classList.remove('room-entering');
    document.body.classList.remove('room-leaving');
  }, 700);
}

function leaveRoomToLobby() {
  if (!currentRoom) {
    finishLobbyReturn();
    return;
  }

  let finalized = false;
  const finalizeOnce = () => {
    if (finalized) return;
    finalized = true;
    finishLobbyReturn();
  };

  socket.emit('leave-room', {}, finalizeOnce);
  window.setTimeout(finalizeOnce, 400);
}

document.getElementById('back-to-lobby-btn')?.addEventListener('click', leaveRoomToLobby);
document.getElementById('back-to-lobby-btn-guest')?.addEventListener('click', leaveRoomToLobby);

// ─── Waiting room UI ───────────────────────────────────────────
function showWaitingRoom(room) {
  document.body.classList.add('room-entering');

  setTimeout(() => {
    document.body.classList.add('room-active');
    const waitingPanel = document.getElementById('waiting-panel');
    waitingPanel.classList.remove('hidden');

    const meta = BEAT_META[room.beatType] || BEAT_META.hiphop;
    const beatDisplayName = room.beatType === 'custom' && room.customBeatName
      ? room.customBeatName
      : `${meta.name} · ${meta.bpm}`;
    document.getElementById('room-beat-emoji').textContent = room.beatType === 'custom' ? 'OWN' : meta.tag;
    document.getElementById('room-beat-name').textContent = beatDisplayName;

    updateWaitingRoom(room);
  }, 180);

  setTimeout(() => {
    document.body.classList.remove('room-entering');
  }, 360);
}

function updateWaitingRoom(room) {
  currentRoom = room;
  document.getElementById('room-code-display').textContent = room.code;
  document.getElementById('player-count').textContent = room.players.length;
  const countLabel = document.getElementById('player-count-label');
  if (countLabel) countLabel.textContent = room.players.length === 1 ? 'player' : 'players';

  const me = room.players.find(p => isCurrentUser(p));
  isHost = me?.isHost ?? isHost;

  document.getElementById('host-controls').classList.toggle('hidden', !isHost);
  document.getElementById('guest-wait').classList.toggle('hidden', isHost);

  const startBtn = document.getElementById('start-btn');
  if (startBtn && !startingRound) {
    startBtn.disabled = room.players.length < 1;
    startBtn.textContent = 'Start round';
  }

  const list = document.getElementById('player-list');
  list.innerHTML = '';
  room.players.forEach(player => {
    const item = document.createElement('div');
    item.className = 'player-item' + (player.connected === false ? ' disconnected' : '');

    const avatar = makeAvatar(player.username);
    const info = document.createElement('div');
    info.className = 'player-info';
    const role = player.isHost ? 'Host' : 'Player';
    info.innerHTML = `
      <div class="player-name">${escHtml(player.username)}${isCurrentUser(player) ? ' <span class="you">(you)</span>' : ''}</div>
      <div class="player-role">${role}</div>
    `;

    const badge = document.createElement('span');
    if (player.connected === false) {
      badge.className = 'player-badge badge-waiting';
      badge.textContent = 'Away';
    } else if (player.isHost) {
      badge.className = 'player-badge badge-host';
      badge.textContent = 'Host';
    } else {
      badge.className = 'player-badge badge-ready';
      badge.textContent = 'Ready';
    }

    item.appendChild(avatar);
    item.appendChild(info);
    item.appendChild(badge);
    list.appendChild(item);
  });
}

function escHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
