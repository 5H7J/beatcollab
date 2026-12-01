/**
 * BeatCollab — Game Manager
 * Manages all rooms, players, rounds, submissions, and votes in-memory.
 */
const { v4: uuidv4 } = require('uuid');

class GameManager {
  constructor() {
    this.rooms = new Map();    // roomCode → room
    this.userRooms = new Map(); // userId -> roomCode
  }

  // ─── Room Lifecycle ────────────────────────────────────────────────────────

  createRoom(user, beatType, customBeatUrl, customBeatName) {
    const code = this._generateCode();
    const userId = user.userId;
    const room = {
      code,
      host: userId,
      players: new Map(),
      state: 'lobby',
      beatType: beatType || 'hiphop',
      customBeatUrl: customBeatUrl || null,
      customBeatName: customBeatName || null,
      round: 0,
      timeLeft: 60,
      submissions: [],
      export: {
        status: 'idle',
        url: null,
        error: null,
        updatedAt: Date.now(),
      },
      timer: null,
      _destroyTimeout: null,
    };
    room.players.set(userId, {
      userId,
      username: user.username,
      connected: true,
      submitted: false,
      score: 0,
    });
    this.rooms.set(code, room);
    this.userRooms.set(userId, code);
    return room;
  }

  joinRoom(code, user) {
    const room = this.rooms.get(code);
    if (!room) return { error: 'Room not found' };
    const userId = user.userId;

    // Check if player is rejoining
    const existing = room.players.get(userId);
    if (existing) {
      existing.connected = true;
      existing.username = user.username;
      this.userRooms.set(userId, code);
      // Cancel any pending room destruction
      if (room._destroyTimeout) { clearTimeout(room._destroyTimeout); room._destroyTimeout = null; }
      return { room, rejoined: true };
    }

    if (room.state !== 'lobby') return { error: 'Game already in progress' };
    if (room.players.size >= 8) return { error: 'Room is full (max 8 players)' };

    room.players.set(userId, {
      userId,
      username: user.username,
      connected: true,
      submitted: false,
      score: 0,
    });
    this.userRooms.set(userId, code);
    return { room };
  }

  disconnectUser(user) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    if (!code) return null;
    const room = this.rooms.get(code);
    if (!room) return null;

    const player = room.players.get(userId);
    if (player) player.connected = false;
    if (room.host === userId) this._assignNextHost(room);

    // Destroy empty room only after a grace period (handles page navigation reconnects)
    let anyConnected = false;
    for (const [, pl] of room.players) { if (pl.connected) anyConnected = true; }

    if (!anyConnected) {
      // Wait 8 seconds before destroying — gives time for page navigation reconnects
      room._destroyTimeout = setTimeout(() => {
        // Re-check: if still nobody connected, destroy
        let stillEmpty = true;
        for (const [, pl] of room.players) { if (pl.connected) { stillEmpty = false; break; } }
        if (stillEmpty) {
          if (room.timer) clearInterval(room.timer);
          this.rooms.delete(code);
          for (const [u, c] of this.userRooms) { if (c === code) this.userRooms.delete(u); }
        }
      }, 8000);
    }

