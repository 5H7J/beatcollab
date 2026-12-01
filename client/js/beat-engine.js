/**
 * BeatCollab — Shared Audio Engine
 * ---------------------------------------------------------------
 * One library used by the game, lobby preview and results mixer.
 *
 *  • A single shared AudioContext (unlocked by a user gesture)
 *  • Precise look-ahead drum machine with optional swing + sub bass
 *  • Seamless custom-beat playback (decoded audio buffer, looped)
 *  • Offline renderer for the final collab mix
 *
 * The exact same patterns are used live and when rendering the mix,
 * so what players record is what they hear in the final track.
 */
(function (global) {
  'use strict';

  /* ── Patterns ─────────────────────────────────────────────────
     Each pattern is 16 sixteenth-notes (one bar in 4/4).
     `bass` entries are frequencies in Hz (0 = rest). */

  const BEATS = {
    hiphop: {
      id: 'hiphop',
      name: 'Hip-Hop',
      bpm: 95,
      swing: 0.10,
      kick:  [1,0,0,0, 0,0,1,0, 1,0,0,0, 0,0,0,0],
      snare: [0,0,0,0, 1,0,0,0, 0,0,0,0, 1,0,0,0],
      hihat: [1,0,1,0, 1,0,1,0, 1,0,1,0, 1,0,1,0],
      openHat:[0,0,0,0, 0,0,0,0, 0,0,0,0, 0,0,1,0],
      bass:  [55,0,0,0, 0,0,82.41,0, 65.41,0,0,0, 0,0,49,0],
      bassKind: 'round',
    },
    trap: {
      id: 'trap',
      name: 'Trap',
      bpm: 140,
      swing: 0,
      kick:  [1,0,0,1, 0,0,0,0, 1,0,0,0, 0,1,0,0],
      snare: [0,0,0,0, 1,0,0,0, 0,0,0,0, 1,0,1,0],
      hihat: [1,1,1,1, 1,1,1,1, 1,1,1,1, 1,1,1,1],
      openHat:[0,0,0,0, 0,0,0,0, 0,0,0,0, 0,0,0,0],
      bass:  [55,0,0,65.41, 0,0,0,0, 55,0,0,0, 0,73.42,0,0],
      bassKind: '808',
    },
    lofi: {
      id: 'lofi',
      name: 'Lo-Fi',
      bpm: 85,
      swing: 0.14,
      kick:  [1,0,0,0, 0,0,0,0, 1,0,0,0, 0,0,0,0],
      snare: [0,0,0,0, 1,0,0,0, 0,0,0,0, 1,0,0,0],
      hihat: [1,0,0,1, 0,0,1,0, 1,0,0,1, 0,0,1,0],
      openHat:[0,0,0,0, 0,0,0,0, 0,0,1,0, 0,0,0,0],
      bass:  [43.65,0,0,0, 0,0,55,0, 0,0,65.41,0, 0,0,0,0],
      bassKind: 'round',
    },
  };

  const LOOKAHEAD_MS = 25;
  const SCHEDULE_AHEAD = 0.12;
  const START_DELAY = 0.06;
  const DEFAULT_VOLUME = 0.7;

  let sharedCtx = null;
  const noiseCache = new WeakMap();

  function getAudioContext() {
    if (!sharedCtx) {
      const Ctor = global.AudioContext || global.webkitAudioContext;
      if (!Ctor) throw new Error('Web Audio is not supported in this browser');
      sharedCtx = new Ctor({ latencyHint: 'interactive' });
    }
    if (sharedCtx.state === 'suspended') {
      sharedCtx.resume().catch(() => {});
    }
    return sharedCtx;
  }

  async function unlockAudio() {
    const ctx = getAudioContext();
    if (ctx.state !== 'running') {
      try { await ctx.resume(); } catch (_) { /* ignore */ }
    }
    return ctx;
  }

  function getNoiseBuffer(ctx, seconds) {
    const key = seconds.toFixed(3);
    let cache = noiseCache.get(ctx);
    if (!cache) { cache = new Map(); noiseCache.set(ctx, cache); }
    if (cache.has(key)) return cache.get(key);

    const length = Math.max(1, Math.ceil(seconds * ctx.sampleRate));
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
    cache.set(key, buffer);
    return buffer;
  }

  /* ── Voice helpers (work in both online and OfflineAudioContexts) ── */

  function scheduleKick(ctx, dest, t, velocity) {
    const v = velocity == null ? 1 : velocity;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(155, t);
    osc.frequency.exponentialRampToValueAtTime(42, t + 0.11);
    osc.frequency.exponentialRampToValueAtTime(0.001, t + 0.5);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(1.15 * v, t + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
    osc.connect(gain); gain.connect(dest);
    osc.start(t); osc.stop(t + 0.52);
  }

  function scheduleSnare(ctx, dest, t, velocity) {
    const v = velocity == null ? 1 : velocity;
    const dur = 0.19;
    const src = ctx.createBufferSource();
    src.buffer = getNoiseBuffer(ctx, 0.3);

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 2600;
    filter.Q.value = 0.65;

    const body = ctx.createOscillator();
    const bodyGain = ctx.createGain();
    body.type = 'triangle';
    body.frequency.setValueAtTime(185, t);
    body.frequency.exponentialRampToValueAtTime(120, t + 0.1);
    bodyGain.gain.setValueAtTime(0.35 * v, t);
    bodyGain.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    body.connect(bodyGain); bodyGain.connect(dest);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.7 * v, t + 0.003);
    gain.gain.exponentialRampToValueAtTime(0.001, t + dur);

    src.connect(filter); filter.connect(gain); gain.connect(dest);
    src.start(t); src.stop(t + dur + 0.02);
    body.start(t); body.stop(t + 0.14);
  }

  function scheduleHihat(ctx, dest, t, open, velocity) {
    const v = velocity == null ? 1 : velocity;
    const dur = open ? 0.23 : 0.045;
    const src = ctx.createBufferSource();
    src.buffer = getNoiseBuffer(ctx, 0.3);

    const filter = ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = open ? 6800 : 8300;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime((open ? 0.26 : 0.33) * v, t + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.001, t + dur);

    src.connect(filter); filter.connect(gain); gain.connect(dest);
    src.start(t); src.stop(t + dur + 0.02);
  }

  function scheduleBass(ctx, dest, t, freq, kind) {
    if (!freq || freq <= 0) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const filter = ctx.createBiquadFilter();

    osc.type = kind === '808' ? 'sine' : 'triangle';
    osc.frequency.setValueAtTime(freq, t);
    if (kind === '808') {
      osc.frequency.exponentialRampToValueAtTime(Math.max(freq * 0.985, 20), t + 0.28);
    }

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(kind === '808' ? 280 : 420, t);
    filter.Q.value = 0.4;

    const dur = kind === '808' ? 0.42 : 0.3;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(kind === '808' ? 0.5 : 0.34, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.001, t + dur);

    osc.connect(filter); filter.connect(gain); gain.connect(dest);
    osc.start(t); osc.stop(t + dur + 0.02);
  }

  function scheduleStep(ctx, dest, beat, step, time) {
    const i = ((step % 16) + 16) % 16;
    if (beat.kick[i]) scheduleKick(ctx, dest, time, beat.kick[i]);
    if (beat.snare[i]) scheduleSnare(ctx, dest, time, beat.snare[i]);
    if (beat.hihat[i]) scheduleHihat(ctx, dest, time, false, beat.hihat[i]);
    if (beat.openHat && beat.openHat[i]) scheduleHihat(ctx, dest, time, true, beat.openHat[i]);
    if (beat.bass && beat.bass[i]) scheduleBass(ctx, dest, time, beat.bass[i], beat.bassKind);
  }

  /* ── Live Beat Engine ──────────────────────────────────────── */

  class BeatEngine {
    constructor() {
      this.ctx = null;
      this.analyser = null;
      this.master = null;
      this.timer = null;
      this.running = false;
      this.beatType = 'hiphop';
      this.customUrl = null;
      this.buffer = null;
      this.bufferPromise = null;
      this.source = null;
      this._step = 0;
      this._nextTime = 0;
      this._volume = DEFAULT_VOLUME;
      this._fallback = false;
    }

    get beat() {
      return BEATS[this.beatType] || BEATS.hiphop;
    }

    get isPlaying() {
      return this.running;
    }

    get isCustom() {
      return !!this.buffer;
    }

    /**
     * Load a beat. Safe to call repeatedly with the same arguments.
     * @returns {Promise<void>}
     */
    async load(beatType, customUrl) {
      const nextType = BEATS[beatType] ? beatType : 'hiphop';
      const nextUrl = customUrl || null;

      if (this.beatType === nextType && this.customUrl === nextUrl && (this.buffer || !nextUrl)) {
        return;
      }

      this.stop();
      this.beatType = nextType;
      this.customUrl = nextUrl;
      this.buffer = null;
      this.bufferPromise = null;
      this._fallback = false;

      if (!nextUrl) return;

      const ctx = getAudioContext();
      this.bufferPromise = (async () => {
        try {
          const res = await fetch(nextUrl, { cache: 'force-cache' });
          if (!res.ok) throw new Error('Beat download failed');
          const data = await res.arrayBuffer();
          const decoded = await ctx.decodeAudioData(data.slice(0));
          // Guard against a newer load having started while we decoded.
          if (this.customUrl !== nextUrl) return;
          this.buffer = decoded;
        } catch (err) {
          console.warn('[BeatEngine] custom beat failed, using synth fallback', err);
          if (this.customUrl === nextUrl) {
            this._fallback = true;
            this.beatType = 'hiphop';
          }
          throw err;
        } finally {
          this.bufferPromise = null;
        }
      })();

      try { await this.bufferPromise; } catch (_) { /* handled */ }
    }

    setVolume(volume) {
      this._volume = Math.max(0, Math.min(1, Number(volume) || 0));
      if (this.master && this.ctx) {
        this.master.gain.cancelScheduledValues(this.ctx.currentTime);
        this.master.gain.setTargetAtTime(this._volume, this.ctx.currentTime, 0.02);
      }
      return this._volume;
    }

    _createOutput() {
      const ctx = getAudioContext();
      const master = ctx.createGain();
      const compressor = ctx.createDynamicsCompressor();
      const analyser = ctx.createAnalyser();

      master.gain.value = 0.0001;
      compressor.threshold.value = -16;
      compressor.knee.value = 18;
      compressor.ratio.value = 3.5;
      compressor.attack.value = 0.004;
      compressor.release.value = 0.22;
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.82;

      master.connect(compressor);
      compressor.connect(analyser);
      analyser.connect(ctx.destination);

      this.ctx = ctx;
      this.master = master;
      this.analyser = analyser;
      return master;
    }

    /**
     * Start playback at a beat offset (seconds).
     * @param {number} offset seconds into the beat
     * @returns {Promise<void>}
     */
    async start(offset) {
      if (this.bufferPromise) {
        try { await this.bufferPromise; } catch (_) { /* fallback used */ }
      }
      this.stop();

      const ctx = getAudioContext();
      if (ctx.state === 'suspended') {
        try { await ctx.resume(); } catch (_) { /* ignore */ }
      }

      const master = this._createOutput();
      const startAt = ctx.currentTime + START_DELAY;
      const safeOffset = Math.max(0, Number(offset) || 0);
      this.running = true;

      // Fade in master so a restart never clicks.
      master.gain.setValueAtTime(0.0001, ctx.currentTime);
      master.gain.exponentialRampToValueAtTime(Math.max(this._volume, 0.0002), startAt);

      if (this.buffer) {
        const src = ctx.createBufferSource();
        src.buffer = this.buffer;
        src.loop = true;
        src.connect(master);
        const duration = this.buffer.duration;
        const loopOffset = duration > 0 ? safeOffset % duration : 0;
        src.start(startAt, loopOffset);
        this.source = src;
        return;
      }

      // Synthesized beat. Align the sequencer to the requested offset.
      const beat = this.beat;
      const stepDur = (60 / beat.bpm) / 4;
      this._step = Math.floor(safeOffset / stepDur);
      this._nextTime = startAt;
      this._stepDur = stepDur;
      this._schedule();
    }

    _schedule() {
      if (!this.running || !this.ctx) return;
      const ctx = this.ctx;
      const beat = this.beat;
      const stepDur = this._stepDur || ((60 / beat.bpm) / 4);
      const horizon = ctx.currentTime + SCHEDULE_AHEAD;

      while (this._nextTime < horizon) {
        const i = ((this._step % 16) + 16) % 16;
        const swingShift = (beat.swing && i % 2 === 1) ? beat.swing * stepDur : 0;
        const when = this._nextTime + swingShift;
        scheduleStep(ctx, this.master, beat, i, when);
        this._step++;
        this._nextTime += stepDur;
      }

      this.timer = global.setTimeout(() => this._schedule(), LOOKAHEAD_MS);
    }

    stop() {
      this.running = false;
      if (this.timer) {
        global.clearTimeout(this.timer);
        this.timer = null;
      }

      if (this.source) {
        try { this.source.stop(); } catch (_) { /* ignore */ }
        try { this.source.disconnect(); } catch (_) { /* ignore */ }
        this.source = null;
      }

      if (this.master && this.ctx) {
        const node = this.master;
        const analyser = this.analyser;
        try {
          const now = this.ctx.currentTime;
          node.gain.cancelScheduledValues(now);
          node.gain.setValueAtTime(Math.max(node.gain.value, 0.0001), now);
          node.gain.exponentialRampToValueAtTime(0.0001, now + 0.035);
          global.setTimeout(() => {
            try { node.disconnect(); } catch (_) { /* ignore */ }
            try { if (analyser) analyser.disconnect(); } catch (_) { /* ignore */ }
          }, 80);
        } catch (_) { /* ignore */ }
        this.master = null;
        this.analyser = null;
      }
    }

    destroy() {
      this.stop();
      this.buffer = null;
      this.bufferPromise = null;
      this.customUrl = null;
    }
  }

  /* ── Offline render helpers ────────────────────────────────── */

  /**
   * Schedule a synthesized beat into an OfflineAudioContext.
   * @param {OfflineAudioContext} ctx
   * @param {{beatType?: string, bpm?: number, duration: number, destination?: AudioNode, volume?: number}} opts
   */
  function renderBeat(ctx, opts) {
    const options = opts || {};
    const beat = BEATS[options.beatType] || BEATS.hiphop;
    const bpm = options.bpm || beat.bpm;
    const duration = Math.max(0.1, options.duration || 1);
    const volume = options.volume == null ? 0.55 : options.volume;
    const destination = options.destination || ctx.destination;

    const master = ctx.createGain();
    master.gain.value = volume;
    master.connect(destination);

    const stepDur = (60 / bpm) / 4;
    const totalSteps = Math.ceil(duration / stepDur);

    for (let step = 0; step < totalSteps; step++) {
      const i = step % 16;
      const swingShift = (beat.swing && i % 2 === 1) ? beat.swing * stepDur : 0;
      const when = step * stepDur + swingShift;
      if (when >= duration) break;
      scheduleStep(ctx, master, beat, i, when);
    }

    return master;
  }

  /**
   * Loop a decoded audio buffer across a duration in an OfflineAudioContext.
   */
  function renderLoopedBuffer(ctx, buffer, opts) {
    if (!buffer || !buffer.duration) return null;
    const options = opts || {};
    const duration = Math.max(0, options.duration || 0);
    const volume = options.volume == null ? 0.55 : options.volume;
    const startAt = Math.max(0, options.startAt || 0);
    const destination = options.destination || ctx.destination;

    const gain = ctx.createGain();
    gain.gain.value = volume;
    gain.connect(destination);

    let dst = startAt;
    let srcOffset = (options.offset || 0) % buffer.duration;
    let remaining = duration - startAt;

    while (remaining > 0.001) {
      const chunk = Math.min(remaining, buffer.duration - srcOffset);
      if (chunk <= 0.001) { srcOffset = 0; continue; }
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(gain);
      node.start(dst, srcOffset, chunk);
      dst += chunk;
      remaining -= chunk;
      srcOffset = 0;
    }
    return gain;
  }

  /* ── Public API ────────────────────────────────────────────── */

  const api = {
    BEATS,
    BeatEngine,
    getAudioContext,
    unlockAudio,
    renderBeat,
    renderLoopedBuffer,
    getBeat(beatType) {
      return BEATS[beatType] || BEATS.hiphop;
    },
  };

  global.BeatCollabAudio = api;
})(typeof window !== 'undefined' ? window : globalThis);
