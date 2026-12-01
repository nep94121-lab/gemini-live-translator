function defaultNowMs() {
  if (typeof globalThis.performance?.now === 'function') {
    return globalThis.performance.now();
  }
  return Date.now();
}

function decodeBase64ToInt16(base64) {
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Int16Array(bytes.buffer);
  }
  if (typeof globalThis.Buffer === 'function') {
    const buf = globalThis.Buffer.from(base64, 'base64');
    return new Int16Array(
      buf.buffer,
      buf.byteOffset,
      Math.floor(buf.byteLength / 2)
    );
  }
  throw new Error('Base64 decoder unavailable');
}

function normalizePcm16Input(pcmInput) {
  if (!pcmInput) return new Int16Array(0);
  if (typeof pcmInput === 'string') {
    return decodeBase64ToInt16(pcmInput);
  }
  if (pcmInput instanceof Int16Array) {
    return pcmInput;
  }
  if (pcmInput instanceof ArrayBuffer) {
    return new Int16Array(pcmInput);
  }
  if (ArrayBuffer.isView(pcmInput)) {
    return new Int16Array(
      pcmInput.buffer,
      pcmInput.byteOffset,
      Math.floor(pcmInput.byteLength / 2)
    );
  }
  return new Int16Array(0);
}

export function createAudioPlayer(options = {}) {
  const getSpeed =
    typeof options.getSpeed === 'function' ? options.getSpeed : () => 1.2;
  const sampleRate =
    typeof options.sampleRate === 'number' && options.sampleRate > 0
      ? options.sampleRate
      : 24000;
  const jitterBufferSec =
    typeof options.jitterBufferSec === 'number' && options.jitterBufferSec >= 0
      ? options.jitterBufferSec
      : 0.045;
  const crossfadeSec =
    typeof options.crossfadeSec === 'number' && options.crossfadeSec >= 0
      ? options.crossfadeSec
      : 0.003;
  const tickIntervalMs =
    typeof options.tickIntervalMs === 'number' && options.tickIntervalMs > 0
      ? options.tickIntervalMs
      : 90;
  const nowMs = typeof options.nowMs === 'function' ? options.nowMs : defaultNowMs;
  const setTimer =
    typeof options.setTimer === 'function'
      ? options.setTimer
      : globalThis.setTimeout.bind(globalThis);
  const clearTimer =
    typeof options.clearTimer === 'function'
      ? options.clearTimer
      : globalThis.clearTimeout.bind(globalThis);
  const setIntervalFn =
    typeof options.setIntervalFn === 'function'
      ? options.setIntervalFn
      : globalThis.setInterval.bind(globalThis);
  const clearIntervalFn =
    typeof options.clearIntervalFn === 'function'
      ? options.clearIntervalFn
      : globalThis.clearInterval.bind(globalThis);
  const enableKeepAliveOscillator =
    options.enableKeepAliveOscillator !== false;
  const isDocumentHidden =
    typeof options.isDocumentHidden === 'function'
      ? options.isDocumentHidden
      : () =>
          typeof globalThis.document !== 'undefined' &&
          globalThis.document.visibilityState === 'hidden';
  const createAudioContextFn =
    typeof options.createAudioContext === 'function'
      ? options.createAudioContext
      : () => {
          const Ctx =
            globalThis.AudioContext || globalThis.webkitAudioContext;
          if (!Ctx) throw new Error('AudioContext is not supported');
          return new Ctx({ sampleRate });
        };

  let ctx = null;
  let playbackStreamDest = null;
  let keepAliveOscillator = null;
  let nextPlayTime = 0;
  let wallNextPlayMs = 0;
  let entrySeq = 1;
  let entries = [];
  const turnTimings = new Map();
  let tickTimer = null;
  let lastSpeakerState = false;

  function clampSpeed(rate) {
    const n = Number(rate);
    if (!Number.isFinite(n) || n <= 0) return 1.2;
    return Math.max(0.5, Math.min(3.0, n));
  }

  function getOrCreateTurnTiming(turnId) {
    let t = turnTimings.get(turnId);
    if (!t) {
      t = {
        turnId,
        audioStartTime: null,
        audioEndTime: 0,
        wallStartMs: null,
        wallEndMs: 0,
        activeCount: 0,
        completed: false,
        startedNotified: false,
        lastEnqueuedAtMs: nowMs(),
      };
      turnTimings.set(turnId, t);
    }
    return t;
  }

  function notifySpeakerStateIfChanged() {
    const active = isAudioOutputActive();
    if (active !== lastSpeakerState) {
      lastSpeakerState = active;
      options.onSpeakerStateChange?.(active);
    }
  }

  function stopTickLoopIfIdle() {
    if (!tickTimer) return;
    const anyActive = entries.some((e) => !e.ended);
    if (!anyActive) {
      clearIntervalFn(tickTimer);
      tickTimer = null;
    }
  }

  function ensureTickLoop() {
    if (tickTimer) return;
    tickTimer = setIntervalFn(() => {
      options.onPlaybackTick?.({
        nowAudio: ctx ? ctx.currentTime : 0,
        nowWallMs: nowMs(),
        isRunning: ctx?.state === 'running',
      });
      notifySpeakerStateIfChanged();
      stopTickLoopIfIdle();
    }, tickIntervalMs);
  }

  function ensureContext() {
    if (!ctx) {
      ctx = createAudioContextFn({ sampleRate });
      if (enableKeepAliveOscillator && typeof ctx.createOscillator === 'function') {
        try {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.value = 24;
          gain.gain.value = 0.00018;
          osc.connect(gain);
          gain.connect(ctx.destination);
          if (typeof ctx.createMediaStreamDestination === 'function') {
            playbackStreamDest = ctx.createMediaStreamDestination();
            gain.connect(playbackStreamDest);
          }
          osc.start();
          keepAliveOscillator = osc;
        } catch {}
      }
    }

    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      try {
        Promise.resolve(ctx.resume()).catch(() => {});
      } catch {}
    }
    return ctx;
  }

  async function unlockFromGesture() {
    const audioCtx = ensureContext();
    if (!audioCtx) return false;
    if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      try {
        await audioCtx.resume();
      } catch {
        return false;
      }
    }
    notifySpeakerStateIfChanged();
    return audioCtx.state === 'running';
  }

  function createSourceNode(audioBuffer, rate) {
    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    if (source.playbackRate) {
      source.playbackRate.value = rate;
    }
    source.connect(ctx.destination);
    if (playbackStreamDest && isDocumentHidden()) {
      try {
        source.connect(playbackStreamDest);
      } catch {}
    }
    return source;
  }

  function markEntryEnded(entry) {
    if (!entry || entry.ended) return;
    entry.ended = true;
    if (entry.fallbackTimerId !== null) {
      clearTimer(entry.fallbackTimerId);
      entry.fallbackTimerId = null;
    }

    const turn = turnTimings.get(entry.turnId);
    if (turn) {
      turn.activeCount = Math.max(0, turn.activeCount - 1);
      if (turn.activeCount === 0) {
        turn.completed = true;
        options.onTurnAudioEnd?.({
          turnId: turn.turnId,
          audioStartTime: turn.audioStartTime,
          audioEndTime: turn.audioEndTime,
          wallStartMs: turn.wallStartMs,
          wallEndMs: turn.wallEndMs,
        });
      }
    }

    entries = entries.filter((e) => !e.ended);
    notifySpeakerStateIfChanged();
    options.onPlaybackTick?.({
      nowAudio: ctx ? ctx.currentTime : 0,
      nowWallMs: nowMs(),
      isRunning: ctx?.state === 'running',
    });
    stopTickLoopIfIdle();
  }

  function enqueuePcm24k(turnId, pcmInput) {
    const pcm16 = normalizePcm16Input(pcmInput);
    if (pcm16.length === 0) return null;

    const audioCtx = ensureContext();
    const len = pcm16.length;
    const float32 = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      float32[i] = pcm16[i] / 32768;
    }

    // 3ms linear crossfade envelope on chunk edges to prevent clicks/pops
    const fadeSamples = Math.min(
      Math.round(sampleRate * crossfadeSec),
      Math.floor(len / 4)
    );
    if (fadeSamples > 0) {
      for (let i = 0; i < fadeSamples; i++) {
        const gain = i / fadeSamples;
        float32[i] *= gain;
        float32[len - 1 - i] *= gain;
      }
    }

    const audioBuffer = audioCtx.createBuffer(1, len, sampleRate);
    audioBuffer.getChannelData(0).set(float32);

    const rate = clampSpeed(getSpeed());
    const turn = getOrCreateTurnTiming(turnId);
    const nowWall = nowMs();
    turn.lastEnqueuedAtMs = nowWall;
    turn.completed = false;
    turn.activeCount += 1;

    const isRunning = audioCtx.state === 'running';
    const fadeSec = fadeSamples / sampleRate;

    if (isRunning) {
      const now = audioCtx.currentTime;
      const hasActiveAudio = entries.some((e) => !e.ended && e.mode === 'audio');
      const isIdle = !hasActiveAudio || nextPlayTime <= now + 0.004;
      const overlapSecAt1x = isIdle ? 0 : fadeSec;
      const startAt = isIdle
        ? now + jitterBufferSec
        : Math.max(now, nextPlayTime - overlapSecAt1x / rate);
      const effectiveDuration = audioBuffer.duration / rate;
      const endAt = startAt + effectiveDuration;
      nextPlayTime = endAt;

      const source = createSourceNode(audioBuffer, rate);
      const entry = {
        id: entrySeq++,
        turnId,
        mode: 'audio',
        buffer: audioBuffer,
        source,
        startTime: startAt,
        endTime: endAt,
        wallStartMs: nowWall + Math.max(0, (startAt - now) * 1000),
        wallEndMs: nowWall + Math.max(0, (endAt - now) * 1000),
        rate,
        overlapSecAt1x,
        fallbackTimerId: null,
        ended: false,
      };
      entries.push(entry);

      if (turn.audioStartTime === null) {
        turn.audioStartTime = startAt;
      } else {
        turn.audioStartTime = Math.min(turn.audioStartTime, startAt);
      }
      turn.audioEndTime = Math.max(turn.audioEndTime || 0, endAt);
      if (turn.wallStartMs === null) {
        turn.wallStartMs = entry.wallStartMs;
      }
      turn.wallEndMs = Math.max(turn.wallEndMs || 0, entry.wallEndMs);

      source.onended = () => {
        markEntryEnded(entry);
      };
      source.start(startAt);

      if (!turn.startedNotified) {
        turn.startedNotified = true;
        options.onTurnAudioStart?.({
          turnId,
          audioStartTime: turn.audioStartTime,
          audioEndTime: turn.audioEndTime,
        });
      }
      options.onTurnTimingUpdated?.({
        turnId,
        audioStartTime: turn.audioStartTime,
        audioEndTime: turn.audioEndTime,
      });
      notifySpeakerStateIfChanged();
      ensureTickLoop();
      return entry;
    }

    // Fallback path when AudioContext remains suspended (headless/non-gesture):
    // Track wall-clock playback window so turns never freeze at currentTime === 0.
    const hasActiveWall = entries.some((e) => !e.ended && e.mode === 'wall');
    const isIdleWall = !hasActiveWall || wallNextPlayMs <= nowWall + 4;
    const overlapSecAt1x = isIdleWall ? 0 : fadeSec;
    const startWallMs = isIdleWall
      ? nowWall + jitterBufferSec * 1000
      : Math.max(nowWall, wallNextPlayMs - (overlapSecAt1x / rate) * 1000);
    const durationMs = (audioBuffer.duration / rate) * 1000;
    const endWallMs = startWallMs + durationMs;
    wallNextPlayMs = endWallMs;

    const entry = {
      id: entrySeq++,
      turnId,
      mode: 'wall',
      buffer: audioBuffer,
      source: null,
      startTime: 0,
      endTime: 0,
      wallStartMs: startWallMs,
      wallEndMs: endWallMs,
      rate,
      overlapSecAt1x,
      fallbackTimerId: null,
      ended: false,
    };
    entries.push(entry);

    if (turn.wallStartMs === null) {
      turn.wallStartMs = startWallMs;
    } else {
      turn.wallStartMs = Math.min(turn.wallStartMs, startWallMs);
    }
    turn.wallEndMs = Math.max(turn.wallEndMs || 0, endWallMs);

    const delayMs = Math.max(10, Math.ceil(endWallMs - nowWall));
    entry.fallbackTimerId = setTimer(() => {
      markEntryEnded(entry);
    }, delayMs);

    if (!turn.startedNotified) {
      turn.startedNotified = true;
      options.onTurnAudioStart?.({
        turnId,
        audioStartTime: turn.audioStartTime,
        audioEndTime: turn.audioEndTime,
        wallStartMs: turn.wallStartMs,
        wallEndMs: turn.wallEndMs,
      });
    }
    options.onTurnTimingUpdated?.({
      turnId,
      audioStartTime: turn.audioStartTime,
      audioEndTime: turn.audioEndTime,
      wallStartMs: turn.wallStartMs,
      wallEndMs: turn.wallEndMs,
    });
    notifySpeakerStateIfChanged();
    ensureTickLoop();
    return entry;
  }

  function setSpeed(newRate) {
    const clampedRate = clampSpeed(newRate);
    if (!ctx) return clampedRate;

    const affectedTurnIds = new Set();

    if (ctx.state === 'running') {
      const now = ctx.currentTime;
      const activeAudio = entries.filter((e) => !e.ended && e.mode === 'audio');
      activeAudio.sort((a, b) => a.startTime - b.startTime);

      let cursor = now;
      const updatedTurnBounds = new Map();

      for (const entry of activeAudio) {
        affectedTurnIds.add(entry.turnId);
        if (entry.startTime <= now) {
          const remainingWall = Math.max(0, entry.endTime - now);
          const remainingBuf = Math.min(
            entry.buffer.duration,
            remainingWall * entry.rate
          );
          if (entry.source?.playbackRate) {
            if (typeof entry.source.playbackRate.setValueAtTime === 'function') {
              try {
                entry.source.playbackRate.setValueAtTime(clampedRate, now);
              } catch {}
            }
            entry.source.playbackRate.value = clampedRate;
          }
          entry.rate = clampedRate;
          entry.endTime = now + remainingBuf / clampedRate;
          cursor = Math.max(cursor, entry.endTime);
        } else {
          if (entry.source) {
            entry.source.onended = null;
            try {
              entry.source.stop();
            } catch {}
            try {
              entry.source.disconnect();
            } catch {}
          }
          const overlap = entry.overlapSecAt1x / clampedRate;
          const startAt = Math.max(now, cursor - overlap);
          const endAt = startAt + entry.buffer.duration / clampedRate;
          const newSrc = createSourceNode(entry.buffer, clampedRate);
          newSrc.onended = () => {
            markEntryEnded(entry);
          };
          newSrc.start(startAt);
          entry.source = newSrc;
          entry.startTime = startAt;
          entry.endTime = endAt;
          entry.rate = clampedRate;
          cursor = endAt;
        }

        const bounds = updatedTurnBounds.get(entry.turnId) || {
          minStart: entry.startTime,
          maxEnd: entry.endTime,
        };
        bounds.minStart = Math.min(bounds.minStart, entry.startTime);
        bounds.maxEnd = Math.max(bounds.maxEnd, entry.endTime);
        updatedTurnBounds.set(entry.turnId, bounds);
      }

      nextPlayTime = Math.max(now, cursor);

      for (const [turnId, bounds] of updatedTurnBounds.entries()) {
        const turn = turnTimings.get(turnId);
        if (!turn) continue;
        if (turn.audioStartTime === null || turn.audioStartTime > now) {
          turn.audioStartTime = bounds.minStart;
        }
        turn.audioEndTime = bounds.maxEnd;
        options.onTurnTimingUpdated?.({
          turnId,
          audioStartTime: turn.audioStartTime,
          audioEndTime: turn.audioEndTime,
        });
      }
    }

    // Rescale any suspended wall-clock fallback entries
    const nowWall = nowMs();
    const activeWall = entries.filter((e) => !e.ended && e.mode === 'wall');
    if (activeWall.length > 0) {
      activeWall.sort((a, b) => a.wallStartMs - b.wallStartMs);
      let wallCursor = nowWall;
      const wallBounds = new Map();

      for (const entry of activeWall) {
        if (entry.fallbackTimerId !== null) {
          clearTimer(entry.fallbackTimerId);
          entry.fallbackTimerId = null;
        }
        if (entry.wallStartMs <= nowWall) {
          const remainingWallMs = Math.max(0, entry.wallEndMs - nowWall);
          const remainingBuf = Math.min(
            entry.buffer.duration,
            (remainingWallMs / 1000) * entry.rate
          );
          entry.rate = clampedRate;
          entry.wallEndMs = nowWall + (remainingBuf / clampedRate) * 1000;
          wallCursor = Math.max(wallCursor, entry.wallEndMs);
        } else {
          const overlapMs = (entry.overlapSecAt1x / clampedRate) * 1000;
          const startWall = Math.max(nowWall, wallCursor - overlapMs);
          const endWall = startWall + (entry.buffer.duration / clampedRate) * 1000;
          entry.wallStartMs = startWall;
          entry.wallEndMs = endWall;
          entry.rate = clampedRate;
          wallCursor = endWall;
        }
        entry.fallbackTimerId = setTimer(() => {
          markEntryEnded(entry);
        }, Math.max(10, Math.ceil(entry.wallEndMs - nowWall)));

        const bounds = wallBounds.get(entry.turnId) || {
          minStart: entry.wallStartMs,
          maxEnd: entry.wallEndMs,
        };
        bounds.minStart = Math.min(bounds.minStart, entry.wallStartMs);
        bounds.maxEnd = Math.max(bounds.maxEnd, entry.wallEndMs);
        wallBounds.set(entry.turnId, bounds);
      }

      wallNextPlayMs = Math.max(nowWall, wallCursor);

      for (const [turnId, bounds] of wallBounds.entries()) {
        const turn = turnTimings.get(turnId);
        if (!turn) continue;
        if (turn.wallStartMs === null || turn.wallStartMs > nowWall) {
          turn.wallStartMs = bounds.minStart;
        }
        turn.wallEndMs = bounds.maxEnd;
        options.onTurnTimingUpdated?.({
          turnId,
          audioStartTime: turn.audioStartTime,
          audioEndTime: turn.audioEndTime,
          wallStartMs: turn.wallStartMs,
          wallEndMs: turn.wallEndMs,
        });
      }
    }

    notifySpeakerStateIfChanged();
    return clampedRate;
  }

  function getTurnTiming(turnId) {
    return turnTimings.get(turnId) || null;
  }

  function getTurnProgress(turnId) {
    const turn = turnTimings.get(turnId);
    if (!turn) return null;

    if (
      ctx &&
      ctx.state === 'running' &&
      turn.audioStartTime !== null &&
      turn.audioEndTime > turn.audioStartTime
    ) {
      const now = ctx.currentTime;
      if (now + 0.02 < turn.audioStartTime) {
        return { state: 'queued', progress: 0 };
      }
      if (now <= turn.audioEndTime + 0.04 || turn.activeCount > 0) {
        const dur = Math.max(0.08, turn.audioEndTime - turn.audioStartTime);
        const progress = Math.min(
          1,
          Math.max(0, (now - turn.audioStartTime) / dur)
        );
        return { state: 'speaking', progress };
      }
      return { state: 'played', progress: 1 };
    }

    if (turn.wallStartMs !== null && turn.wallEndMs > turn.wallStartMs) {
      const nowWall = nowMs();
      if (nowWall + 20 < turn.wallStartMs) {
        return { state: 'queued', progress: 0 };
      }
      if (nowWall <= turn.wallEndMs + 40 || turn.activeCount > 0) {
        const dur = Math.max(80, turn.wallEndMs - turn.wallStartMs);
        const progress = Math.min(
          1,
          Math.max(0, (nowWall - turn.wallStartMs) / dur)
        );
        return { state: 'speaking', progress };
      }
      return { state: 'played', progress: 1 };
    }

    return null;
  }

  function isAudioOutputActive() {
    if (!ctx || ctx.state !== 'running') return false;
    const hasRunningEntry = entries.some((e) => !e.ended && e.mode === 'audio');
    return hasRunningEntry && nextPlayTime > ctx.currentTime + 0.03;
  }

  function isPlaying() {
    return entries.some((e) => !e.ended);
  }

  function clear() {
    for (const entry of entries) {
      entry.ended = true;
      if (entry.fallbackTimerId !== null) {
        clearTimer(entry.fallbackTimerId);
        entry.fallbackTimerId = null;
      }
      if (entry.source) {
        entry.source.onended = null;
        try {
          entry.source.stop();
        } catch {}
        try {
          entry.source.disconnect();
        } catch {}
      }
    }
    entries = [];
    turnTimings.clear();
    if (ctx) {
      nextPlayTime = ctx.currentTime;
    } else {
      nextPlayTime = 0;
    }
    wallNextPlayMs = nowMs();
    stopTickLoopIfIdle();
    notifySpeakerStateIfChanged();
  }

  function destroy() {
    clear();
    if (keepAliveOscillator) {
      try {
        keepAliveOscillator.stop();
      } catch {}
      try {
        keepAliveOscillator.disconnect();
      } catch {}
      keepAliveOscillator = null;
    }
    playbackStreamDest = null;
    if (ctx && typeof ctx.close === 'function') {
      try {
        Promise.resolve(ctx.close()).catch(() => {});
      } catch {}
    }
    ctx = null;
  }

  return {
    ensureContext,
    unlockFromGesture,
    enqueuePcm24k,
    setSpeed,
    getTurnTiming,
    getTurnProgress,
    isAudioOutputActive,
    isPlaying,
    getContext: () => ctx,
    getPlaybackStreamDest: () => playbackStreamDest,
    getCurrentTime: () => (ctx ? ctx.currentTime : 0),
    getState: () => (ctx ? ctx.state : 'uninitialized'),
    getNextPlayTime: () => nextPlayTime,
    getActiveEntryCount: () => entries.filter((e) => !e.ended).length,
    clear,
    destroy,
  };
}

