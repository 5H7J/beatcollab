/**
 * BeatCollab — Main Server
 * Express + Socket.io + JWT auth middleware
 */
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createServer } = require('http');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');

const authRoutes = require('./routes/auth');
const audioRoutes = require('./routes/audio');
const gameManager = require('./gameManager');

const JWT_SECRET = process.env.JWT_SECRET || 'beatcollab-secret-2024';
const PORT = process.env.PORT || 3000;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || '*').split(',').map(s => s.trim());

// ─── Express Setup ─────────────────────────────────────────────────────────
const app = express();
const httpServer = createServer(app);

// Ensure uploads dir exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

app.use(express.json({ limit: '1mb' }));
app.use(cors({
  origin: ALLOWED_ORIGINS.length === 1 && ALLOWED_ORIGINS[0] === '*' ? '*' : ALLOWED_ORIGINS,
  methods: ['GET', 'POST'],
}));
app.use('/uploads', express.static(uploadsDir, { maxAge: '1h' }));
app.use(express.static(path.join(__dirname, '../client')));
app.use('/api/auth', authRoutes);
app.use('/api/audio', audioRoutes);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, rooms: gameManager.rooms.size, uptime: process.uptime() });
});

// ─── Socket.io Setup ───────────────────────────────────────────────────────
const io = new Server(httpServer, {
  cors: {
    origin: ALLOWED_ORIGINS.length === 1 && ALLOWED_ORIGINS[0] === '*' ? '*' : ALLOWED_ORIGINS,
    methods: ['GET', 'POST'],
  },
  maxHttpBufferSize: 50e6,
  pingInterval: 20000,
  pingTimeout: 15000,
});

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('Authentication required'));
  try {
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    next(new Error('Invalid token'));
  }
});

// ─── Socket Events ─────────────────────────────────────────────────────────
const VALID_BEAT_TYPES = new Set(['hiphop', 'trap', 'lofi', 'custom']);

function getSocketUser(socket) {
  const verifiedUser = socket.user || {};
  return {
    userId: verifiedUser.userId || verifiedUser.uid || `legacy:${String(verifiedUser.username || 'guest').toLowerCase()}`,
    username: verifiedUser.username || 'Guest',
  };
}

function sanitizeBeatType(value) {
  return VALID_BEAT_TYPES.has(value) ? value : 'hiphop';
}

function sanitizeUploadPath(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^\/uploads\/[a-f0-9-]+\.(webm|ogg|wav|mp3|m4a|mp4)$/i.test(trimmed) ? trimmed : null;
}

function uploadExists(uploadPath) {
  if (!uploadPath) return false;
  const filename = path.basename(uploadPath);
  return fs.existsSync(path.join(uploadsDir, filename));
}

function sanitizeDisplayName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

function broadcastRoom(code, io, event = 'room-state') {
  const state = gameManager.getRoomState(code);
  if (state) io.to(code).emit(event, { room: state });
  return state;
}

