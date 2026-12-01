/**
 * BeatCollab — Game Manager
 * Manages rooms, players, rounds, submissions and votes in memory.
 *
 * Design rules:
 *  • The server owns the clock. Clients only render it.
 *  • Roles rotate every round so everybody gets a chorus.
 *  • Every player gets a slot in the final arrangement; the same slot
 *    is used for recording and for mixing.
 *  • A round ends when every connected player submitted, or when the
 *    round clock reaches zero.
 */
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');

const UPLOADS_DIR = path.join(__dirname, 'uploads');

const MAX_PLAYERS = 8;
const DEFAULT_ROUND_SECONDS = 60;
const MIN_ROUND_SECONDS = 30;
const MAX_ROUND_SECONDS = 180;
const VERSE_SECONDS = 15;
const CHORUS_SECONDS = 20;
const SOLO_SECONDS = 30;
const RECONNECT_GRACE_MS = 15000;
const SUBMISSION_RETENTION_MS = 2 * 60 * 60 * 1000;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function safeUnlink(uploadPath) {
  if (!uploadPath || typeof uploadPath !== 'string') return;
  const filename = path.basename(uploadPath);
  if (!filename) return;
  fs.unlink(path.join(UPLOADS_DIR, filename), () => {});
}

class GameManager {
  constructor() {
    this.rooms = new Map();    // roomCode → room
    this.userRooms = new Map(); // userId → roomCode
  }

  // ─── Room Lifecycle ────────────────────────────────────────────────────────

  createRoom(user, beatType, customBeatUrl, customBeatName, options = {}) {
    const code = this._generateCode();
    const userId = user.userId;
    const roundDuration = clamp(
      Number(options.roundDuration) || DEFAULT_ROUND_SECONDS,
      MIN_ROUND_SECONDS,
      MAX_ROUND_SECONDS
    );

    const room = {
      code,
      host: userId,
      players: new Map(),
      state: 'lobby',
      beatType: beatType || 'hiphop',
      customBeatUrl: customBeatUrl || null,
      customBeatName: customBeatName || null,
      round: 0,
      roundDuration,
      phaseStartedAt: null,
      phaseEndsAt: null,
      roleRotation: Math.floor(Math.random() * 1000),
      timeline: [],
      submissions: [],
      export: this._idleExport(),
      timer: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      _destroyTimeout: null,
      _graceTimer: null,
      _cleanupTimers: [],
    };

    room.players.set(userId, this._makePlayer(user));
    this.rooms.set(code, room);
    this.userRooms.set(userId, code);
    return room;
  }

  joinRoom(code, user) {
    const room = this.rooms.get(code);
    if (!room) return { error: 'Room not found' };
    const userId = user.userId;

    const existing = room.players.get(userId);
    if (existing) {
      existing.connected = true;
      existing.username = user.username;
      this.userRooms.set(userId, code);
      if (room._destroyTimeout) {
        clearTimeout(room._destroyTimeout);
        room._destroyTimeout = null;
      }
      room.updatedAt = Date.now();
      return { room, rejoined: true };
    }

    if (room.state !== 'lobby') return { error: 'Game already in progress' };
    if (room.players.size >= MAX_PLAYERS) return { error: `Room is full (max ${MAX_PLAYERS} players)` };

    room.players.set(userId, this._makePlayer(user));
    this.userRooms.set(userId, code);
    room.updatedAt = Date.now();
    return { room };
  }

  disconnectUser(user) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    if (!code) return null;
    const room = this.rooms.get(code);
    if (!room) return null;

    const player = room.players.get(userId);
    if (player) {
      player.connected = false;
      player.disconnectedAt = Date.now();
    }
    if (room.host === userId) this._assignNextHost(room);

    if (!this._hasConnectedPlayers(room) && !room._destroyTimeout) {
      room._destroyTimeout = setTimeout(() => {
        room._destroyTimeout = null;
        if (!this._hasConnectedPlayers(room)) {
          this._destroyRoom(room.code);
        }
      }, RECONNECT_GRACE_MS);
    }

