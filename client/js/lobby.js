/**
 * BeatCollab — Lobby Page Script
 * Handles room creation/joining and the waiting room UI.
 */

if (!requireAuth()) throw new Error('Not authenticated');

const user = getUser();
document.getElementById('nav-username').textContent = '🎤 ' + user.username;

// ─── State ─────────────────────────────────────────────────────
let socket = null;
let currentRoom = null;
let selectedBeat = null;
let isHost = false;
let customBeatUrl = null;
let customBeatName = null; // original filename for display

// ─── Round duration slider ─────────────────────────────────────
// ─── Custom beat file picker ───────────────────────────────────
document.getElementById('custom-beat-file')?.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  document.getElementById('custom-beat-name').textContent = 'Uploading...';

  // Select the custom card
  document.querySelectorAll('.beat-card').forEach(c => c.classList.remove('selected'));
  document.getElementById('custom-beat-card').classList.add('selected');
  selectedBeat = 'custom';

  try {
    const form = new FormData();
    form.append('beat', file);
    const res = await fetch(apiUrl('/api/audio/upload-beat'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + getToken() },
      body: form,
    });
    if (!res.ok) throw new Error('Upload failed');
    const data = await res.json();
    customBeatUrl = data.url;
    customBeatName = file.name.replace(/\.[^.]+$/, '');
    document.getElementById('custom-beat-name').textContent = file.name;
    // unlock create section
    unlockCreateSection();
    showToast('Beat locked in!', 'success');
  } catch (err) {
    showToast('Beat upload failed: ' + err.message, 'error');
    document.getElementById('custom-beat-name').textContent = 'Upload failed - try again';
    customBeatUrl = null;
  }
});

// ─── Socket.io Connection ──────────────────────────────────────
socket = createSocket({ auth: { token: getToken() } });

socket.on('connect_error', (err) => {
  showToast('Connection dropped: ' + err.message, 'error');
  if (err.message.includes('token') || err.message.includes('auth')) {
    clearAuth(); window.location.href = '/';
  }
});

socket.on('error', ({ message }) => showToast('⚠️ ' + message, 'error'));

// ─── Room Events ───────────────────────────────────────────────
socket.on('room-created', ({ room }) => {
  currentRoom = room;
  isHost = !!room.players.find(p => isCurrentUser(p))?.isHost;
  showWaitingRoom(room);
  showToast('Room is live! Code: ' + room.code, 'success');
  initChat(socket, room.code);
});

socket.on('room-joined', ({ room }) => {
  currentRoom = room;
  isHost = !!room.players.find(p => isCurrentUser(p))?.isHost;
  showWaitingRoom(room);
  showToast('You dropped into room ' + room.code, 'success');
  initChat(socket, room.code);
});

socket.on('player-joined', ({ room }) => {
  currentRoom = room;
  updateWaitingRoom(room);
  const newP = room.players[room.players.length - 1];
  showToast('🎤 ' + newP?.username + ' jumped in!');
});

socket.on('player-left', ({ room }) => {
  currentRoom = room;
  updateWaitingRoom(room);
  showToast('👋 A player dipped out.');
});

socket.on('round-started', ({ beatType, round }) => {
  // Navigate to game page
  const code = currentRoom?.code;
  if (code) window.location.href = `/game.html?room=${code}&beat=${beatType}&round=${round}`;
});

// ─── Beat Selection ────────────────────────────────────────────
const BEAT_META = {
  hiphop: { emoji: '🎤', name: 'Hip-Hop', bpm: '95 BPM' },
  trap:   { emoji: '🔥', name: 'Trap',    bpm: '140 BPM' },
  lofi:   { emoji: '☁️', name: 'Lo-Fi',   bpm: '85 BPM' },
};

document.querySelectorAll('.beat-card').forEach(card => {
  card.addEventListener('click', () => {
    document.querySelectorAll('.beat-card').forEach(c => c.classList.remove('selected'));
    card.classList.add('selected');
    selectedBeat = card.dataset.beat;

    // unlock create section once a beat is chosen
    unlockCreateSection();
  });
});

function unlockCreateSection() {
  const section = document.getElementById('create-locked-section');
  const createBtn = document.getElementById('create-btn');
  const card = document.getElementById('create-panel');

  if (section) section.classList.add('unlocked');
  if (createBtn) {
    createBtn.disabled = false;
    createBtn.textContent = '🎵 Create Room';
  }
  // glow pulse on the card — re-trigger by removing/re-adding class
  if (card) {
    card.classList.remove('beat-activated');
    void card.offsetWidth; // force reflow
    card.classList.add('beat-activated');
  }
}

// ─── Create Room ───────────────────────────────────────────────
document.getElementById('create-btn').addEventListener('click', () => {
  if (!selectedBeat) return showToast('Pick your beat first!', 'error');
  if (selectedBeat === 'custom' && !customBeatUrl) {
    return showToast('Let the beat finish uploading first!', 'error');
  }
  socket.emit('create-room', { beatType: selectedBeat, customBeatUrl: customBeatUrl || null, customBeatName: customBeatName || null });
});