io.on('connection', (socket) => {
  const currentUser = getSocketUser(socket);
  const who = currentUser.username;
  const whoId = currentUser.userId;
  console.log(`[+] ${who} connected`);

  function detachFromCurrentRoom() {
    const currentCode = gameManager.userRooms.get(whoId);
    if (!currentCode) return null;
    const result = gameManager.leaveRoom(currentUser);
    socket.leave(currentCode);
    if (result?.room) {
      const state = gameManager.getRoomState(currentCode);
      if (state) {
        io.to(currentCode).emit('player-left', { room: state });
        gameManager.maybeEndRound(currentCode, io);
      }
    }
    return result;
  }

  function sendState(code) {
    const state = gameManager.getRoomState(code);
    if (state) socket.emit('room-state', { room: state });
    return state;
  }

  // ── Lobby ──
  socket.on('create-room', ({ beatType, customBeatUrl, customBeatName, roundDuration } = {}) => {
    if (gameManager.userRooms.get(whoId)) {
      detachFromCurrentRoom();
    }

    const normalizedBeatType = sanitizeBeatType(beatType);
    const normalizedBeatUrl = normalizedBeatType === 'custom'
      ? sanitizeUploadPath(customBeatUrl)
      : null;
    if (normalizedBeatType === 'custom' && !normalizedBeatUrl) {
      return socket.emit('error', { message: 'Please upload a valid custom beat first' });
    }
    if (normalizedBeatType === 'custom' && !uploadExists(normalizedBeatUrl)) {
      return socket.emit('error', { message: 'Custom beat upload was not found on the server' });
    }

    const room = gameManager.createRoom(
      currentUser,
      normalizedBeatType,
      normalizedBeatUrl,
      normalizedBeatType === 'custom' ? sanitizeDisplayName(customBeatName) : null,
      { roundDuration }
    );
    socket.join(room.code);
    socket.emit('room-created', { room: gameManager.getRoomState(room.code) });
  });

  socket.on('join-room', ({ roomCode } = {}) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!code) return socket.emit('error', { message: 'Enter a room code first' });

    const currentCode = gameManager.userRooms.get(whoId);
    if (currentCode && currentCode !== code) {
      detachFromCurrentRoom();
    }

    const result = gameManager.joinRoom(code, currentUser);
    if (result.error) return socket.emit('error', { message: result.error });

    socket.join(code);
    const state = gameManager.getRoomState(code);
    socket.emit('room-joined', { room: state, rejoined: result.rejoined });
    socket.to(code).emit('player-joined', { room: state });
    if (result.rejoined) socket.to(code).emit('room-state', { room: state });
  });

  socket.on('request-room-state', () => {
    const code = gameManager.userRooms.get(whoId);
    if (code) sendState(code);
  });

  // ── Game ──
  socket.on('start-round', () => {
    console.log(`[!] ${who} is starting the round...`);
    const result = gameManager.startRound(currentUser, io);
    if (result.error) {
      socket.emit('error', { message: result.error });
      return;
    }
    // startRound emits `round-started` to the whole room.
  });

  socket.on('submit-recording', ({ audioUrl } = {}) => {
    const normalizedAudioUrl = sanitizeUploadPath(audioUrl);
    if (!normalizedAudioUrl) {
      return socket.emit('error', { message: 'Invalid recording upload' });
    }
    if (!uploadExists(normalizedAudioUrl)) {
      return socket.emit('error', { message: 'Recording upload was not found on the server' });
    }

    const result = gameManager.submitRecording(currentUser, normalizedAudioUrl, io);
    if (result.error) return socket.emit('error', { message: result.error });

    const code = gameManager.userRooms.get(whoId);
    if (code) {
      const state = gameManager.getRoomState(code);
      socket.emit('submission-accepted', {
        submissionId: result.submissionId,
        room: state,
      });
      io.to(code).emit('player-submitted', { room: state, players: state?.players || [] });
    }
  });

  // ── Results ──
  socket.on('vote', ({ submissionId, voteType } = {}) => {
    const result = gameManager.vote(currentUser, submissionId, voteType, io);
    if (result?.error) {
      socket.emit('error', { message: result.error });
    }
  });

  socket.on('set-export-status', ({ status, url, error } = {}) => {
    const allowedStatuses = new Set(['pending', 'processing', 'ready', 'failed']);
    if (!allowedStatuses.has(status)) {
      return socket.emit('error', { message: 'Invalid export status' });
    }

    const normalizedUrl = status === 'ready' ? sanitizeUploadPath(url) : null;
    if (status === 'ready' && (!normalizedUrl || !uploadExists(normalizedUrl))) {
      return socket.emit('error', { message: 'Export file was not found on the server' });
    }

    const result = gameManager.updateExport(currentUser, {
      status,
      url: normalizedUrl,
      error: typeof error === 'string' ? error.slice(0, 200) : null,
    });
    if (result?.error) {
      return socket.emit('error', { message: result.error });
    }

    const code = gameManager.userRooms.get(whoId);
    if (code) {
      io.to(code).emit('export-status', { export: result.export });
    }
  });

  socket.on('leave-room', (_payload = {}, done) => {
    const result = detachFromCurrentRoom();
    if (typeof done === 'function') {
      done({ ok: true, left: !!result });
    }
  });

  // ── Chat ──
  socket.on('chat-message', ({ roomCode, text } = {}) => {
    const code = (roomCode || '').toUpperCase().trim();
    if (!code || !text || typeof text !== 'string') return;
    const clean = text.trim().slice(0, 200);
    if (!clean) return;
    const room = gameManager.rooms.get(code);
    if (!room || !room.players.has(whoId)) return;
    io.to(code).emit('chat-message', { userId: whoId, username: who, text: clean, ts: Date.now() });
  });

  // ── Disconnect ──
  socket.on('disconnect', () => {
    console.log(`[-] ${who} disconnected`);
    const result = gameManager.disconnectUser(currentUser);
    if (result?.room && result?.code) {
      const state = gameManager.getRoomState(result.code);
      if (state) {
        io.to(result.code).emit('player-left', { room: state });
        gameManager.maybeEndRound(result.code, io);
      }
    }
  });
});

// ─── Housekeeping: delete orphaned uploads older than 3 hours ──────────────
function cleanUploads() {
  const cutoff = Date.now() - 3 * 60 * 60 * 1000;
  fs.readdir(uploadsDir, (err, files) => {
    if (err) return;
    files.forEach(f => {
      const fp = path.join(uploadsDir, f);
      fs.stat(fp, (e, s) => {
        if (!e && s.isFile() && s.mtimeMs < cutoff) fs.unlink(fp, () => {});
      });
    });
  });
}
setInterval(cleanUploads, 30 * 60 * 1000);
cleanUploads();

// ─── Start ─────────────────────────────────────────────────────────────────
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀  BeatCollab v2 running on port ${PORT}\n`);
});