    return { room, code };
  }

  leaveRoom(user) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    const room = this.rooms.get(code);
    if (!room) return null;

    this.userRooms.delete(userId);

    if (room.state === 'lobby') {
      room.players.delete(userId);
    } else {
      const player = room.players.get(userId);
      if (player) {
        player.connected = false;
        player.leftAt = Date.now();
      }
    }

    if (!room.players.size) {
      this._destroyRoom(code);
      return { code, room: null };
    }

    if (room.host === userId) this._assignNextHost(room);
    room.updatedAt = Date.now();

    if (!this._hasConnectedPlayers(room) && !room._destroyTimeout) {
      room._destroyTimeout = setTimeout(() => {
        room._destroyTimeout = null;
        if (!this._hasConnectedPlayers(room)) this._destroyRoom(code);
      }, RECONNECT_GRACE_MS);
    }

    return { room, code };
  }

  // ─── Round Control ─────────────────────────────────────────────────────────

  /**
   * Start (or restart) a round. Allowed from the lobby and from results,
   * so the host can run it back without rebuilding the room.
   */
  startRound(user, io) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    const room = this.rooms.get(code);
    if (!room) return { error: 'Room not found' };
    if (room.host !== userId) return { error: 'Only the host can start the round' };
    if (room.state === 'recording') return { error: 'Round already in progress' };

    const activePlayers = Array.from(room.players.values()).filter(p => p.connected !== false);
    if (!activePlayers.length) return { error: 'Need at least 1 player to start' };

    // Freeze the previous round's live scores before starting a new one.
    if (room.round > 0 && room.state === 'results') {
      for (const [, player] of room.players) {
        player.totalScore = (player.totalScore || 0) + (player.roundScore || 0);
        player.roundScore = 0;
      }
    }

    this._stopTimer(room);

    room.state = 'recording';
    room.round += 1;
    room.submissions = [];
    room.export = this._idleExport();
    room.phaseStartedAt = Date.now();
    room.phaseEndsAt = room.phaseStartedAt + (room.roundDuration * 1000);
    room.updatedAt = room.phaseStartedAt;

    for (const [, player] of room.players) {
      player.submitted = false;
      player.roundScore = 0;
    }

    this._assignRoles(room);
    this._startTimer(room, io);

    const payload = this._roundPayload(room);
    if (io) io.to(code).emit('round-started', payload);
    return { room, payload };
  }

  submitRecording(user, audioUrl, io) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    const room = this.rooms.get(code);
    if (!room) return { error: 'Room not found' };
    if (room.state !== 'recording') return { error: 'Not in recording phase' };

    const player = room.players.get(userId);
    if (!player) return { error: 'Player not found' };
    player.connected = true;

    const existing = room.submissions.find(s => s.userId === userId);
    let submission;

    if (existing) {
      // Replacing a submission is allowed while the round is live.
      existing.audioUrl = audioUrl;
      existing.updatedAt = Date.now();
      submission = existing;
    } else {
      submission = {
        id: uuidv4(),
        userId: player.userId,
        username: player.username,
        audioUrl,
        role: player.role || 'verse',
        verseNum: player.verseNum || 0,
        startTime: player.slotStart || 0,
        duration: player.slotDuration || player.recordDuration || VERSE_SECONDS,
        votes: { up: [], down: [] },
        createdAt: Date.now(),
      };
      room.submissions.push(submission);
    }

    player.submitted = true;

    // End early only when every *connected* player is in.
    const connectedPlayers = Array.from(room.players.values()).filter(p => p.connected !== false);
    const allIn = connectedPlayers.length > 0 && connectedPlayers.every(p => p.submitted);
    if (allIn) this._endRound(room, io);

    return { ok: true, room, submissionId: submission.id, endEarly: allIn };
  }

  /**
   * Finish a live round early when every remaining/connected player
   * already submitted. Called after a submit or a disconnect.
   */
  maybeEndRound(code, io) {
    const room = this.rooms.get(code);
    if (!room || room.state !== 'recording') return false;

    const connected = Array.from(room.players.values()).filter(p => p.connected !== false);
    if (connected.length > 0 && connected.every(p => p.submitted)) {
      this._endRound(room, io);
      return true;
    }
    return false;
  }

  // ─── Voting ────────────────────────────────────────────────────────────────

  vote(user, submissionId, voteType, io) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    const room = this.rooms.get(code);
    if (!room) return { error: 'Room not found' };
    if (room.state !== 'results') return { error: 'Not in results phase' };

    const sub = room.submissions.find(s => s.id === submissionId);
    if (!sub) return { error: 'Submission not found' };
    if (sub.userId === userId) return { error: 'Cannot vote on your own recording' };

    const nextType = voteType === 'up' || voteType === 'down' ? voteType : null;
    const wasUp = sub.votes.up.includes(userId);
    const wasDown = sub.votes.down.includes(userId);

    sub.votes.up = sub.votes.up.filter(voterId => voterId !== userId);
    sub.votes.down = sub.votes.down.filter(voterId => voterId !== userId);

    if (nextType === 'up' && !wasUp) sub.votes.up.push(userId);
    else if (nextType === 'down' && !wasDown) sub.votes.down.push(userId);

    this._applyRoundScores(room);
    const payload = this._resultsPayload(room);
    if (io) io.to(code).emit('vote-update', payload);
    return { ok: true };
  }

  // ─── Export ────────────────────────────────────────────────────────────────

  updateExport(user, update = {}) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    const room = this.rooms.get(code);
    if (!room) return { error: 'Room not found' };
    if (room.state !== 'results') return { error: 'Export is only available in results' };
    if (room.host !== userId) return { error: 'Only the host can prepare the download' };

    const statuses = new Set(['idle', 'pending', 'processing', 'ready', 'failed']);
    const nextStatus = statuses.has(update.status) ? update.status : (room.export?.status || 'idle');

    room.export = {
      status: nextStatus,
      url: Object.prototype.hasOwnProperty.call(update, 'url')
        ? (update.url || null)
        : (room.export?.url || null),
      error: Object.prototype.hasOwnProperty.call(update, 'error')
        ? (update.error || null)
        : (room.export?.error || null),
      updatedAt: Date.now(),
    };

    return { ok: true, room, export: { ...room.export } };
  }

  // ─── State ─────────────────────────────────────────────────────────────────

  getRoomState(code) {
    const room = this.rooms.get(code);
    if (!room) return null;

    return {
      code: room.code,
      state: room.state,
      beatType: room.beatType,
      customBeatUrl: room.customBeatUrl || null,
      customBeatName: room.customBeatName || null,
      round: room.round,
      roundDuration: room.roundDuration,
      timeLeft: this._timeLeft(room),
      totalTime: room.roundDuration,
      phaseStartedAt: room.phaseStartedAt,
      phaseEndsAt: room.phaseEndsAt,
      serverNow: Date.now(),
      hostUserId: room.host || null,
      export: room.export ? { ...room.export } : null,
      scores: this._getScores(room),
      timeline: room.timeline || [],
      players: Array.from(room.players.values())
        .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0))
        .map(p => ({
          userId: p.userId,
          username: p.username,
          connected: p.connected,
          submitted: p.submitted,
          score: (p.totalScore || 0) + (p.roundScore || 0),
          roundScore: p.roundScore || 0,
          isHost: p.userId === room.host,
          role: p.role || null,
          verseNum: p.verseNum || 0,
          recordDuration: p.recordDuration || 0,
          slotStart: p.slotStart || 0,
          slotDuration: p.slotDuration || 0,
        })),
      submissions: this._publicSubmissions(room),
    };
  }

  // ─── Scoring ───────────────────────────────────────────────────────────────

  _applyRoundScores(room) {
    for (const [, player] of room.players) player.roundScore = 0;
    for (const sub of room.submissions) {
      const player = room.players.get(sub.userId);
      const score = (sub.votes.up.length * 10) - (sub.votes.down.length * 5);
      if (player) player.roundScore = score;
    }
  }

  _getScores(room) {
    return Array.from(room.players.values())
      .map(p => ({
        userId: p.userId,
        username: p.username,
        score: (p.totalScore || 0) + (p.roundScore || 0),
        roundScore: p.roundScore || 0,
      }))
      .sort((a, b) => b.score - a.score || a.username.localeCompare(b.username));
  }

  // ─── Round Helpers ─────────────────────────────────────────────────────────

  _roundPayload(room) {
    return {
      roomCode: room.code,
      beatType: room.beatType,
      customBeatUrl: room.customBeatUrl || null,
      customBeatName: room.customBeatName || null,
      round: room.round,
      timeLeft: this._timeLeft(room),
      totalTime: room.roundDuration,
      roundDuration: room.roundDuration,
      phaseStartedAt: room.phaseStartedAt,
      phaseEndsAt: room.phaseEndsAt,
      serverNow: Date.now(),
      timeline: room.timeline || [],
      players: Array.from(room.players.values())
        .filter(p => p.connected !== false)
        .map(p => ({
          userId: p.userId,
          username: p.username,
          connected: p.connected,
          submitted: p.submitted,
          isHost: p.userId === room.host,
          role: p.role || null,
          verseNum: p.verseNum || 0,
          recordDuration: p.recordDuration || 0,
          slotStart: p.slotStart || 0,
          slotDuration: p.slotDuration || 0,
        })),
    };
  }

  _resultsPayload(room) {
    return {
      roomCode: room.code,
      round: room.round,
      submissions: this._publicSubmissions(room),
      scores: this._getScores(room),
      beatType: room.beatType,
      customBeatUrl: room.customBeatUrl || null,
      customBeatName: room.customBeatName || null,
      totalTime: room.roundDuration,
      timeline: room.timeline || [],
      export: room.export ? { ...room.export } : null,
    };
  }

  _publicSubmissions(room) {
    return room.submissions.map(s => ({
      id: s.id,
      userId: s.userId,
      username: s.username,
      audioUrl: s.audioUrl,
      role: s.role || 'verse',
      verseNum: s.verseNum || 0,
      startTime: s.startTime || 0,
      duration: s.duration || s.recordDuration || VERSE_SECONDS,
      recordDuration: s.duration || s.recordDuration || VERSE_SECONDS,
      upvotes: s.votes.up.length,
      downvotes: s.votes.down.length,
    }));
  }

  _assignRoles(room) {
    const players = Array.from(room.players.values())
      .filter(p => p.connected !== false)
      .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
    const n = players.length;
    if (!n) return;

    for (const p of players) {
      p.role = null;
      p.verseNum = 0;
      p.recordDuration = 0;
      p.slotStart = 0;
      p.slotDuration = 0;
    }

    if (n === 1) {
      const solo = players[0];
      solo.role = 'chorus';
      solo.verseNum = 0;
      solo.recordDuration = SOLO_SECONDS;
    } else {
      const chorusIndex = ((room.roleRotation % n) + n) % n;
      room.roleRotation = (room.roleRotation + 1) % 997;

      let verseNumber = 1;
      for (let i = 0; i < n; i++) {
        const player = players[i];
        if (i === chorusIndex) {
          player.role = 'chorus';
          player.verseNum = 0;
          player.recordDuration = CHORUS_SECONDS;
        } else {
          player.role = 'verse';
          player.verseNum = verseNumber;
          player.recordDuration = VERSE_SECONDS;
          verseNumber += 1;
        }
      }
    }

    // Build the shared arrangement (verse, chorus, verse, chorus...).
    const chorus = players.find(p => p.role === 'chorus') || null;
    const verses = players
      .filter(p => p.role !== 'chorus')
      .sort((a, b) => (a.verseNum || 0) - (b.verseNum || 0));

    const timeline = [];
    let cursor = 0;

    for (const verse of verses) {
      timeline.push({
        userId: verse.userId,
        username: verse.username,
        role: 'verse',
        verseNum: verse.verseNum,
        startTime: cursor,
        duration: verse.recordDuration,
      });
      cursor += verse.recordDuration;

      if (chorus) {
        timeline.push({
          userId: chorus.userId,
          username: chorus.username,
          role: 'chorus',
          verseNum: 0,
          startTime: cursor,
          duration: chorus.recordDuration,
        });
        cursor += chorus.recordDuration;
      }
    }

    if (!verses.length && chorus) {
      timeline.push({
        userId: chorus.userId,
        username: chorus.username,
        role: 'chorus',
        verseNum: 0,
        startTime: 0,
        duration: chorus.recordDuration,
      });
    }

    // Give every player their *first* slot so live recording and the
    // final mix are guaranteed to line up.
    for (const player of players) {
      const slot = timeline.find(entry => entry.userId === player.userId);
      player.slotStart = slot ? slot.startTime : 0;
      player.slotDuration = slot ? slot.duration : player.recordDuration;
    }

    room.timeline = timeline;
  }

  _startTimer(room, io) {
    const code = room.code;
    room.timer = setInterval(() => {
      if (room.state !== 'recording') return;
      const timeLeft = this._timeLeft(room);
      if (io) {
        io.to(code).emit('time-update', {
          timeLeft,
          totalTime: room.roundDuration,
          phaseEndsAt: room.phaseEndsAt,
          serverNow: Date.now(),
        });
      }
      if (timeLeft <= 0 && !room._graceTimer) {
        // Give clients a few seconds to finish an upload that was already
        // in flight when the clock hit zero.
        room._graceTimer = setTimeout(() => {
          room._graceTimer = null;
          if (room.state === 'recording') this._endRound(room, io);
        }, 4000);
      }
    }, 1000);
  }

  _stopTimer(room) {
    if (room.timer) {
      clearInterval(room.timer);
      room.timer = null;
    }
  }

  _timeLeft(room) {
    if (room.state !== 'recording' || !room.phaseEndsAt) return 0;
    return Math.max(0, Math.ceil((room.phaseEndsAt - Date.now()) / 1000));
  }

  _endRound(room, io) {
    if (!room || room.state !== 'recording') return;
    this._stopTimer(room);
    if (room._graceTimer) {
      clearTimeout(room._graceTimer);
      room._graceTimer = null;
    }

    room.state = 'results';
    room.phaseEndsAt = null;
    room.export = {
      status: 'pending',
      url: null,
      error: null,
      updatedAt: Date.now(),
    };
    room.updatedAt = Date.now();

    this._applyRoundScores(room);
    const payload = this._resultsPayload(room);
    if (io) io.to(room.code).emit('round-ended', payload);

    // Keep submission audio around long enough for late results loads,
    // then clean it up. The custom beat belongs to the room and lives
    // until the room itself is destroyed.
    const urls = room.submissions.map(s => s.audioUrl).filter(Boolean);
    if (urls.length) {
      const timer = setTimeout(() => {
        urls.forEach(safeUnlink);
      }, SUBMISSION_RETENTION_MS);
      room._cleanupTimers.push(timer);
    }
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  _makePlayer(user) {
    return {
      userId: user.userId,
      username: user.username,
      connected: true,
      submitted: false,
      totalScore: 0,
      roundScore: 0,
      role: null,
      verseNum: 0,
      recordDuration: 0,
      slotStart: 0,
      slotDuration: 0,
      joinedAt: Date.now(),
    };
  }

  _hasConnectedPlayers(room) {
    for (const [, player] of room.players) {
      if (player.connected !== false) return true;
    }
    return false;
  }

  _assignNextHost(room) {
    if (!room.players.size) {
      room.host = null;
      return;
    }
    const connected = Array.from(room.players.values()).find(p => p.connected !== false);
    const fallback = Array.from(room.players.values())[0];
    room.host = (connected || fallback)?.userId || null;
  }

  _idleExport() {
    return { status: 'idle', url: null, error: null, updatedAt: Date.now() };
  }

  _destroyRoom(code) {
    const room = this.rooms.get(code);
    if (!room) return;

    this._stopTimer(room);
    if (room._destroyTimeout) {
      clearTimeout(room._destroyTimeout);
      room._destroyTimeout = null;
    }
    if (room._graceTimer) {
      clearTimeout(room._graceTimer);
      room._graceTimer = null;
    }
    for (const timer of room._cleanupTimers || []) clearTimeout(timer);
    room._cleanupTimers = [];

    // Release every file owned by this room.
    for (const sub of room.submissions) safeUnlink(sub.audioUrl);
    safeUnlink(room.customBeatUrl);
    if (room.export?.url) safeUnlink(room.export.url);

    this.rooms.delete(code);
    for (const [userId, roomCode] of this.userRooms) {
      if (roomCode === code) this.userRooms.delete(userId);
    }
  }

  _generateCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return this.rooms.has(code) ? this._generateCode() : code;
  }
}

module.exports = new GameManager();
