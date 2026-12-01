function defaultNowMs() {
  if (typeof globalThis.performance?.now === 'function') {
    return globalThis.performance.now();
  }
  return Date.now();
}

function joinTranscriptSegment(prevText, deltaText) {
  const prev = typeof prevText === 'string' ? prevText : '';
  const delta = typeof deltaText === 'string' ? deltaText : '';
  if (!delta) return prev;
  if (!prev) return delta;
  const needsSpace =
    prev.length > 0 &&
    !/\s$/.test(prev) &&
    !/^\s/.test(delta) &&
    !/^[,.;:!?…'")\]]/.test(delta);
  return `${prev}${needsSpace ? ' ' : ''}${delta}`;
}

export function createTurnManager(callbacks = {}, options = {}) {
  const now = typeof options.now === 'function' ? options.now : defaultNowMs;
  const wallNow =
    typeof options.wallNow === 'function' ? options.wallNow : () => Date.now();
  const maxHistory =
    typeof options.maxHistory === 'number' && options.maxHistory > 0
      ? Math.floor(options.maxHistory)
      : 20;
  const defaultCleanVnFn =
    typeof options.cleanVnFn === 'function' ? options.cleanVnFn : (raw) => raw;
  const defaultCleanEnFn =
    typeof options.cleanEnFn === 'function' ? options.cleanEnFn : (raw) => raw;

  let nextTurnId = 1;
  const turnsById = new Map();
  const turnOrder = [];
  const awaitingOutputQueue = [];
  const history = [];

  let activeInputTurnId = null;
  let activeOutputTurnId = null;

  function removeFromQueue(turnId) {
    let idx = awaitingOutputQueue.indexOf(turnId);
    while (idx !== -1) {
      awaitingOutputQueue.splice(idx, 1);
      idx = awaitingOutputQueue.indexOf(turnId);
    }
  }

  function pushHistory(vnText, enText) {
    const vn = typeof vnText === 'string' ? vnText.trim() : '';
    const en = typeof enText === 'string' ? enText.trim() : '';
    if (!vn || !en) return false;
    const last = history[history.length - 1];
    if (last && last.vn === vn && last.en === en) return false;
    history.push({ vn, en, ts: wallNow() });
    if (history.length > maxHistory) {
      history.splice(0, history.length - maxHistory);
    }
    callbacks.onHistoryChanged?.(history.slice());
    return true;
  }

  function createTurnRecord(source = 'voice') {
    const id = nextTurnId++;
    const turn = {
      id,
      source,
      vnRawText: '',
      vnText: '',
      enText: '',
      audioStartTime: null,
      audioEndTime: 0,
      status: 'capturing',
      createdAtMs: now(),
      inputEndedAtMs: null,
      firstByteAtMs: null,
      completedAtMs: null,
      hasAudio: false,
      sawTurnCompleteInProgress: false,
      recordedHistory: false,
      meta: {},
    };
    turnsById.set(id, turn);
    turnOrder.push(id);
    return turn;
  }

  function startInputTurn({ source = 'voice' } = {}) {
    if (activeInputTurnId !== null) {
      const existing = turnsById.get(activeInputTurnId);
      if (
        existing &&
        existing.status === 'capturing' &&
        !existing.enText &&
        !existing.hasAudio
      ) {
        return existing;
      }
      if (existing && existing.status === 'capturing') {
        existing.status = 'awaiting_translation';
        existing.inputEndedAtMs = existing.inputEndedAtMs ?? now();
      }
      activeInputTurnId = null;
    }

    const turn = createTurnRecord(source);
    activeInputTurnId = turn.id;
    awaitingOutputQueue.push(turn.id);
    callbacks.onTurnCreated?.(turn);
    return turn;
  }

  function cancelInputTurn(turnId = activeInputTurnId) {
    if (turnId == null) return false;
    const turn = turnsById.get(turnId);
    if (!turn) return false;
    if (
      turn.status !== 'capturing' ||
      turn.vnText ||
      turn.enText ||
      turn.hasAudio
    ) {
      return false;
    }
    turnsById.delete(turnId);
    const orderIdx = turnOrder.indexOf(turnId);
    if (orderIdx !== -1) turnOrder.splice(orderIdx, 1);
    removeFromQueue(turnId);
    if (activeInputTurnId === turnId) {
      activeInputTurnId = null;
    }
    if (activeOutputTurnId === turnId) {
      activeOutputTurnId = null;
    }
    callbacks.onTurnCancelled?.(turn);
    return true;
  }

  function endInputTurn(turnId = activeInputTurnId) {
    if (turnId == null) return null;
    const turn = turnsById.get(turnId);
    if (!turn) return null;
    if (activeInputTurnId === turnId) {
      activeInputTurnId = null;
    }
    if (turn.inputEndedAtMs === null) {
      turn.inputEndedAtMs = now();
    }
    if (turn.status === 'capturing') {
      turn.status = 'awaiting_translation';
    }
    return turn;
  }

  function resolveVnTargetTurn(explicitTurnId) {
    if (explicitTurnId != null && turnsById.has(explicitTurnId)) {
      return turnsById.get(explicitTurnId);
    }
    if (activeInputTurnId !== null && turnsById.has(activeInputTurnId)) {
      return turnsById.get(activeInputTurnId);
    }
    for (let i = awaitingOutputQueue.length - 1; i >= 0; i--) {
      const queued = turnsById.get(awaitingOutputQueue[i]);
      if (queued && queued.status !== 'completed' && queued.status !== 'interrupted') {
        return queued;
      }
    }
    if (activeOutputTurnId !== null && turnsById.has(activeOutputTurnId)) {
      const outTurn = turnsById.get(activeOutputTurnId);
      if (outTurn && outTurn.status !== 'completed' && outTurn.status !== 'interrupted') {
        return outTurn;
      }
    }
    return startInputTurn({ source: 'voice' });
  }

  function resolveOutputTurn(explicitTurnId) {
    if (explicitTurnId != null && turnsById.has(explicitTurnId)) {
      const explicit = turnsById.get(explicitTurnId);
      removeFromQueue(explicit.id);
      activeOutputTurnId = explicit.id;
      return explicit;
    }
    if (activeOutputTurnId !== null && turnsById.has(activeOutputTurnId)) {
      const current = turnsById.get(activeOutputTurnId);
      if (
        current &&
        current.status !== 'completed' &&
        current.status !== 'interrupted'
      ) {
        return current;
      }
      activeOutputTurnId = null;
    }
    while (awaitingOutputQueue.length > 0) {
      const candidateId = awaitingOutputQueue.shift();
      const candidate = turnsById.get(candidateId);
      if (
        candidate &&
        candidate.status !== 'completed' &&
        candidate.status !== 'interrupted'
      ) {
        activeOutputTurnId = candidate.id;
        return candidate;
      }
    }
    const created = createTurnRecord('voice');
    created.status = 'awaiting_translation';
    created.inputEndedAtMs = created.createdAtMs;
    activeOutputTurnId = created.id;
    callbacks.onTurnCreated?.(created);
    return created;
  }

  function appendVnDelta(
    rawDelta,
    { cleanFn = defaultCleanVnFn, filterFillers = true, turnId } = {}
  ) {
    const delta = typeof rawDelta === 'string' ? rawDelta : '';
    if (!delta) return null;
    const turn = resolveVnTargetTurn(turnId);
    turn.vnRawText = joinTranscriptSegment(turn.vnRawText, delta);
    const cleaned = String(cleanFn(turn.vnRawText, filterFillers) ?? '').trim();
    turn.vnText = cleaned;

    if (turn.vnRawText.trim().length > 0 && cleaned.length === 0) {
      callbacks.onFillerFiltered?.(turn, turn.vnRawText);
    } else if (cleaned) {
      callbacks.onTurnVnUpdated?.(turn);
    }
    return turn;
  }

  function markFirstOutputByte(turn) {
    const tNow = now();
    if (turn.inputEndedAtMs === null) {
      turn.inputEndedAtMs = Math.min(tNow, (turn.createdAtMs ?? tNow) - 180);
      if (turn.createdAtMs > tNow - 180) {
        turn.inputEndedAtMs = tNow - 180;
      }
    }
    if (turn.firstByteAtMs === null) {
      turn.firstByteAtMs = tNow;
      const ttfaMs = Math.max(
        1,
        turn.firstByteAtMs - (turn.inputEndedAtMs ?? turn.createdAtMs)
      );
      callbacks.onFirstOutputByte?.(turn, ttfaMs);
    }
  }

  function appendEnDelta(
    rawDelta,
    { cleanFn = defaultCleanEnFn, turnId } = {}
  ) {
    const delta = typeof rawDelta === 'string' ? String(cleanFn(rawDelta) ?? '') : '';
    if (!delta.trim()) return null;
    const turn = resolveOutputTurn(turnId);
    markFirstOutputByte(turn);
    turn.status = 'generating';
    turn.enText = joinTranscriptSegment(turn.enText, delta).replace(/\s{2,}/g, ' ').trim();
    callbacks.onTurnEnUpdated?.(turn);
    return turn;
  }

  function onAudioChunk(turnIdOrNull = null, audioMeta = {}) {
    const turn = resolveOutputTurn(turnIdOrNull);
    turn.hasAudio = true;
    markFirstOutputByte(turn);
    turn.status = 'generating';
    if (
      typeof audioMeta.audioStartTime === 'number' &&
      turn.audioStartTime === null
    ) {
      turn.audioStartTime = audioMeta.audioStartTime;
    }
    if (typeof audioMeta.audioEndTime === 'number') {
      turn.audioEndTime = Math.max(turn.audioEndTime || 0, audioMeta.audioEndTime);
    }
    return turn;
  }

  function finalizeTurn(turn) {
    const tNow = now();
    turn.status = 'completed';
    turn.completedAtMs = tNow;
    turn.sawTurnCompleteInProgress = false;
    removeFromQueue(turn.id);
    if (activeOutputTurnId === turn.id) {
      activeOutputTurnId = null;
    }
    if (activeInputTurnId === turn.id && (turn.enText || turn.hasAudio)) {
      activeInputTurnId = null;
    }

    const silent =
      !turn.enText.trim() && !turn.hasAudio && !turn.vnText.trim();
    const startBase = turn.inputEndedAtMs ?? turn.createdAtMs ?? tNow;
    const ttfaMs = Math.max(1, (turn.firstByteAtMs ?? tNow) - startBase);
    const totalMs = Math.max(ttfaMs, tNow - startBase);

    if (!silent && !turn.recordedHistory && turn.vnText.trim() && turn.enText.trim()) {
      turn.recordedHistory = true;
      pushHistory(turn.vnText, turn.enText);
    }
    callbacks.onTurnCompleted?.(turn, { silent, ttfaMs, totalMs });
    return { completed: true, thinking: false, turn, silent, ttfaMs, totalMs };
  }

  function handleServerTurnStatus({
    turnComplete = false,
    interactionStatus = null,
    interrupted = false,
  } = {}) {
    if (interrupted) {
      const turn =
        activeOutputTurnId !== null ? turnsById.get(activeOutputTurnId) : null;
      if (turn) {
        turn.status = 'interrupted';
        turn.completedAtMs = now();
        turn.sawTurnCompleteInProgress = false;
        removeFromQueue(turn.id);
        activeOutputTurnId = null;
        if (activeInputTurnId === turn.id) {
          activeInputTurnId = null;
        }
        callbacks.onTurnInterrupted?.(turn);
      }
      return { completed: false, thinking: false, interrupted: true, turn };
    }

    let turn =
      activeOutputTurnId !== null ? turnsById.get(activeOutputTurnId) : null;
    if (!turn && awaitingOutputQueue.length > 0) {
      while (awaitingOutputQueue.length > 0) {
        const candidate = turnsById.get(awaitingOutputQueue[0]);
        if (
          candidate &&
          candidate.status !== 'completed' &&
          candidate.status !== 'interrupted'
        ) {
          turn = candidate;
          activeOutputTurnId = candidate.id;
          break;
        }
        awaitingOutputQueue.shift();
      }
    }

    const normStatus = String(interactionStatus || '').toUpperCase();

    if (normStatus === 'IN_PROGRESS') {
      if (!turn) {
        turn = resolveOutputTurn(null);
      }
      if (turnComplete) {
        turn.sawTurnCompleteInProgress = true;
      }
      turn.status = 'thinking';
      activeOutputTurnId = turn.id;
      callbacks.onTurnThinking?.(turn);
      return { completed: false, thinking: true, turn };
    }

    const shouldFinalize =
      (turnComplete && normStatus !== 'IN_PROGRESS') ||
      (Boolean(turn?.sawTurnCompleteInProgress) && normStatus === 'IDLE');

    if (shouldFinalize) {
      if (!turn) {
        return { completed: true, thinking: false, turn: null, silent: true };
      }
      return finalizeTurn(turn);
    }

    return { completed: false, thinking: false, turn };
  }

  function markTurnComplete(interactionStatus = null) {
    return handleServerTurnStatus({ turnComplete: true, interactionStatus });
  }

  function recordExternalTurn({ vnText, enText, source = 'text' } = {}) {
    const turn = createTurnRecord(source);
    const tNow = now();
    turn.vnRawText = typeof vnText === 'string' ? vnText.trim() : '';
    turn.vnText = turn.vnRawText;
    turn.enText = typeof enText === 'string' ? enText.trim() : '';
    turn.inputEndedAtMs = tNow;
    turn.firstByteAtMs = tNow;
    turn.completedAtMs = tNow;
    turn.status = 'completed';
    if (turn.vnText && turn.enText) {
      turn.recordedHistory = true;
      pushHistory(turn.vnText, turn.enText);
    }
    return turn;
  }

  function setTurnAudioWindow(turnId, { audioStartTime, audioEndTime } = {}) {
    const turn = turnsById.get(turnId);
    if (!turn) return null;
    if (typeof audioStartTime === 'number') {
      turn.audioStartTime =
        turn.audioStartTime === null
          ? audioStartTime
          : Math.min(turn.audioStartTime, audioStartTime);
    }
    if (typeof audioEndTime === 'number') {
      turn.audioEndTime = Math.max(turn.audioEndTime || 0, audioEndTime);
    }
    return turn;
  }

  function getTurn(turnId) {
    return turnsById.get(turnId) || null;
  }

  function getTurns() {
    return turnOrder.map((id) => turnsById.get(id)).filter(Boolean);
  }

  function getActiveInputTurn() {
    return activeInputTurnId !== null
      ? turnsById.get(activeInputTurnId) || null
      : null;
  }

  function getActiveOutputTurn() {
    return activeOutputTurnId !== null
      ? turnsById.get(activeOutputTurnId) || null
      : null;
  }

  function isModelGenerating() {
    if (activeOutputTurnId === null) return false;
    const turn = turnsById.get(activeOutputTurnId);
    return Boolean(
      turn &&
        (turn.status === 'generating' ||
          turn.status === 'thinking' ||
          turn.sawTurnCompleteInProgress)
    );
  }

  function getRecentHistory(limit = 8) {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    return history.slice(-Math.floor(limit));
  }

  function resetActiveTurns() {
    activeInputTurnId = null;
    activeOutputTurnId = null;
    awaitingOutputQueue.length = 0;
    const tNow = now();
    for (const turn of turnsById.values()) {
      if (turn.status !== 'completed' && turn.status !== 'interrupted') {
        turn.status = 'completed';
        turn.completedAtMs = tNow;
        turn.sawTurnCompleteInProgress = false;
      }
    }
  }

  function clear({ keepHistory = false } = {}) {
    turnsById.clear();
    turnOrder.length = 0;
    awaitingOutputQueue.length = 0;
    activeInputTurnId = null;
    activeOutputTurnId = null;
    nextTurnId = 1;
    if (!keepHistory) {
      history.length = 0;
    }
  }

  return {
    startInputTurn,
    cancelInputTurn,
    endInputTurn,
    appendVnDelta,
    appendEnDelta,
    onAudioChunk,
    handleServerTurnStatus,
    markTurnComplete,
    recordExternalTurn,
    setTurnAudioWindow,
    getTurn,
    getTurns,
    getActiveInputTurn,
    getActiveOutputTurn,
    isModelGenerating,
    getRecentHistory,
    resetActiveTurns,
    clear,
  };
}

export async function acquireMediaWithTimeout({
  getUserMedia,
  constraints,
  timeoutMs = 8000,
  isCancelled = () => false,
  setTimer = globalThis.setTimeout.bind(globalThis),
  clearTimer = globalThis.clearTimeout.bind(globalThis),
} = {}) {
  if (typeof getUserMedia !== 'function') {
    const err = new Error(
      'Trình duyệt không hỗ trợ hoặc đã chặn quyền truy cập micro (cần HTTPS).'
    );
    err.code = 'MIC_UNSUPPORTED';
    throw err;
  }

  let settled = false;
  let timedOut = false;
  let timeoutId = null;

  const stopStreamTracks = (stream) => {
    try {
      const tracks = stream?.getTracks?.();
      if (Array.isArray(tracks)) {
        for (const t of tracks) {
          try {
            t.stop?.();
          } catch {}
        }
      }
    } catch {}
  };

  return new Promise((resolve, reject) => {
    timeoutId = setTimer(() => {
      if (settled) return;
      settled = true;
      timedOut = true;
      const err = new Error(
        `Không nhận được phản hồi quyền micro sau ${Math.round(timeoutMs / 1000)} giây. Vui lòng kiểm tra quyền micro và thử lại.`
      );
      err.code = 'MIC_TIMEOUT';
      reject(err);
    }, timeoutMs);

    Promise.resolve()
      .then(() => getUserMedia(constraints))
      .then(
        (stream) => {
          if (timeoutId !== null) {
            clearTimer(timeoutId);
            timeoutId = null;
          }
          if (settled || timedOut || isCancelled()) {
            stopStreamTracks(stream);
            if (!settled) {
              settled = true;
              const cancelErr = new Error('Đã hủy bật micro.');
              cancelErr.code = 'MIC_CANCELLED';
              cancelErr.silentCancel = true;
              reject(cancelErr);
            }
            return;
          }
          settled = true;
          resolve(stream);
        },
        (err) => {
          if (timeoutId !== null) {
            clearTimer(timeoutId);
            timeoutId = null;
          }
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      );
  });
}

export function createTokenPrefetcher({
  fetchToken,
  nowMs = () => Date.now(),
  ttlMs = 25 * 60 * 1000,
  maxUses = 45,
} = {}) {
  let cached = null;
  let inflight = null;
  let generation = 0;
  let requestSeq = 0;
  let activeConsumeCount = 0;

  function normalizeCacheKey(key) {
    if (typeof key === 'string' && key.trim()) {
      return key.trim();
    }
    return 'default';
  }

  function isEntryUsable(entry, profileId, cacheKey) {
    if (!entry || !entry.token) return false;
    if (entry.profileId !== profileId) return false;
    if (entry.key !== cacheKey) return false;
    if (nowMs() - entry.fetchedAtMs >= ttlMs) return false;
    if (entry.usesRemaining <= 0) return false;
    return true;
  }

  function invalidate() {
    generation += 1;
    requestSeq += 1;
    cached = null;
    inflight = null;
  }

  function peek({ profileId = 'default', key } = {}) {
    const cacheKey = normalizeCacheKey(key);
    if (!isEntryUsable(cached, profileId, cacheKey)) {
      return null;
    }
    return { ...cached };
  }

  async function prefetch({
    profileId = 'default',
    model = 'gemini-3.8-live',
    salesContext = null,
    contextSig = '',
    key,
  } = {}) {
    if (typeof fetchToken !== 'function') return null;
    if (activeConsumeCount > 0) return null;
    const cacheKey = normalizeCacheKey(key);
    if (isEntryUsable(cached, profileId, cacheKey)) {
      return cached;
    }
    if (cached && (cached.profileId !== profileId || cached.key !== cacheKey)) {
      cached = null;
    }
    if (
      inflight &&
      inflight.generation === generation &&
      inflight.profileId === profileId &&
      inflight.key === cacheKey
    ) {
      return inflight.promise;
    }

    const myGen = generation;
    const mySeq = ++requestSeq;
    const promise = Promise.resolve()
      .then(() =>
        fetchToken({
          profileId,
          model,
          salesContext,
          contextSig,
          key: cacheKey,
          isPrefetch: true,
        })
      )
      .then((data) => {
        if (myGen !== generation || mySeq !== requestSeq || !data?.token) {
          return null;
        }
        cached = {
          profileId: data.profileId || profileId,
          key: cacheKey,
          token: data.token,
          voiceGender: data.voiceGender || 'male',
          voiceName: data.voiceName || 'Puck',
          systemInstruction: data.systemInstruction || '',
          customVocabulary: Array.isArray(data.customVocabulary)
            ? data.customVocabulary
            : [],
          model,
          contextSig,
          fetchedAtMs: nowMs(),
          usesRemaining: maxUses,
        };
        return cached;
      })
      .catch(() => null)
      .finally(() => {
        if (inflight && inflight.promise === promise) {
          inflight = null;
        }
      });

    inflight = { generation: myGen, seq: mySeq, profileId, key: cacheKey, promise };
    return promise;
  }

  async function consume({
    profileId = 'default',
    model = 'gemini-3.8-live',
    salesContext = null,
    contextSig = '',
    key,
  } = {}) {
    if (typeof fetchToken !== 'function') {
      throw new Error('fetchToken callback is required');
    }

    const cacheKey = normalizeCacheKey(key);
    if (
      inflight &&
      inflight.generation === generation &&
      inflight.profileId === profileId &&
      inflight.key === cacheKey
    ) {
      await inflight.promise;
    }

    if (isEntryUsable(cached, profileId, cacheKey)) {
      cached.usesRemaining -= 1;
      const hit = { ...cached, fromCache: true };
      if (cached.usesRemaining <= 0) {
        cached = null;
      }
      return hit;
    }

    if (cached && (cached.profileId !== profileId || cached.key !== cacheKey)) {
      cached = null;
    }

    const myGen = generation;
    const mySeq = ++requestSeq;
    activeConsumeCount += 1;
    let data;
    try {
      data = await fetchToken({
        profileId,
        model,
        salesContext,
        contextSig,
        key: cacheKey,
        isPrefetch: false,
      });
    } finally {
      activeConsumeCount -= 1;
    }
    if (!data?.token) {
      throw new Error('Không nhận được Ephemeral Token từ Server');
    }

    const entry = {
      profileId: data.profileId || profileId,
      key: cacheKey,
      token: data.token,
      voiceGender: data.voiceGender || 'male',
      voiceName: data.voiceName || 'Puck',
      systemInstruction: data.systemInstruction || '',
      customVocabulary: Array.isArray(data.customVocabulary)
        ? data.customVocabulary
        : [],
      model,
      contextSig,
      fetchedAtMs: nowMs(),
      usesRemaining: Math.max(0, maxUses - 1),
    };

    if (myGen === generation && mySeq === requestSeq && entry.usesRemaining > 0) {
      cached = entry;
    }

    return { ...entry, fromCache: false };
  }

  function getState() {
    return {
      generation,
      hasCached: Boolean(cached),
      cachedProfileId: cached?.profileId || null,
      cachedKey: cached?.key || null,
      usesRemaining: cached?.usesRemaining ?? 0,
      hasInflight: Boolean(inflight),
      inflightKey: inflight?.key || null,
    };
  }

  return {
    prefetch,
    consume,
    peek,
    invalidate,
    getState,
  };
}