    return { room, code };
  }

  leaveRoom(user) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    const room = this.rooms.get(code);
    if (!room) return null;

    if (room.state === 'lobby') {
      room.players.delete(userId);
    } else {
      const player = room.players.get(userId);
      if (player) player.connected = false;
    }

    this.userRooms.delete(userId);

    if (!room.players.size) {
      if (room.timer) { clearInterval(room.timer); room.timer = null; }
      if (room._destroyTimeout) { clearTimeout(room._destroyTimeout); room._destroyTimeout = null; }
      this.rooms.delete(code);
      return { code, room: null };
    }

    if (room.host === userId) this._assignNextHost(room);
    if (room.state !== 'lobby') {
      let anyConnected = false;
      for (const [, player] of room.players) {
        if (player.connected) anyConnected = true;
      }
      if (!anyConnected && !room._destroyTimeout) {
        room._destroyTimeout = setTimeout(() => {
          let stillEmpty = true;
          for (const [, player] of room.players) {
            if (player.connected) {
              stillEmpty = false;
              break;
            }
          }
          if (stillEmpty) {
            if (room.timer) clearInterval(room.timer);
            this.rooms.delete(code);
          }
        }, 8000);
      }
    }
    return { room, code };
  }

  // ─── Round Control ─────────────────────────────────────────────────────────

  startRound(user, io) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    const room = this.rooms.get(code);
    if (!room) return { error: 'Room not found' };
    if (room.host !== userId) return { error: 'Only the host can start the round' };
    if (room.state !== 'lobby') return { error: 'Round already in progress' };
    if (room.players.size < 1) return { error: 'Need at least 1 player to start' };

    room.state = 'recording';
    room.round++;
    room.submissions = [];
    room.export = {
      status: 'idle',
      url: null,
      error: null,
      updatedAt: Date.now(),
    };

    // ── Assign roles & durations based on player count ────────
    const playerList = Array.from(room.players.values());
    const n = playerList.length;

    const roundTime = 60;
    let verseSlot = 15;
    let chorusSlot = 20;
    if (n === 1) {
      verseSlot = 0;
      chorusSlot = roundTime;
    }

    // Fisher-Yates shuffle for random role assignment
    for (let i = playerList.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [playerList[i], playerList[j]] = [playerList[j], playerList[i]];
    }
    let verseIndex = 1;
    for (let i = 0; i < playerList.length; i++) {
      const p = playerList[i];
      if (i === 0) {
        p.role = 'chorus';
        p.verseNum = 0;
        p.recordDuration = chorusSlot;
      } else {
        p.role = 'verse';
        p.verseNum = verseIndex++;
        p.recordDuration = verseSlot;
      }
      p.submitted = false;
    }

    room.timeLeft = roundTime;

    room.timer = setInterval(() => {
      room.timeLeft--;
      io.to(code).emit('time-update', { timeLeft: room.timeLeft });
      if (room.timeLeft <= 0) {
        clearInterval(room.timer);
        room.timer = null;
        this._endRound(code, io);
      }
    }, 1000);

    return { room };
  }

  submitRecording(user, audioUrl, io) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    const room = this.rooms.get(code);
    if (!room) return { error: 'Room not found' };
    if (room.state !== 'recording') return { error: 'Not in recording phase' };

    const player = room.players.get(userId);
    if (!player) return { error: 'Player not found' };
    if (player.submitted) return { error: 'Already submitted' };

    player.submitted = true;
    room.submissions.push({
      id: uuidv4(),
      userId: player.userId,
      username: player.username,
      audioUrl,
      role: player.role || 'verse',
      verseNum: player.verseNum || 0,
      recordDuration: player.recordDuration || 60,
      votes: { up: [], down: [] },
    });

    // End early if everyone submitted
    let allIn = true;
    for (const [, p] of room.players) { if (!p.submitted) { allIn = false; break; } }
    if (allIn && room.timer) {
      clearInterval(room.timer);
      room.timer = null;
      this._endRound(code, io);
    }

    return { ok: true, room };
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

    const wasUp = sub.votes.up.includes(userId);
    const wasDown = sub.votes.down.includes(userId);
    sub.votes.up = sub.votes.up.filter(voterId => voterId !== userId);
    sub.votes.down = sub.votes.down.filter(voterId => voterId !== userId);

    if (voteType === 'up' && !wasUp) sub.votes.up.push(userId);
    else if (voteType === 'down' && !wasDown) sub.votes.down.push(userId);

    this._applyRoundScores(room);
    const payload = this._buildResultsPayload(room);
    io.to(code).emit('vote-update', payload);
    return { ok: true };
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  _endRound(code, io) {
    const room = this.rooms.get(code);
    if (!room) return;
    room.state = 'results';
    room.export = {
      status: 'pending',
      url: null,
      error: null,
      updatedAt: Date.now(),
    };
    this._applyRoundScores(room);
    const payload = this._buildResultsPayload(room);
    payload.beatType = room.beatType;
    io.to(code).emit('round-ended', payload);

    // Schedule deletion of audio files after 30 minutes
    setTimeout(() => {
      const fs = require('fs');
      const path = require('path');
      for (const sub of room.submissions) {
        if (!sub.audioUrl) continue;
        const filename = sub.audioUrl.split('/').pop();
        const fp = path.join(__dirname, 'uploads', filename);
        fs.unlink(fp, () => {});
      }
      // Also delete custom beat if any
      if (room.customBeatUrl) {
        const filename = room.customBeatUrl.split('/').pop();
        const fp = path.join(__dirname, 'uploads', filename);
        fs.unlink(fp, () => {});
      }
    }, 30 * 60 * 1000);
  }

  _applyRoundScores(room) {
    for (const [, p] of room.players) { p.roundScore = 0; }
    for (const sub of room.submissions) {
      const p = room.players.get(sub.userId);
      if (p) p.roundScore = (sub.votes.up.length * 10) - (sub.votes.down.length * 5);
    }
  }

  _buildResultsPayload(room) {
    return {
      submissions: room.submissions.map(s => ({
        id: s.id,
        userId: s.userId,
        username: s.username,
        audioUrl: s.audioUrl,
        role: s.role,
        verseNum: s.verseNum,
        recordDuration: s.recordDuration || 60,
        upvotes: s.votes.up.length,
        downvotes: s.votes.down.length,
      })),
      scores: this._getScores(room),
      beatType: room.beatType,
      customBeatUrl: room.customBeatUrl || null,
      customBeatName: room.customBeatName || null,
      export: room.export ? { ...room.export } : null,
    };
  }

  updateExport(user, update = {}) {
    const userId = user.userId;
    const code = this.userRooms.get(userId);
    const room = this.rooms.get(code);
    if (!room) return { error: 'Room not found' };
    if (room.state !== 'results') return { error: 'Export is only available in results' };
    if (room.host !== userId) return { error: 'Only the host can prepare the download' };

    room.export = {
      status: update.status || room.export?.status || 'idle',
      url: Object.prototype.hasOwnProperty.call(update, 'url') ? (update.url || null) : (room.export?.url || null),
      error: Object.prototype.hasOwnProperty.call(update, 'error') ? (update.error || null) : (room.export?.error || null),
      updatedAt: Date.now(),
    };

    return { ok: true, room, export: { ...room.export } };
  }

  _getScores(room) {
    const list = [];
    for (const [, p] of room.players) {
      const sub = room.submissions.find(s => s.userId === p.userId);
      const roundScore = (sub ? (sub.votes.up.length * 10) - (sub.votes.down.length * 5) : 0);
      list.push({ userId: p.userId, username: p.username, score: p.score + roundScore });
    }
    return list.sort((a, b) => b.score - a.score);
  }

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
      timeLeft: room.timeLeft,
      hostUserId: room.host || null,
      export: room.export ? { ...room.export } : null,
      scores: this._getScores(room),
      players: Array.from(room.players.values()).map(p => ({
        userId: p.userId,
        username: p.username,
        connected: p.connected,
        submitted: p.submitted,
        score: p.score,
        isHost: p.userId === room.host,
        role: p.role || null,
        verseNum: p.verseNum || 0,
        recordDuration: p.recordDuration || 60,
      })),
      submissions: room.submissions.map(s => ({
        id: s.id,
        userId: s.userId,
        username: s.username,
        audioUrl: s.audioUrl,
        role: s.role || 'verse',
        verseNum: s.verseNum || 0,
        recordDuration: s.recordDuration || 60,
        upvotes: s.votes.up.length,
        downvotes: s.votes.down.length,
      })),
    };
  }

  _assignNextHost(room) {
    if (!room.players.size) {
      room.host = null;
      return;
    }

    const nextHost = Array.from(room.players.values()).find(player => player.connected)
      || Array.from(room.players.values())[0];
    room.host = nextHost ? nextHost.userId : null;
  }

  _generateCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return this.rooms.has(code) ? this._generateCode() : code;
  }
}

module.exports = new GameManager();