// ─── Join Room ─────────────────────────────────────────────────
document.getElementById('join-btn').addEventListener('click', () => {
  const code = document.getElementById('join-code').value.trim().toUpperCase();
  if (code.length < 4) return showToast('Enter a room code first!', 'error');
  socket.emit('join-room', { roomCode: code });
});

document.getElementById('join-code').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('join-btn').click();
});

// ─── Start Round (host) ────────────────────────────────────────
document.getElementById('start-btn').addEventListener('click', () => {
  if (!currentRoom) return;
  if (currentRoom.players.length < 1) return showToast('You need at least 1 player to start!', 'error');
  socket.emit('start-round');
});

// ─── Copy Code ─────────────────────────────────────────────────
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
    if (copied) {
      showToast('Room code copied. Squad up! 📋', 'success');
    } else {
      showToast('Copy failed. Room code: ' + currentRoom.code, 'error');
    }
  } catch (error) {
    showToast('Copy failed. Room code: ' + currentRoom.code, 'error');
  }
});

// ─── Logout ────────────────────────────────────────────────────
document.getElementById('logout-btn').addEventListener('click', () => {
  const finishLogout = () => {
    if (typeof destroyChat === 'function') destroyChat();
    clearAuth();
    window.location.href = '/';
  };

  if (!currentRoom) {
    finishLogout();
    return;
  }

  socket.emit('leave-room', {}, () => finishLogout());
  window.setTimeout(finishLogout, 400);
});

// ─── Back to Lobby ─────────────────────────────────────────────
function finishLobbyReturn() {
  // Phase 1: flash in
  document.body.classList.add('room-entering');

  // Phase 2: at flash peak, swap back
  setTimeout(() => {
    currentRoom = null;
    isHost = false;
    document.body.classList.remove('room-active');
    document.body.classList.add('room-leaving');
    document.getElementById('waiting-panel').classList.add('hidden');
    if (typeof destroyChat === 'function') destroyChat();
    // reset join code input for a fresh attempt
    const joinCode = document.getElementById('join-code');
    if (joinCode) joinCode.value = '';
  }, 180);

  // Phase 3: flash out, clean up leaving class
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

// ─── UI Helpers ────────────────────────────────────────────────
function showWaitingRoom(room) {
  // Phase 1: flash overlay in (0ms)
  document.body.classList.add('room-entering');

  // Phase 2: at peak of flash, swap screens (180ms)
  setTimeout(() => {
    document.body.classList.add('room-active');
    const wp = document.getElementById('waiting-panel');
    wp.classList.remove('hidden');

    const meta = BEAT_META[room.beatType] || BEAT_META.hiphop;
    const beatDisplayName = room.beatType === 'custom' && room.customBeatName
      ? room.customBeatName
      : meta.name + ' · ' + meta.bpm;
    document.getElementById('room-beat-emoji').textContent = room.beatType === 'custom' ? '🎵' : meta.emoji;
    document.getElementById('room-beat-name').textContent = beatDisplayName;

    updateWaitingRoom(room);
  }, 180);

  // Phase 3: flash overlay out (360ms)
  setTimeout(() => {
    document.body.classList.remove('room-entering');
  }, 360);
}

function updateWaitingRoom(room) {
  currentRoom = room;
  document.getElementById('room-code-display').textContent = room.code;
  document.getElementById('player-count').textContent = room.players.length;

  // Determine if current user is host
  const me = room.players.find(p => isCurrentUser(p));
  isHost = me?.isHost ?? isHost;

  document.getElementById('host-controls').classList.toggle('hidden', !isHost);
  document.getElementById('guest-wait').classList.toggle('hidden', isHost);

  // Enable/disable start button based on player count
  const startBtn = document.getElementById('start-btn');
  startBtn.disabled = room.players.length < 1;

  // Render player list
  const list = document.getElementById('player-list');
  list.innerHTML = '';
  room.players.forEach(p => {
    const item = document.createElement('div');
    item.className = 'player-item';

    const av = makeAvatar(p.username);
    const info = document.createElement('div');
    info.className = 'player-info';
    info.innerHTML = `<div class="player-name">${escHtml(p.username)}${isCurrentUser(p) ? ' <span style="color:var(--text-muted);font-size:0.8rem;">(you)</span>' : ''}</div>`;

    const badge = document.createElement('span');
    badge.className = 'player-badge ' + (p.isHost ? 'badge-host' : 'badge-waiting');
    badge.textContent = p.isHost ? '👑 Host' : '🎤 Player';

    item.appendChild(av);
    item.appendChild(info);
    item.appendChild(badge);
    list.appendChild(item);
  });
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