export function syncWordHighlightElement(textEl, rawText, progress = 0.35) {
  if (!textEl) return;
  const doc = textEl.ownerDocument || globalThis.document;
  if (!doc) return;

  const clean = (rawText || '').replace(/\s{2,}/g, ' ').trim();
  if (!clean) {
    if (textEl._hlClean !== '' || textEl.textContent !== '') {
      textEl.textContent = '';
    }
    textEl._hlClean = '';
    textEl._hlWords = [];
    textEl._hlSpans = [];
    textEl._hlRangeKey = '';
    return;
  }

  const words = clean.split(' ');
  const total = words.length;

  if (textEl._hlClean !== clean) {
    const prevWords = textEl._hlWords;
    const prevSpans = textEl._hlSpans;
    const canIncrementalAppend =
      Array.isArray(prevWords) &&
      Array.isArray(prevSpans) &&
      prevWords.length > 0 &&
      words.length >= prevWords.length &&
      prevSpans.length === prevWords.length &&
      prevWords.every((w, idx) => words[idx] === w);

    if (canIncrementalAppend) {
      for (let i = prevWords.length; i < total; i++) {
        textEl.appendChild(doc.createTextNode(' '));
        const sp = doc.createElement('span');
        sp.className = 'word-upcoming';
        sp.textContent = words[i];
        textEl.appendChild(sp);
        prevSpans.push(sp);
      }
      textEl._hlClean = clean;
      textEl._hlWords = words;
      textEl._hlRangeKey = '';
    } else {
      textEl.textContent = '';
      const spans = [];
      for (let i = 0; i < total; i++) {
        if (i > 0) {
          textEl.appendChild(doc.createTextNode(' '));
        }
        const sp = doc.createElement('span');
        sp.className = 'word-upcoming';
        sp.textContent = words[i];
        textEl.appendChild(sp);
        spans.push(sp);
      }
      textEl._hlClean = clean;
      textEl._hlWords = words;
      textEl._hlSpans = spans;
      textEl._hlRangeKey = '';
    }
  }

  let activeStart = 0;
  let activeEnd = 1;
  if (total > 1) {
    const clamped = Math.min(0.96, Math.max(0, Number(progress) || 0));
    activeStart = Math.min(total - 1, Math.floor(clamped * total));
    const activeCount = total >= 5 ? 2 : 1;
    activeEnd = Math.min(total, activeStart + activeCount);
  }

  const rangeKey = `${activeStart}:${activeEnd}:${total}`;
  if (textEl._hlRangeKey === rangeKey) {
    return;
  }

  const spans = textEl._hlSpans || [];
  for (let i = 0; i < spans.length; i++) {
    const targetClass =
      i < activeStart
        ? 'word-spoken'
        : i < activeEnd
          ? 'word-active'
          : 'word-upcoming';
    if (spans[i].className !== targetClass) {
      spans[i].className = targetClass;
    }
  }
  textEl._hlRangeKey = rangeKey;
}
