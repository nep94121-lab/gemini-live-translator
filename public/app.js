import { GoogleGenAI, Modality } from 'https://esm.sh/@google/genai';
import {
  DEFAULT_SALES_CONTEXT,
  SALES_CONTEXT_STORAGE_KEY,
  buildLiveConnectConfig,
  buildSalesSystemInstruction,
  cleanVietnameseFillers,
  extractCustomVocabulary,
  formatHistoryForClientContent,
  getSalesContextSummaryBadge,
  normalizeSalesContext,
  stripLiveControlTokens,
} from './sales-context.js';
import {
  createAudioPlayer,
  syncWordHighlightElement,
} from './audio-player.js';
import {
  acquireMediaWithTimeout,
  createTokenPrefetcher,
  createTurnManager,
} from './turn-manager.js';

const btnToggleMic = document.getElementById('btnToggleMic');
const micBtnLabel = document.getElementById('micBtnLabel');
const connectionBadge = document.getElementById('connectionBadge');
const connectionText = document.getElementById('connectionText');
const vnTranscriptBox = document.getElementById('vnTranscriptBox');
const enTranscriptBox = document.getElementById('enTranscriptBox');
const vnStatusTag = document.getElementById('vnStatusTag');
const enStatusTag = document.getElementById('enStatusTag');
const vnPendingBox = document.getElementById('vnPendingBox');
const vnLiveBufferBox = document.getElementById('vnLiveBufferBox');
const vnLiveBufferText = document.getElementById('vnLiveBufferText');
const enPlaybackBanner = document.getElementById('enPlaybackBanner');
const enPlaybackBannerText = document.getElementById('enPlaybackBannerText');
const rollingStatus = document.getElementById('rollingStatus');
const rollingListenText = document.getElementById('rollingListenText');
const rollingPlayText = document.getElementById('rollingPlayText');

const speedSlider = document.getElementById('speedSlider');
const speedValueLabel = document.getElementById('speedValueLabel');
const noiseGateSlider = document.getElementById('noiseGateSlider');
const noiseGateValueLabel = document.getElementById('noiseGateValueLabel');
const latencyList = document.getElementById('latencyList');
const avgLatencyLabel = document.getElementById('avgLatencyLabel');
const btnClearHistory = document.getElementById('btnClearHistory');
const chkBackgroundMode = document.getElementById('chkBackgroundMode');
const chkFilterFillers = document.getElementById('chkFilterFillers');
const modelSelect = document.getElementById('modelSelect');
const quickTextForm = document.getElementById('quickTextForm');
const quickTextInput = document.getElementById('quickTextInput');
const quickTextSubmitBtn = quickTextForm?.querySelector('button[type="submit"]');
const bgKeepAliveAudio = document.getElementById('bgKeepAliveAudio');

const languageHeading = document.getElementById('languageHeading');
const languageFromLabel = languageHeading?.querySelector('.language-from');
const languageToLabel = languageHeading?.querySelector('.language-to');
const salesContextDetails = document.getElementById('salesContextDetails');
const salesContextSummaryTag = document.getElementById('salesContextSummaryTag');
const btnDirViToEn = document.getElementById('btnDirViToEn');
const btnDirTwoWay = document.getElementById('btnDirTwoWay');
const salesDirectionHint = document.getElementById('salesDirectionHint');
const salesRegisterSelect = document.getElementById('salesRegisterSelect');
const salesCompanyInput = document.getElementById('salesCompanyInput');
const salesProductInput = document.getElementById('salesProductInput');
const salesCustomerNoteInput = document.getElementById('salesCustomerNoteInput');
const salesGlossaryInput = document.getElementById('salesGlossaryInput');
const btnApplySalesContext = document.getElementById('btnApplySalesContext');
const btnResetSalesContext = document.getElementById('btnResetSalesContext');

const profileBar = document.getElementById('profileBar');
const profileCountBadge = document.getElementById('profileCountBadge');
const profileSearchInput = document.getElementById('profileSearchInput');
const profileSortSelect = document.getElementById('profileSortSelect');
const profileNoResults = document.getElementById('profileNoResults');
const btnAddProfile = document.getElementById('btnAddProfile');
const profileFormDrawer = document.getElementById('profileFormDrawer');
const profileNameInput = document.getElementById('profileNameInput');
const voiceGenderMaleBtn = document.getElementById('voiceGenderMaleBtn');
const voiceGenderFemaleBtn = document.getElementById('voiceGenderFemaleBtn');
const profileVoiceGenderInput = document.getElementById('profileVoiceGenderInput');
const profileApiKeyInput = document.getElementById('profileApiKeyInput');
const profilePinInput = document.getElementById('profilePinInput');
const profileFormError = document.getElementById('profileFormError');
const btnSaveProfile = document.getElementById('btnSaveProfile');
const btnCancelProfile = document.getElementById('btnCancelProfile');
const profileDeleteConfirm = document.getElementById('profileDeleteConfirm');
const profileDeleteTargetName = document.getElementById('profileDeleteTargetName');
const profileDeleteName = document.getElementById('profileDeleteName');
const profileDeletePinGroup = document.getElementById('profileDeletePinGroup');
const profileDeletePinInput = document.getElementById('profileDeletePinInput');
const profileDeleteError = document.getElementById('profileDeleteError');
const btnConfirmDeleteProfile = document.getElementById('btnConfirmDeleteProfile');
const btnCancelDeleteProfile = document.getElementById('btnCancelDeleteProfile');
const profileUnlockConfirm = document.getElementById('profileUnlockConfirm');
const profileUnlockName = document.getElementById('profileUnlockName');
const profileUnlockPinInput = document.getElementById('profileUnlockPinInput');
const profileUnlockError = document.getElementById('profileUnlockError');
const btnConfirmUnlockProfile = document.getElementById('btnConfirmUnlockProfile');
const btnCancelUnlockProfile = document.getElementById('btnCancelUnlockProfile');

const SELECTED_PROFILE_STORAGE_KEY = 'glt_selected_profile_id';
const UNLOCKED_PROFILES_STORAGE_KEY = 'glt_unlocked_profile_ids';
const PIN_VALIDATION_REGEX = /^[0-9]{4,8}$/;
const RESERVED_DEFAULT_NAMES = new Set(['tôi', 'tuấn anh', 'tuan anh']);
const DEFAULT_PROFILE_ENTRY = {
  id: 'default',
  name: 'Tuấn Anh',
  locked: true,
  isOwner: true,
  selectable: true,
  ownerNote: null,
  hasPin: true,
  requiresPin: true,
  isUnlocked: false,
  voiceGender: 'male',
  voiceName: 'Puck',
  voiceLabel: 'Nam',
  createdAt: 0,
};

let profilesList = [{ ...DEFAULT_PROFILE_ENTRY }];
let activeProfileId = 'default';
let pendingDeleteProfileId = null;
let pendingUnlockProfileId = null;
let pendingUnlockCallback = null;
let isSavingProfile = false;
let isDeletingProfile = false;
let isUnlockingProfile = false;
let selectedFormVoiceGender = 'male';

let liveClientSession = null;
let isRecording = false;
let isStarting = false;
let isReconnecting = false;
let micContext = null;
let micStream = null;
let workletNode = null;
let wakeLockSentinel = null;
let webLockRelease = null;
let watchdogInterval = null;
let playbackSpeed = parseFloat(speedSlider.value) || 1.2;

let turnCounter = 0;
let quickTextDisplaySeq = 0;
export const enTurns = [];
export const conversationHistory = [];
let playbackSyncTimer = null;

let sessionResumptionHandle = null;
let sessionResumptionModel = null;
let sessionResumptionContextSig = '';
let appliedLiveModel = '';
let appliedLiveContextSig = '';
let liveConnectAttemptSeq = 0;
let activeLiveAttemptId = 0;
const sessionAttemptIds = new WeakMap();
let lastConnectFailureFatal = false;
let pendingModelSwitchReconnect = false;
let pendingContextReconnect = false;
let pendingGoAwayReconnect = false;
let goAwayReconnectTimer = null;
const quickTextQueue = [];
let isDrainingQuickTextQueue = false;
let activeQuickTextVnItem = null;
let activeQuickTextAbortController = null;
let quickTextGeneration = 0;
const MAX_PRE_OPEN_AUDIO_FRAMES = 120;
let preOpenAudioQueue = [];
let suppressClearedTurnOutput = false;
let suppressClearedTurnSawInProgress = false;
let suppressClearedTurnTimer = null;

function resetClearedTurnSuppression() {
  suppressClearedTurnOutput = false;
  suppressClearedTurnSawInProgress = false;
  if (suppressClearedTurnTimer) {
    clearTimeout(suppressClearedTurnTimer);
    suppressClearedTurnTimer = null;
  }
}

function clearPreOpenAudioQueue() {
  preOpenAudioQueue.length = 0;
}

function flushPreOpenAudioQueue(session) {
  if (!session || preOpenAudioQueue.length === 0) {
    preOpenAudioQueue.length = 0;
    return;
  }
  const queued = preOpenAudioQueue.splice(0, preOpenAudioQueue.length);
  for (const item of queued) {
    try {
      if (item.kind === 'audio') {
        session.sendRealtimeInput({
          audio: {
            data: item.data,
            mimeType: 'audio/pcm;rate=16000',
          },
        });
      } else if (item.kind === 'audioStreamEnd') {
        session.sendRealtimeInput({
          audioStreamEnd: true,
        });
      }
    } catch {}
  }
}

let activeSalesContext = loadSalesContextFromStorage();

function getSalesContextSignature(ctx = activeSalesContext) {
  return JSON.stringify(normalizeSalesContext(ctx));
}

function loadSalesContextFromStorage() {
  try {
    const raw = localStorage.getItem(SALES_CONTEXT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SALES_CONTEXT };
    return normalizeSalesContext(raw);
  } catch {
    return { ...DEFAULT_SALES_CONTEXT };
  }
}

function saveSalesContextToStorage(ctx) {
  try {
    localStorage.setItem(
      SALES_CONTEXT_STORAGE_KEY,
      JSON.stringify(normalizeSalesContext(ctx))
    );
  } catch {}
}

function invalidateSessionResumption() {
  sessionResumptionHandle = null;
  sessionResumptionModel = null;
  sessionResumptionContextSig = '';
  pendingGoAwayReconnect = false;
  if (goAwayReconnectTimer) {
    clearTimeout(goAwayReconnectTimer);
    goAwayReconnectTimer = null;
  }
}

export function recordConversationTurn(vnText, enText) {
  const vn = typeof vnText === 'string' ? vnText.trim() : '';
  const en = typeof enText === 'string' ? enText.trim() : '';
  if (!vn || !en) return;
  const last = conversationHistory[conversationHistory.length - 1];
  if (last && last.vn === vn && last.en === en) return;
  conversationHistory.push({ vn, en, ts: Date.now() });
  if (conversationHistory.length > 20) {
    conversationHistory.splice(0, conversationHistory.length - 20);
  }
}

let activePrefetchAbortController = null;
let activeConsumeAbortController = null;

function abortActivePrefetchFetch() {
  const controller = activePrefetchAbortController;
  activePrefetchAbortController = null;
  if (controller) {
    try {
      controller.abort();
    } catch {}
  }
}

function abortAllTokenFetches() {
  abortActivePrefetchFetch();
  const controller = activeConsumeAbortController;
  activeConsumeAbortController = null;
  if (controller) {
    try {
      controller.abort();
    } catch {}
  }
}

async function fetchEphemeralTokenFromServer({
  profileId = 'default',
  model = modelSelect?.value || 'gemini-3.8-live',
  salesContext = activeSalesContext,
  isPrefetch = false,
} = {}) {
  if (isPrefetch && activeConsumeAbortController) {
    return null;
  }
  const normalizedContext = normalizeSalesContext(salesContext);
  abortActivePrefetchFetch();
  if (!isPrefetch) {
    const prevConsume = activeConsumeAbortController;
    activeConsumeAbortController = null;
    if (prevConsume) {
      try {
        prevConsume.abort();
      } catch {}
    }
  }
  const controller =
    typeof AbortController === 'function' ? new AbortController() : null;
  if (isPrefetch) {
    activePrefetchAbortController = controller;
  } else {
    activeConsumeAbortController = controller;
  }
  try {
    const res = await fetch('/api/ephemeral-token', {
      method: 'POST',
      credentials: 'same-origin',
      signal: controller?.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-GLT-Client': 'web',
      },
      body: JSON.stringify({
        model,
        profileId,
        requireUnlock: true,
        salesContext: normalizedContext,
      }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      if (errData.requiresUnlock) {
        const target = profilesList.find((p) => p.id === profileId);
        if (target) target.isUnlocked = false;
        tokenPrefetcher.invalidate();
      }
      const errMsg = errData.error || `HTTP ${res.status}`;
      const isNonTransientStatus =
        res.status === 400 ||
        res.status === 401 ||
        res.status === 403 ||
        res.status === 404;
      const isConfigOrKeyFailure =
        Boolean(errData.requiresUnlock) ||
        Boolean(errData.profileError) ||
        /api\s*key|chưa cấu hình|không hợp lệ|permission|unauthorized|forbidden/i.test(
          errMsg
        );
      const tokenErr = new Error(errMsg);
      tokenErr.status = res.status;
      tokenErr.profileId = profileId;
      tokenErr.requiresUnlock = Boolean(errData.requiresUnlock);
      if (isNonTransientStatus || isConfigOrKeyFailure) {
        tokenErr.fatal = true;
      }
      throw tokenErr;
    }

    return res.json();
  } finally {
    if (isPrefetch) {
      if (activePrefetchAbortController === controller) {
        activePrefetchAbortController = null;
      }
    } else if (activeConsumeAbortController === controller) {
      activeConsumeAbortController = null;
    }
  }
}

const rawTokenPrefetcher = createTokenPrefetcher({
  fetchToken: fetchEphemeralTokenFromServer,
});
const tokenPrefetcher = {
  ...rawTokenPrefetcher,
  invalidate() {
    abortAllTokenFetches();
    return rawTokenPrefetcher.invalidate();
  },
};

function getPrefetchTokenCacheKey() {
  const profileId = activeProfileId || 'default';
  const model = modelSelect?.value || 'gemini-3.8-live';
  const contextSig = getSalesContextSignature(
    normalizeSalesContext(activeSalesContext)
  );
  return `${profileId}|${model}|${contextSig}`;
}

function maybePrefetchEphemeralToken() {
  if (isStarting || isRecording || isReconnecting || liveClientSession) {
    return null;
  }
  const activeProfile = getActiveProfile();
  if (!activeProfile || doesProfileNeedPinUnlock(activeProfile)) {
    return null;
  }
  const model = modelSelect?.value || 'gemini-3.8-live';
  const normalizedContext = normalizeSalesContext(activeSalesContext);
  const contextSig = getSalesContextSignature(normalizedContext);
  const key = getPrefetchTokenCacheKey();
  return tokenPrefetcher.prefetch({
    profileId: activeProfile.id,
    model,
    salesContext: normalizedContext,
    contextSig,
    key,
  });
}

window.addEventListener('storage', (e) => {
  if (
    e.key === UNLOCKED_PROFILES_STORAGE_KEY ||
    e.key === SELECTED_PROFILE_STORAGE_KEY
  ) {
    tokenPrefetcher.invalidate();
  }
});

window.addEventListener('pagehide', () => {
  quickTextGeneration += 1;
  quickTextQueue.length = 0;
  activeQuickTextVnItem = null;
  const inFlightController = activeQuickTextAbortController;
  activeQuickTextAbortController = null;
  try {
    inFlightController?.abort();
  } catch {}
  tokenPrefetcher.invalidate();
  closeActiveLiveClientSession();
});

const audioPlayer = createAudioPlayer({
  getSpeed: () => playbackSpeed,
  onTurnAudioStart: ({ turnId, audioStartTime, audioEndTime }) => {
    turnManager.setTurnAudioWindow(turnId, { audioStartTime, audioEndTime });
    const enTurnObj = enTurns.find((t) => t.id === turnId);
    if (enTurnObj) {
      if (typeof audioStartTime === 'number') {
        enTurnObj.audioStartTime = audioStartTime;
      }
      if (typeof audioEndTime === 'number') {
        enTurnObj.audioEndTime = audioEndTime;
      }
    }
    syncRollingIndicators();
    ensurePlaybackSyncLoop();
  },
  onTurnTimingUpdated: ({ turnId, audioStartTime, audioEndTime }) => {
    turnManager.setTurnAudioWindow(turnId, { audioStartTime, audioEndTime });
    const enTurnObj = enTurns.find((t) => t.id === turnId);
    if (enTurnObj) {
      if (typeof audioStartTime === 'number') {
        enTurnObj.audioStartTime = audioStartTime;
      }
      if (typeof audioEndTime === 'number') {
        enTurnObj.audioEndTime = audioEndTime;
      }
    }
    syncRollingIndicators();
  },
  onTurnAudioEnd: ({ turnId, audioEndTime }) => {
    const enTurnObj = enTurns.find((t) => t.id === turnId);
    if (enTurnObj) {
      enTurnObj.audioCompleted = true;
      if (typeof audioEndTime === 'number' && audioEndTime > 0) {
        enTurnObj.audioEndTime = audioEndTime;
      }
    }
    syncRollingIndicators();
  },
  onPlaybackTick: () => {
    syncRollingIndicators();
  },
  onSpeakerStateChange: (playing) => {
    if (workletNode) {
      try {
        workletNode.port.postMessage({
          type: 'setSpeakerPlaying',
          playing: Boolean(playing && audioPlayer.isAudioOutputActive()),
        });
      } catch {}
    }
  },
});

function ensureEnTurnForTurn(turn, initialText = '') {
  if (!turn) return null;
  if (!turn.meta.enTurn) {
    const anotherSpeaking = enTurns.some((t) => t.state === 'speaking');
    const initialState = anotherSpeaking ? 'queued' : 'speaking';
    const element = appendOrUpdateUtterance(
      enTranscriptBox,
      null,
      initialText,
      `${playbackSpeed.toFixed(2)}x`,
      true,
      initialState
    );
    element.dataset.turnId = String(turn.id);
    const enTurnObj = {
      id: turn.id,
      element,
      rawText: initialText,
      audioStartTime: turn.audioStartTime,
      audioEndTime: turn.audioEndTime || 0,
      turnCompleted: turn.status === 'completed' || turn.status === 'interrupted',
      completedAtMs: turn.completedAtMs || 0,
      audioCompleted: false,
      lastAudioAtMs: 0,
      state: initialState,
      vnItem: turn.meta.vnItem || null,
      _lastAppliedState: initialState,
      _lastAppliedText: initialText.replace(/\s{2,}/g, ' ').trim(),
    };
    turn.meta.enTurn = enTurnObj;
    enTurns.push(enTurnObj);
    syncRollingIndicators();
    ensurePlaybackSyncLoop();
  } else if (initialText) {
    const enTurnObj = turn.meta.enTurn;
    enTurnObj.rawText = initialText;
    enTurnObj.element.dataset.rawText = initialText;
    if (enTurnObj.state !== 'speaking') {
      const contentSpan = enTurnObj.element.querySelector('.utterance-text');
      if (contentSpan) {
        const clean = initialText.replace(/\s{2,}/g, ' ').trim();
        contentSpan.textContent = clean;
        enTurnObj._lastAppliedText = clean;
      }
    }
    enTranscriptBox.scrollTop = enTranscriptBox.scrollHeight;
    syncRollingIndicators();
  }
  return turn.meta.enTurn;
}

const turnManager = createTurnManager(
  {
    onFillerFiltered: (_turn, rawText) => {
      vnStatusTag.textContent = `Đã lọc từ đệm: "${rawText.trim()}"`;
    },
    onTurnVnUpdated: (turn) => {
      showPendingVnBuffer('');
      vnStatusTag.textContent = isSpeakerPlaying()
        ? 'Đang nghe câu tiếp'
        : 'Đang nhận tiếng Việt';
      if (!turn.meta.vnItem) {
        const vnItem = appendOrUpdateUtterance(
          vnTranscriptBox,
          null,
          turn.vnText,
          `#${turn.id}`,
          true,
          'translating'
        );
        vnItem.dataset.turnId = String(turn.id);
        turn.meta.vnItem = vnItem;
        if (turn.meta.enTurn && !turn.meta.enTurn.vnItem) {
          turn.meta.enTurn.vnItem = vnItem;
        }
      } else {
        appendOrUpdateUtterance(
          vnTranscriptBox,
          turn.meta.vnItem,
          turn.vnText,
          `#${turn.id}`,
          true,
          'translating'
        );
      }
      syncRollingIndicators();
    },
    onFirstOutputByte: (_turn, ttfaMs) => {
      enStatusTag.textContent = `Phản hồi: ${Math.round(ttfaMs)} ms`;
    },
    onTurnEnUpdated: (turn) => {
      ensureEnTurnForTurn(turn, turn.enText);
    },
    onTurnThinking: () => {
      enStatusTag.textContent = 'Đang suy luận sâu...';
      syncRollingIndicators();
    },
    onTurnInterrupted: (turn) => {
      if (!isRecording) {
        audioPlayer.clear();
      }
      if (turn?.meta?.enTurn) {
        turn.meta.enTurn.turnCompleted = true;
        turn.meta.enTurn.completedAtMs = performance.now();
      }
      syncRollingIndicators();
    },
    onTurnCompleted: (turn, { silent, ttfaMs, totalMs }) => {
      if (turn.meta.vnItem) {
        setVnUtteranceState(turn.meta.vnItem, 'translated');
      }
      if (turn.meta.enTurn) {
        turn.meta.enTurn.turnCompleted = true;
        turn.meta.enTurn.completedAtMs = performance.now();
      }
      if (!silent) {
        const preview = turn.enText?.trim() || turn.vnText?.trim() || '';
        recordTurnLatency(ttfaMs, totalMs, preview);
      }
      if (turn.vnText?.trim() && turn.enText?.trim()) {
        recordConversationTurn(turn.vnText, turn.enText);
      }
      syncRollingIndicators();
      ensurePlaybackSyncLoop();
    },
  },
  {
    cleanVnFn: cleanClientFillers,
  }
);

function syncSalesContextUi(ctx = activeSalesContext) {
  const normalized = normalizeSalesContext(ctx);
  if (salesContextSummaryTag) {
    salesContextSummaryTag.textContent = getSalesContextSummaryBadge(normalized);
  }
  const isTwoWay = normalized.direction === 'two-way';
  if (btnDirViToEn) {
    btnDirViToEn.setAttribute('aria-pressed', String(!isTwoWay));
  }
  if (btnDirTwoWay) {
    btnDirTwoWay.setAttribute('aria-pressed', String(isTwoWay));
  }
  if (salesDirectionHint) {
    salesDirectionHint.hidden = !isTwoWay;
  }
  if (salesRegisterSelect && salesRegisterSelect.value !== normalized.register) {
    salesRegisterSelect.value = normalized.register;
  }
  if (salesCompanyInput && salesCompanyInput.value !== normalized.companyName) {
    salesCompanyInput.value = normalized.companyName;
  }
  if (salesProductInput && salesProductInput.value !== normalized.productSummary) {
    salesProductInput.value = normalized.productSummary;
  }
  if (
    salesCustomerNoteInput &&
    salesCustomerNoteInput.value !== normalized.customerNote
  ) {
    salesCustomerNoteInput.value = normalized.customerNote;
  }
  if (
    salesGlossaryInput &&
    salesGlossaryInput.value !== normalized.glossaryTerms
  ) {
    salesGlossaryInput.value = normalized.glossaryTerms;
  }
  if (languageHeading && languageFromLabel && languageToLabel) {
    if (isTwoWay) {
      languageFromLabel.textContent = 'Việt';
      languageToLabel.textContent = 'Anh ↔';
      languageHeading.setAttribute(
        'aria-label',
        'Phiên dịch hai chiều Việt và Anh'
      );
    } else {
      languageFromLabel.textContent = 'Việt';
      languageToLabel.textContent = 'Anh';
      languageHeading.setAttribute(
        'aria-label',
        'Phiên dịch tiếng Việt sang tiếng Anh'
      );
    }
  }
}

function readSalesContextFromInputs() {
  const twoWayActive =
    btnDirTwoWay?.getAttribute('aria-pressed') === 'true';
  return normalizeSalesContext({
    companyName: salesCompanyInput?.value ?? activeSalesContext.companyName,
    productSummary:
      salesProductInput?.value ?? activeSalesContext.productSummary,
    customerNote:
      salesCustomerNoteInput?.value ?? activeSalesContext.customerNote,
    register: salesRegisterSelect?.value ?? activeSalesContext.register,
    direction: twoWayActive ? 'two-way' : 'vi-to-en',
    glossaryTerms: salesGlossaryInput?.value ?? activeSalesContext.glossaryTerms,
  });
}

function adoptOrCloseLiveSession(
  session,
  attemptId = session ? sessionAttemptIds.get(session) || 0 : 0
) {
  if (!session) return null;
  if (
    (!isRecording && !isStarting) ||
    (attemptId && activeLiveAttemptId !== attemptId)
  ) {
    try {
      session.close();
    } catch {}
    if (liveClientSession === session) {
      liveClientSession = null;
      appliedLiveModel = '';
      appliedLiveContextSig = '';
    }
    if (!isRecording && !isStarting) {
      appliedLiveModel = '';
      appliedLiveContextSig = '';
      setStatus('idle', 'Đã dừng');
    }
    return null;
  }
  if (liveClientSession && liveClientSession !== session) {
    try {
      liveClientSession.close();
    } catch {}
  }
  liveClientSession = session;
  return session;
}

function hasPendingContextMismatch() {
  return Boolean(
    liveClientSession &&
      getSalesContextSignature(activeSalesContext) !== appliedLiveContextSig
  );
}

function drainPendingReconnects() {
  if (
    isReconnecting ||
    isStarting ||
    !isRecording ||
    lastConnectFailureFatal
  ) {
    return;
  }
  if (pendingModelSwitchReconnect) {
    pendingModelSwitchReconnect = false;
    pendingContextReconnect = false;
    void reconnectForModelChange();
    return;
  }
  if (pendingContextReconnect || hasPendingContextMismatch()) {
    pendingContextReconnect = false;
    void reconnectActiveSession({
      pendingStatusText: 'Đang cập nhật ngữ cảnh phiên...',
      errorFallbackText: 'Không thể áp dụng ngữ cảnh lên phiên đang chạy',
    });
    return;
  }
  if (pendingGoAwayReconnect && !turnManager.isModelGenerating()) {
    performProactiveGoAwayReconnect();
  }
}

async function reconnectActiveSession({
  pendingStatusText = 'Đang cập nhật ngữ cảnh phiên...',
  activeStatusText = 'Đang nghe',
  errorFallbackText = 'Không thể cập nhật phiên đang chạy',
} = {}) {
  if (isReconnecting || isStarting) {
    pendingContextReconnect = true;
    return false;
  }
  if (!liveClientSession && !isRecording) return false;
  pendingContextReconnect = false;
  isReconnecting = true;
  try {
    setStatus('idle', pendingStatusText);
    const session = await connectDirectGeminiLive();
    if (!adoptOrCloseLiveSession(session)) {
      return false;
    }
    if (isRecording) {
      setStatus('active', activeStatusText);
    }
    return true;
  } catch (err) {
    const handledFatal = await handleFatalLiveConnectError(
      err,
      errorFallbackText
    );
    if (!handledFatal && (isRecording || isStarting)) {
      setStatus('error', err?.message || errorFallbackText);
    }
    return false;
  } finally {
    isReconnecting = false;
    drainPendingReconnects();
  }
}

async function handleFatalLiveConnectError(err, fallbackMsg) {
  const msg = err?.message || fallbackMsg || 'Kết nối phiên bị từ chối';
  if (err?.fatal || lastConnectFailureFatal) {
    const wasActive = isRecording || isStarting;
    lastConnectFailureFatal = true;
    await stopLiveSession();
    if (wasActive) {
      setStatus('error', msg);
      showFeedback(msg);
      if (err?.requiresUnlock) {
        openUnlockConfirm(err.profileId || activeProfileId || 'default', {
          onUnlocked: () => {
            startLiveSession();
          },
        });
      }
    }
    return true;
  }
  return false;
}

let salesContextSaveTimer = null;

function flushPendingSalesContextDraft({ prefetchIfIdle = false } = {}) {
  if (salesContextSaveTimer) {
    clearTimeout(salesContextSaveTimer);
    salesContextSaveTimer = null;
  }
  const prevSig = getSalesContextSignature(activeSalesContext);
  const nextContext = readSalesContextFromInputs();
  const nextSig = getSalesContextSignature(nextContext);
  if (prevSig === nextSig) {
    return false;
  }
  activeSalesContext = nextContext;
  saveSalesContextToStorage(activeSalesContext);
  syncSalesContextUi(activeSalesContext);
  if (
    sessionResumptionContextSig &&
    nextSig !== sessionResumptionContextSig
  ) {
    sessionResumptionHandle = null;
    sessionResumptionModel = null;
    sessionResumptionContextSig = '';
  }
  tokenPrefetcher.invalidate();
  if (
    prefetchIfIdle &&
    !liveClientSession &&
    !isReconnecting &&
    !isRecording &&
    !isStarting
  ) {
    maybePrefetchEphemeralToken();
  }
  return true;
}

async function applySalesContextChanges({
  reconnectIfActive = true,
  forceReconnect = false,
} = {}) {
  if (salesContextSaveTimer) {
    clearTimeout(salesContextSaveTimer);
    salesContextSaveTimer = null;
  }
  const prevSig = getSalesContextSignature(activeSalesContext);
  activeSalesContext = readSalesContextFromInputs();
  const nextSig = getSalesContextSignature(activeSalesContext);
  saveSalesContextToStorage(activeSalesContext);
  syncSalesContextUi(activeSalesContext);

  const hasActiveOrConnectingSession = Boolean(
    liveClientSession || isReconnecting || isStarting || isRecording
  );
  const contextDiffersFromPrev = prevSig !== nextSig;
  const contextDiffersFromApplied =
    hasActiveOrConnectingSession && nextSig !== appliedLiveContextSig;

  if (contextDiffersFromPrev || contextDiffersFromApplied || forceReconnect) {
    invalidateSessionResumption();
    tokenPrefetcher.invalidate();
    if (reconnectIfActive) {
      if (isReconnecting || isStarting) {
        pendingContextReconnect = true;
      } else if (liveClientSession || isRecording) {
        await reconnectActiveSession({
          pendingStatusText: 'Đang cập nhật ngữ cảnh phiên...',
          errorFallbackText: 'Không thể áp dụng ngữ cảnh lên phiên đang chạy',
        });
      } else {
        maybePrefetchEphemeralToken();
      }
    } else if (!hasActiveOrConnectingSession) {
      maybePrefetchEphemeralToken();
    }
  }
}

let pendingLiveVnText = '';

const latencyHistory = [];
const btnCopyTranslation = document.getElementById('btnCopyTranslation');
const sessionDetails = document.getElementById('sessionDetails');
const btnOpenSettings = document.getElementById('btnOpenSettings');
const inputMeter = document.querySelector('.input-meter');
const feedback = document.getElementById('feedback');
let feedbackTimer;

function showFeedback(message) {
  clearTimeout(feedbackTimer);
  feedback.textContent = message;
  feedbackTimer = setTimeout(() => {
    feedback.textContent = '';
  }, 3000);
}

function setInputLevel(rms = 0) {
  inputMeter.style.setProperty(
    '--input-level',
    Math.min(1, Math.max(0, rms * 28))
  );
}

function getSafeStoredProfileId() {
  try {
    return localStorage.getItem(SELECTED_PROFILE_STORAGE_KEY) || 'default';
  } catch {
    return 'default';
  }
}

function saveSelectedProfileId(profileId) {
  try {
    localStorage.setItem(SELECTED_PROFILE_STORAGE_KEY, profileId);
  } catch {}
}

function getDeviceUnlockedIds() {
  try {
    const raw = localStorage.getItem(UNLOCKED_PROFILES_STORAGE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function saveDeviceUnlockedId(profileId) {
  if (!profileId) return;
  try {
    const set = getDeviceUnlockedIds();
    set.add(profileId);
    localStorage.setItem(UNLOCKED_PROFILES_STORAGE_KEY, JSON.stringify([...set]));
  } catch {}
}

function syncDeviceUnlockedIdsFromServer(profiles = []) {
  try {
    const set = new Set();
    for (const p of profiles) {
      if (p?.id && p?.isUnlocked) {
        set.add(p.id);
      }
    }
    localStorage.setItem(UNLOCKED_PROFILES_STORAGE_KEY, JSON.stringify([...set]));
  } catch {}
}

function doesProfileNeedPinUnlock(profile) {
  if (!profile) return false;
  if (profile.id === 'default') {
    return !profile.isUnlocked;
  }
  return Boolean(profile.hasPin && !profile.isUnlocked);
}

function getActiveProfile() {
  return (
    profilesList.find((p) => p.id === activeProfileId) || DEFAULT_PROFILE_ENTRY
  );
}

function setFormVoiceGender(gender = 'male') {
  selectedFormVoiceGender = gender === 'female' ? 'female' : 'male';
  if (profileVoiceGenderInput) {
    profileVoiceGenderInput.value = selectedFormVoiceGender;
  }
  if (voiceGenderMaleBtn) {
    voiceGenderMaleBtn.setAttribute(
      'aria-pressed',
      String(selectedFormVoiceGender === 'male')
    );
  }
  if (voiceGenderFemaleBtn) {
    voiceGenderFemaleBtn.setAttribute(
      'aria-pressed',
      String(selectedFormVoiceGender === 'female')
    );
  }
}

voiceGenderMaleBtn?.addEventListener('click', () => {
  setFormVoiceGender('male');
});
voiceGenderFemaleBtn?.addEventListener('click', () => {
  setFormVoiceGender('female');
});

function closeActiveLiveClientSession() {
  resetClearedTurnSuppression();
  activeLiveAttemptId = 0;
  appliedLiveModel = '';
  appliedLiveContextSig = '';
  turnManager.resetActiveTurns();
  if (!liveClientSession) return;
  const prev = liveClientSession;
  liveClientSession = null;
  try {
    prev.close();
  } catch {}
}

function setFormError(el, message) {
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.hidden = true;
  } else {
    el.textContent = message;
    el.hidden = false;
  }
}

function getFilteredAndSortedProfiles() {
  const query = (profileSearchInput?.value || '')
    .trim()
    .toLocaleLowerCase('vi');
  const sortMode = profileSortSelect?.value || 'mine';

  const cloned = profilesList.map((p, idx) => ({
    ...p,
    _idx: idx,
    createdAt: Number(p.createdAt) || 0,
    voiceLabel: p.voiceLabel || (p.voiceGender === 'female' ? 'Nữ' : 'Nam'),
  }));

  cloned.sort((a, b) => {
    if (a.locked) return -1;
    if (b.locked) return 1;

    if (sortMode === 'mine' || sortMode === 'owner-first') {
      const ownerDiff = Number(Boolean(b.isOwner)) - Number(Boolean(a.isOwner));
      if (ownerDiff !== 0) return ownerDiff;
      return a.name.localeCompare(b.name, 'vi');
    }

    if (sortMode === 'newest') {
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return b._idx - a._idx;
    }

    if (sortMode === 'name' || sortMode === 'name-asc') {
      return a.name.localeCompare(b.name, 'vi');
    }

    return a._idx - b._idx;
  });

  if (!query) return cloned;
  return cloned.filter((p) => p.name.toLocaleLowerCase('vi').includes(query));
}

function updateProfileCountBadge() {
  if (!profileCountBadge) return;
  const total = profilesList.length;
  const owned = profilesList.filter((p) => p.locked || p.isOwner).length;
  profileCountBadge.textContent = `${total} hồ sơ · ${owned} của bạn`;
}

function renderProfileBar() {
  if (!profileBar) return;
  const existingItems = profileBar.querySelectorAll('.profile-item');
  existingItems.forEach((node) => node.remove());

  updateProfileCountBadge();

  const controlsLocked =
    isRecording ||
    isStarting ||
    isSavingProfile ||
    isDeletingProfile ||
    isUnlockingProfile;

  const visibleProfiles = getFilteredAndSortedProfiles();

  if (profileNoResults) {
    profileNoResults.hidden = visibleProfiles.length > 0;
  }

  for (const profile of visibleProfiles) {
    const item = document.createElement('div');
    item.className = 'profile-item';
    item.dataset.profileId = profile.id;
    item.dataset.created = String(Number(profile.createdAt) || 0);
    if (profile.locked) {
      item.dataset.locked = 'true';
      item.dataset.owner = 'true';
    } else {
      item.dataset.owner = String(Boolean(profile.isOwner));
    }

    const selectBtn = document.createElement('button');
    selectBtn.className = 'profile-select';
    selectBtn.type = 'button';
    selectBtn.dataset.profileId = profile.id;
    if (profile.locked) {
      selectBtn.dataset.locked = 'true';
    }
    const isSelected = profile.id === activeProfileId;
    selectBtn.setAttribute('aria-pressed', String(isSelected));

    const nameSpan = document.createElement('span');
    nameSpan.className = 'profile-name';
    nameSpan.textContent = profile.name;

    const voiceTag = document.createElement('span');
    voiceTag.className = 'profile-voice-tag';
    voiceTag.textContent =
      profile.voiceLabel || (profile.voiceGender === 'female' ? 'Nữ' : 'Nam');

    if (!profile.locked && !profile.isOwner) {
      selectBtn.disabled = true;
      selectBtn.setAttribute('aria-disabled', 'true');
      selectBtn.title = 'Chỉ chủ hồ sơ có thể sử dụng API key này';
      selectBtn.setAttribute(
        'aria-label',
        `${profile.name} (${voiceTag.textContent}) — Chỉ chủ hồ sơ`
      );
      const noteSpan = document.createElement('span');
      noteSpan.className = 'profile-owner-note profile-lock-note';
      noteSpan.textContent = 'Chỉ chủ hồ sơ';
      selectBtn.append(nameSpan, voiceTag, noteSpan);
    } else {
      selectBtn.disabled = controlsLocked;
      selectBtn.append(nameSpan, voiceTag);
      selectBtn.addEventListener('click', () => {
        handleSelectProfile(profile.id);
      });
    }
    item.appendChild(selectBtn);

    if (!profile.locked && profile.isOwner) {
      const delBtn = document.createElement('button');
      delBtn.className = 'profile-delete';
      delBtn.type = 'button';
      delBtn.dataset.profileId = profile.id;
      delBtn.dataset.deleteProfileId = profile.id;
      delBtn.setAttribute('aria-label', `Xóa hồ sơ ${profile.name}`);
      delBtn.setAttribute('aria-controls', 'profileDeleteConfirm');
      const isExpanded =
        !profileDeleteConfirm.hidden && pendingDeleteProfileId === profile.id;
      delBtn.setAttribute('aria-expanded', String(isExpanded));
      delBtn.disabled = controlsLocked;
      delBtn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M6 6 18 18M18 6 6 18"/></svg>';
      delBtn.addEventListener('click', () => {
        openDeleteConfirm(profile.id);
      });
      item.appendChild(delBtn);
    }

    if (btnAddProfile && btnAddProfile.parentElement === profileBar) {
      profileBar.insertBefore(item, btnAddProfile);
    } else {
      profileBar.appendChild(item);
    }
  }

  if (btnAddProfile) {
    btnAddProfile.disabled =
      isSavingProfile || isDeletingProfile || isUnlockingProfile;
  }
}

profileSearchInput?.addEventListener('input', () => {
  renderProfileBar();
});

profileSortSelect?.addEventListener('change', () => {
  renderProfileBar();
});

function closeAddDrawer(restoreFocus = false) {
  if (!profileFormDrawer) return;
  profileFormDrawer.hidden = true;
  btnAddProfile?.setAttribute('aria-expanded', 'false');
  profileNameInput.value = '';
  profileApiKeyInput.value = '';
  profilePinInput.value = '';
  setFormVoiceGender('male');
  setFormError(profileFormError, '');
  if (restoreFocus) {
    btnAddProfile?.focus();
  }
}

function openAddDrawer() {
  closeDeleteConfirm(false);
  closeUnlockConfirm(false);
  profileFormDrawer.hidden = false;
  btnAddProfile?.setAttribute('aria-expanded', 'true');
  setFormError(profileFormError, '');
  profileNameInput.focus();
}

function closeUnlockConfirm(restoreFocus = false) {
  if (!profileUnlockConfirm) return;
  const prevTargetId = pendingUnlockProfileId;
  pendingUnlockProfileId = null;
  pendingUnlockCallback = null;
  profileUnlockConfirm.hidden = true;
  if (profileUnlockPinInput) {
    profileUnlockPinInput.value = '';
  }
  setFormError(profileUnlockError, '');
  renderProfileBar();
  if (restoreFocus) {
    const btn =
      prevTargetId &&
      profileBar?.querySelector(
        `.profile-select[data-profile-id="${CSS.escape(prevTargetId)}"]`
      );
    if (btn && !btn.disabled) {
      btn.focus();
    } else {
      btnAddProfile?.focus();
    }
  }
}

function openUnlockConfirm(profileId, options = {}) {
  if (!profileUnlockConfirm) return;
  if (isRecording || isStarting) {
    showFeedback('Hãy dừng mic trước khi đổi hoặc mở khóa hồ sơ API.');
    return;
  }
  const target =
    profilesList.find((p) => p.id === profileId) || DEFAULT_PROFILE_ENTRY;
  const isAlreadyOpenForSameProfile =
    !profileUnlockConfirm.hidden && pendingUnlockProfileId === target.id;
  const preservedPin =
    isAlreadyOpenForSameProfile && profileUnlockPinInput
      ? profileUnlockPinInput.value
      : '';

  closeAddDrawer(false);
  closeDeleteConfirm(false);
  pendingUnlockProfileId = target.id;
  pendingUnlockCallback =
    typeof options.onUnlocked === 'function' ? options.onUnlocked : null;

  if (profileUnlockName) {
    profileUnlockName.textContent = target.name;
  }
  if (profileUnlockPinInput) {
    profileUnlockPinInput.value = preservedPin;
  }
  setFormError(profileUnlockError, '');
  profileUnlockConfirm.hidden = false;
  renderProfileBar();
  profileUnlockPinInput?.focus();
}

function closeDeleteConfirm(restoreFocus = false) {
  if (!profileDeleteConfirm) return;
  const prevTargetId = pendingDeleteProfileId;
  pendingDeleteProfileId = null;
  profileDeleteConfirm.hidden = true;
  profileDeletePinInput.value = '';
  setFormError(profileDeleteError, '');
  renderProfileBar();
  if (restoreFocus) {
    const delBtn =
      prevTargetId &&
      profileBar?.querySelector(
        `.profile-delete[data-profile-id="${CSS.escape(prevTargetId)}"]`
      );
    if (delBtn && !delBtn.disabled) {
      delBtn.focus();
    } else {
      btnAddProfile?.focus();
    }
  }
}

function openDeleteConfirm(profileId) {
  if (isRecording || isStarting) {
    showFeedback('Không thể xóa hồ sơ khi phiên thu âm đang hoạt động.');
    return;
  }
  const target = profilesList.find((p) => p.id === profileId);
  if (!target || target.locked || !target.isOwner) {
    showFeedback('Chỉ chủ sở hữu mới có quyền xóa hồ sơ này.');
    return;
  }

  closeAddDrawer(false);
  closeUnlockConfirm(false);
  pendingDeleteProfileId = target.id;
  if (profileDeleteName) {
    profileDeleteName.textContent = target.name;
  } else if (profileDeleteTargetName) {
    profileDeleteTargetName.textContent = target.name;
  }
  profileDeletePinInput.value = '';
  setFormError(profileDeleteError, '');

  if (target.hasPin) {
    profileDeletePinGroup.hidden = false;
    profileDeletePinInput.required = true;
  } else {
    profileDeletePinGroup.hidden = true;
    profileDeletePinInput.required = false;
  }

  profileDeleteConfirm.hidden = false;
  renderProfileBar();
  if (target.hasPin) {
    profileDeletePinInput.focus();
  } else {
    btnConfirmDeleteProfile.focus();
  }
}

function failQueuedQuickTextForProfile(profileId) {
  if (!profileId || quickTextQueue.length === 0) return false;
  let removedAny = false;
  for (let i = quickTextQueue.length - 1; i >= 0; i--) {
    const qItem = quickTextQueue[i];
    if (qItem && qItem.profileId === profileId) {
      quickTextQueue.splice(i, 1);
      if (qItem.vnItem) {
        setVnUtteranceState(qItem.vnItem, 'error');
      }
      removedAny = true;
    }
  }
  if (removedAny) {
    syncRollingIndicators();
  }
  return removedAny;
}

function applySelectedProfile(target) {
  closeAddDrawer(false);
  closeDeleteConfirm(false);
  closeUnlockConfirm(false);

  const prevProfileId = activeProfileId;
  const changed = prevProfileId !== target.id;
  activeProfileId = target.id;
  saveSelectedProfileId(activeProfileId);

  if (changed && quickTextQueue.length > 0) {
    let removedAny = false;
    for (let i = quickTextQueue.length - 1; i >= 0; i--) {
      const qItem = quickTextQueue[i];
      if (qItem && qItem.profileId !== target.id) {
        quickTextQueue.splice(i, 1);
        if (qItem.vnItem) {
          setVnUtteranceState(qItem.vnItem, 'error');
        }
        removedAny = true;
      }
    }
    if (removedAny) {
      syncRollingIndicators();
    }
  }

  if (changed || liveClientSession) {
    invalidateSessionResumption();
    closeActiveLiveClientSession();
  }
  if (changed) {
    tokenPrefetcher.invalidate();
  }

  renderProfileBar();
  const voiceTag =
    target.voiceLabel || (target.voiceGender === 'female' ? 'Nữ' : 'Nam');
  setStatus(
    'idle',
    target.id === 'default'
      ? 'Sẵn sàng'
      : `Sẵn sàng · Hồ sơ: ${target.name} (${voiceTag})`
  );
  maybePrefetchEphemeralToken();

  if (
    quickTextQueue.some(
      (q) => q.profileId === target.id && q.generation === quickTextGeneration
    )
  ) {
    void drainQuickTextQueue();
  }
}

function handleSelectProfile(profileId) {
  if (isRecording || isStarting) {
    showFeedback('Hãy dừng mic trước khi đổi hồ sơ API.');
    return;
  }
  const target = profilesList.find((p) => p.id === profileId);
  if (!target || (!target.locked && !target.isOwner)) {
    showFeedback('Hồ sơ này chỉ dành cho chủ hồ sơ.');
    return;
  }

  if (doesProfileNeedPinUnlock(target)) {
    openUnlockConfirm(target.id, {
      onUnlocked: (unlockedTarget) => {
        applySelectedProfile(unlockedTarget || target);
      },
    });
    return;
  }

  applySelectedProfile(target);
}

async function loadProfiles(preferredId = null) {
  try {
    const res = await fetch('/api/profiles', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (Array.isArray(data?.profiles) && data.profiles.length > 0) {
      profilesList = data.profiles;
      syncDeviceUnlockedIdsFromServer(profilesList);
    } else {
      profilesList = [{ ...DEFAULT_PROFILE_ENTRY }];
    }
  } catch {
    profilesList = [{ ...DEFAULT_PROFILE_ENTRY }];
  }

  const desiredId = preferredId || getSafeStoredProfileId();
  const selectableMatch = profilesList.find(
    (p) => p.id === desiredId && (p.locked || p.isOwner)
  );
  activeProfileId = selectableMatch ? selectableMatch.id : 'default';
  saveSelectedProfileId(activeProfileId);
  if (doesProfileNeedPinUnlock(getActiveProfile())) {
    tokenPrefetcher.invalidate();
  }
  renderProfileBar();
}

btnAddProfile?.addEventListener('click', () => {
  if (profileFormDrawer.hidden) {
    openAddDrawer();
  } else {
    closeAddDrawer(true);
  }
});

btnCancelProfile?.addEventListener('click', () => {
  closeAddDrawer(true);
});

btnCancelDeleteProfile?.addEventListener('click', () => {
  closeDeleteConfirm(true);
});

btnCancelUnlockProfile?.addEventListener('click', () => {
  const cancelledProfileId = pendingUnlockProfileId;
  closeUnlockConfirm(true);
  if (cancelledProfileId) {
    failQueuedQuickTextForProfile(cancelledProfileId);
  }
});

profileUnlockConfirm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  void audioPlayer.unlockFromGesture();
  if (isUnlockingProfile || !pendingUnlockProfileId) return;
  if (isRecording || isStarting) {
    setFormError(
      profileUnlockError,
      'Hãy dừng mic trước khi mở khóa hồ sơ API.'
    );
    return;
  }

  const targetId = pendingUnlockProfileId;
  const target =
    profilesList.find((p) => p.id === targetId) || DEFAULT_PROFILE_ENTRY;
  const pin = (profileUnlockPinInput?.value || '').trim();

  if (!PIN_VALIDATION_REGEX.test(pin)) {
    setFormError(
      profileUnlockError,
      'Vui lòng nhập đúng mã PIN (4–8 chữ số).'
    );
    profileUnlockPinInput?.focus();
    return;
  }

  isUnlockingProfile = true;
  if (btnConfirmUnlockProfile) {
    btnConfirmUnlockProfile.disabled = true;
    btnConfirmUnlockProfile.setAttribute('aria-busy', 'true');
    btnConfirmUnlockProfile.textContent = 'Đang mở khóa…';
  }
  if (btnCancelUnlockProfile) {
    btnCancelUnlockProfile.disabled = true;
  }
  setFormError(profileUnlockError, '');
  renderProfileBar();

  try {
    const res = await fetch('/api/profiles', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'unlock',
        profileId: targetId,
        pin,
      }),
    });
    if (profileUnlockPinInput) {
      profileUnlockPinInput.value = '';
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        data.error || `Không thể mở khóa hồ sơ (HTTP ${res.status})`
      );
    }

    if (Array.isArray(data.profiles) && data.profiles.length > 0) {
      profilesList = data.profiles;
      syncDeviceUnlockedIdsFromServer(profilesList);
    } else {
      profilesList = profilesList.map((p) =>
        p.id === targetId ? { ...p, isUnlocked: true, isOwner: true } : p
      );
      saveDeviceUnlockedId(targetId);
    }

    const unlockedTarget =
      profilesList.find((p) => p.id === targetId) || {
        ...target,
        isUnlocked: true,
      };
    const nextCallback = pendingUnlockCallback;

    tokenPrefetcher.invalidate();
    applySelectedProfile(unlockedTarget);
    const activeBtn = profileBar?.querySelector(
      `.profile-select[data-profile-id="${CSS.escape(targetId)}"]`
    );
    activeBtn?.focus();
    showFeedback(
      `Đã mở khóa hồ sơ "${unlockedTarget.name}" và lưu trên thiết bị này.`
    );

    if (typeof nextCallback === 'function') {
      nextCallback(unlockedTarget);
    }
  } catch (err) {
    const msg = err?.message || 'Mã PIN không đúng.';
    setFormError(profileUnlockError, msg);
    showFeedback(msg);
    profileUnlockPinInput?.focus();
  } finally {
    isUnlockingProfile = false;
    if (btnConfirmUnlockProfile) {
      btnConfirmUnlockProfile.disabled = false;
      btnConfirmUnlockProfile.setAttribute('aria-busy', 'false');
      btnConfirmUnlockProfile.textContent = 'Mở khóa & Lưu thiết bị';
    }
    if (btnCancelUnlockProfile) {
      btnCancelUnlockProfile.disabled = false;
    }
    renderProfileBar();
  }
});

profileFormDrawer?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (isSavingProfile || isRecording || isStarting) return;

  const name = profileNameInput.value.trim();
  const apiKey = profileApiKeyInput.value.trim();
  const pin = profilePinInput.value.trim();
  const voiceGender =
    profileVoiceGenderInput?.value === 'female' ? 'female' : 'male';

  if (!name) {
    setFormError(profileFormError, 'Vui lòng nhập tên hồ sơ.');
    profileNameInput.focus();
    return;
  }
  if (name.length > 24) {
    setFormError(profileFormError, 'Tên hồ sơ tối đa 24 ký tự.');
    profileNameInput.focus();
    return;
  }
  if (RESERVED_DEFAULT_NAMES.has(name.toLocaleLowerCase('vi'))) {
    setFormError(
      profileFormError,
      'Tên "Tuấn Anh" được dành riêng cho hồ sơ mặc định của chủ web.'
    );
    profileNameInput.focus();
    return;
  }
  if (!apiKey || apiKey.length < 10 || /\s/.test(apiKey)) {
    setFormError(profileFormError, 'Vui lòng nhập Gemini API Key hợp lệ.');
    profileApiKeyInput.focus();
    return;
  }
  if (pin !== '' && !PIN_VALIDATION_REGEX.test(pin)) {
    setFormError(
      profileFormError,
      'Mã PIN hồ sơ phải gồm từ 4 đến 8 chữ số (0–9).'
    );
    profilePinInput.focus();
    return;
  }

  isSavingProfile = true;
  btnSaveProfile.disabled = true;
  btnCancelProfile.disabled = true;
  btnSaveProfile.setAttribute('aria-busy', 'true');
  btnSaveProfile.textContent = 'Đang lưu…';
  setFormError(profileFormError, '');
  renderProfileBar();

  try {
    const res = await fetch('/api/profiles', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, apiKey, pin, voiceGender }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Không thể lưu hồ sơ (HTTP ${res.status})`);
    }

    if (Array.isArray(data.profiles) && data.profiles.length > 0) {
      profilesList = data.profiles;
      syncDeviceUnlockedIdsFromServer(profilesList);
    }
    const createdId = data.profile?.id || 'default';
    saveDeviceUnlockedId(createdId);
    activeProfileId = createdId;
    saveSelectedProfileId(activeProfileId);
    if (profileSearchInput && profileSearchInput.value) {
      profileSearchInput.value = '';
    }
    invalidateSessionResumption();
    tokenPrefetcher.invalidate();
    closeActiveLiveClientSession();
    closeAddDrawer(false);
    renderProfileBar();

    const activeBtn = profileBar.querySelector(
      `.profile-select[data-profile-id="${CSS.escape(activeProfileId)}"]`
    );
    activeBtn?.focus();
    const createdName = data.profile?.name || name;
    const createdVoiceLabel =
      data.profile?.voiceLabel || (voiceGender === 'female' ? 'Nữ' : 'Nam');
    setStatus(
      'idle',
      `Sẵn sàng · Hồ sơ: ${createdName} (${createdVoiceLabel})`
    );
    showFeedback(`Đã lưu và chọn hồ sơ "${createdName}".`);
    maybePrefetchEphemeralToken();
  } catch (err) {
    const msg = err?.message || 'Không thể lưu hồ sơ.';
    setFormError(profileFormError, msg);
    showFeedback(msg);
  } finally {
    isSavingProfile = false;
    btnSaveProfile.disabled = false;
    btnCancelProfile.disabled = false;
    btnSaveProfile.setAttribute('aria-busy', 'false');
    btnSaveProfile.textContent = 'Lưu & Dùng';
    renderProfileBar();
  }
});

profileDeleteConfirm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (isDeletingProfile || !pendingDeleteProfileId) return;
  if (isRecording || isStarting) {
    setFormError(
      profileDeleteError,
      'Không thể xóa hồ sơ khi phiên thu âm đang hoạt động.'
    );
    return;
  }

  const targetId = pendingDeleteProfileId;
  const target = profilesList.find((p) => p.id === targetId);
  const pin = profileDeletePinInput.value.trim();

  if (target?.hasPin && !PIN_VALIDATION_REGEX.test(pin)) {
    setFormError(
      profileDeleteError,
      'Vui lòng nhập đúng mã PIN (4–8 chữ số) của hồ sơ.'
    );
    profileDeletePinInput.focus();
    return;
  }

  isDeletingProfile = true;
  btnConfirmDeleteProfile.disabled = true;
  btnCancelDeleteProfile.disabled = true;
  btnConfirmDeleteProfile.setAttribute('aria-busy', 'true');
  btnConfirmDeleteProfile.textContent = 'Đang xóa…';
  setFormError(profileDeleteError, '');
  renderProfileBar();

  try {
    const res = await fetch(
      `/api/profiles/${encodeURIComponent(targetId)}`,
      {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId: targetId, pin }),
      }
    );
    profileDeletePinInput.value = '';
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Không thể xóa hồ sơ (HTTP ${res.status})`);
    }

    if (Array.isArray(data.profiles) && data.profiles.length > 0) {
      profilesList = data.profiles;
    } else {
      profilesList = profilesList.filter((p) => p.id !== targetId);
    }

    const wasSelected = activeProfileId === targetId;
    tokenPrefetcher.invalidate();
    if (wasSelected) {
      activeProfileId = 'default';
      saveSelectedProfileId('default');
      invalidateSessionResumption();
      closeActiveLiveClientSession();
      setStatus('idle', 'Sẵn sàng');
      maybePrefetchEphemeralToken();
    }

    pendingDeleteProfileId = null;
    profileDeleteConfirm.hidden = true;
    setFormError(profileDeleteError, '');
    renderProfileBar();

    const defaultBtn = profileBar.querySelector(
      '.profile-select[data-profile-id="default"]'
    );
    defaultBtn?.focus();
    showFeedback(`Đã xóa hồ sơ "${target?.name || ''}".`);
  } catch (err) {
    const msg = err?.message || 'Không thể xóa hồ sơ.';
    setFormError(profileDeleteError, msg);
    showFeedback(msg);
    if (target?.hasPin) {
      profileDeletePinInput.focus();
    } else {
      btnConfirmDeleteProfile.focus();
    }
  } finally {
    isDeletingProfile = false;
    btnConfirmDeleteProfile.disabled = false;
    btnCancelDeleteProfile.disabled = false;
    btnConfirmDeleteProfile.setAttribute('aria-busy', 'false');
    btnConfirmDeleteProfile.textContent = 'Xóa';
    renderProfileBar();
  }
});

btnOpenSettings.addEventListener('click', () => {
  sessionDetails.open = !sessionDetails.open;
  if (sessionDetails.open) {
    sessionDetails.scrollIntoView({ block: 'nearest' });
    sessionDetails.querySelector('summary').focus({ preventScroll: true });
  }
});
sessionDetails.addEventListener('toggle', () => {
  btnOpenSettings.setAttribute('aria-expanded', String(sessionDetails.open));
});

btnCopyTranslation.addEventListener('click', async () => {
  const text = [...enTranscriptBox.querySelectorAll('.utterance-text')]
    .map((item) => item.textContent.trim())
    .filter(Boolean)
    .join('\n\n');
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showFeedback('Đã sao chép bản dịch.');
  } catch {
    showFeedback('Chưa sao chép được. Bạn có thể chọn và sao chép văn bản.');
  }
});

export function cleanClientFillers(rawText, enabled = true) {
  return cleanVietnameseFillers(rawText, enabled);
}

function setStatus(state, text) {
  connectionBadge.dataset.state = state;
  connectionText.textContent = text;
  connectionBadge.title = text;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function isSpeakerPlaying() {
  return audioPlayer.isAudioOutputActive();
}

function setVnUtteranceState(item, state) {
  if (!item) return;
  item.dataset.vnState = state;
  const labelEl = item.querySelector('.utterance-state-label');
  if (labelEl) {
    labelEl.textContent =
      state === 'translating'
        ? 'Đang dịch sang tiếng Anh'
        : state === 'error'
          ? 'Lỗi dịch'
          : 'Đã dịch';
  }
}

export function showPendingVnBuffer(text) {
  pendingLiveVnText = text || '';
  if (!vnPendingBox || !vnLiveBufferText) return;
  if (!pendingLiveVnText) {
    vnPendingBox.hidden = true;
    vnLiveBufferText.textContent = '';
  } else {
    vnPendingBox.hidden = false;
    vnLiveBufferText.textContent = pendingLiveVnText;
  }
  syncRollingIndicators();
}

function renderSpeakingWords(textEl, rawText, progress = 0.35) {
  syncWordHighlightElement(textEl, rawText, progress);
}

function applyEnTurnState(turn, state, progress = 0.35) {
  if (!turn || !turn.element) return;
  const clean = (turn.rawText || '').replace(/\s{2,}/g, ' ').trim();
  const stateChanged = turn._lastAppliedState !== state;
  const textChanged = turn._lastAppliedText !== clean;

  turn.state = state;
  if (stateChanged) {
    turn.element.dataset.enState = state;
    const labelEl = turn.element.querySelector('.utterance-state-label');
    if (labelEl) {
      if (state === 'speaking') {
        labelEl.textContent = 'Đang đọc bản dịch';
      } else if (state === 'queued') {
        labelEl.textContent = 'Chờ phát tiếp theo';
      } else {
        labelEl.textContent = 'Đã phát xong';
      }
    }
  }

  const textEl = turn.element.querySelector('.utterance-text');
  if (textEl) {
    if (state === 'speaking') {
      renderSpeakingWords(textEl, clean, progress);
    } else if (stateChanged || textChanged) {
      textEl._hlClean = undefined;
      textEl._hlWords = undefined;
      textEl._hlSpans = undefined;
      textEl._hlRangeKey = undefined;
      textEl.textContent = clean;
    }
  }

  turn._lastAppliedState = state;
  turn._lastAppliedText = clean;
}

function syncRollingIndicators() {
  let speakingTurn = null;
  let queuedCount = 0;

  for (const turn of enTurns) {
    if (turn.manualState) {
      applyEnTurnState(turn, turn.manualState, turn.manualProgress ?? 0.4);
      if (turn.manualState === 'speaking') speakingTurn = turn;
      if (turn.manualState === 'queued') queuedCount += 1;
      continue;
    }

    const timing = turn.id != null ? audioPlayer.getTurnTiming(turn.id) : null;
    const progressInfo =
      turn.id != null ? audioPlayer.getTurnProgress(turn.id) : null;

    if (timing && progressInfo) {
      if (progressInfo.state === 'queued') {
        if (speakingTurn) {
          applyEnTurnState(turn, 'queued');
          queuedCount += 1;
        } else {
          speakingTurn = turn;
          applyEnTurnState(turn, 'speaking', 0.1);
        }
      } else if (progressInfo.state === 'speaking') {
        if (!speakingTurn) {
          speakingTurn = turn;
          const progress =
            typeof turn.manualProgress === 'number'
              ? turn.manualProgress
              : progressInfo.progress;
          applyEnTurnState(turn, 'speaking', progress);
        } else {
          applyEnTurnState(turn, 'queued');
          queuedCount += 1;
        }
      } else if (
        !turn.audioCompleted &&
        !turn.turnCompleted &&
        timing.activeCount === 0 &&
        performance.now() - (turn.lastAudioAtMs || 0) < 350 &&
        !speakingTurn
      ) {
        speakingTurn = turn;
        applyEnTurnState(turn, 'speaking', 0.95);
      } else {
        applyEnTurnState(turn, 'played');
        if (turn.vnItem) {
          setVnUtteranceState(turn.vnItem, 'translated');
        }
      }
    } else {
      if (turn.audioCompleted) {
        applyEnTurnState(turn, 'played');
        if (turn.vnItem) {
          setVnUtteranceState(turn.vnItem, 'translated');
        }
      } else if (!turn.turnCompleted) {
        if (!speakingTurn) {
          speakingTurn = turn;
          applyEnTurnState(turn, 'speaking', 0.35);
        } else {
          applyEnTurnState(turn, 'queued');
          queuedCount += 1;
        }
      } else {
        const elapsedSinceDone = performance.now() - (turn.completedAtMs || 0);
        if (elapsedSinceDone < 450 && !speakingTurn) {
          speakingTurn = turn;
          applyEnTurnState(turn, 'speaking', Math.min(0.9, elapsedSinceDone / 450));
        } else {
          applyEnTurnState(turn, 'played');
          if (turn.vnItem) {
            setVnUtteranceState(turn.vnItem, 'translated');
          }
        }
      }
    }
  }

  const activeInputTurn = turnManager.getActiveInputTurn();
  const isModelBusy = turnManager.isModelGenerating();
  const hasPendingVn =
    Boolean(pendingLiveVnText) ||
    Boolean(activeInputTurn && activeInputTurn.status === 'capturing');
  const showBanner = Boolean(speakingTurn) || queuedCount > 0;
  const showRollingBar =
    showBanner && (isRecording || hasPendingVn || queuedCount > 0);

  if (enPlaybackBanner) {
    enPlaybackBanner.hidden = !showBanner;
    if (enPlaybackBannerText) {
      enPlaybackBannerText.textContent = 'Loa đang đọc · Mic vẫn mở';
    }
  }

  if (rollingStatus) {
    rollingStatus.hidden = !showRollingBar;
    if (rollingListenText) {
      rollingListenText.textContent = 'Đang nghe cuốn chiếu câu tiếp...';
    }
    if (rollingPlayText) {
      rollingPlayText.textContent = 'Đang đọc bản dịch...';
    }
  }

  const activeVnTurnItems = new Set();
  for (const t of turnManager.getTurns()) {
    if (t.status !== 'completed' && t.status !== 'interrupted' && t.meta?.vnItem) {
      activeVnTurnItems.add(t.meta.vnItem);
    }
  }
  if (activeQuickTextVnItem) {
    activeVnTurnItems.add(activeQuickTextVnItem);
  }
  for (const qItem of quickTextQueue) {
    if (qItem?.vnItem) {
      activeVnTurnItems.add(qItem.vnItem);
    }
  }
  const allVnItems = [
    ...vnTranscriptBox.querySelectorAll('.utterance-item'),
  ];
  for (const item of allVnItems) {
    if (activeVnTurnItems.has(item)) {
      setVnUtteranceState(item, 'translating');
    } else if (item.dataset?.vnState === 'error') {
      continue;
    } else if (!isModelBusy && !showBanner) {
      setVnUtteranceState(item, 'translated');
    }
  }

  if (isRecording) {
    if (showBanner || hasPendingVn) {
      setStatus('active', 'Đang nghe liên tục');
      if (hasPendingVn) {
        vnStatusTag.textContent = 'Đang nghe câu tiếp';
      }
    }
    if (queuedCount > 0) {
      enStatusTag.textContent = 'Đang đọc và xếp hàng';
    } else if (!speakingTurn) {
      enStatusTag.textContent =
        'Câu tiếp theo được thu ngay cả khi bản dịch đang phát.';
    }
  }
}

function stopPlaybackSyncLoop() {
  if (playbackSyncTimer) {
    clearInterval(playbackSyncTimer);
    playbackSyncTimer = null;
  }
}

function ensurePlaybackSyncLoop() {
  if (playbackSyncTimer) return;
  playbackSyncTimer = setInterval(() => {
    syncRollingIndicators();
    const anyActive = enTurns.some(
      (t) => t.state === 'speaking' || t.state === 'queued'
    );
    if (!anyActive && !pendingLiveVnText && !isRecording) {
      stopPlaybackSyncLoop();
    }
  }, 90);
}

export function appendOrUpdateUtterance(
  box,
  currentItem,
  text,
  tagLabel,
  replaceFull = false,
  stateAttr = null
) {
  const hint = box.querySelector('.empty-hint');
  if (hint) hint.remove();

  if (box === enTranscriptBox) btnCopyTranslation.disabled = false;

  const isVnBox = box === vnTranscriptBox;

  if (!currentItem) {
    const item = document.createElement('article');
    item.className = 'utterance-item';
    item.dataset.rawText = text;

    const stateLabel = document.createElement('span');
    stateLabel.className = 'utterance-state-label';

    if (isVnBox) {
      const vnState = stateAttr || 'translating';
      item.dataset.vnState = vnState;
      stateLabel.textContent =
        vnState === 'translating'
          ? 'Đang dịch sang tiếng Anh'
          : vnState === 'error'
            ? 'Lỗi dịch'
            : 'Đã dịch';
    } else {
      const enState = stateAttr || 'speaking';
      item.dataset.enState = enState;
      stateLabel.textContent =
        enState === 'queued'
          ? 'Chờ phát tiếp theo'
          : enState === 'played'
            ? 'Đã phát xong'
            : 'Đang đọc bản dịch';
    }

    const contentSpan = document.createElement('span');
    contentSpan.className = 'utterance-text';
    contentSpan.textContent = text.trim();

    const metaSpan = document.createElement('span');
    metaSpan.className = 'utterance-meta';
    metaSpan.hidden = true;
    metaSpan.textContent = tagLabel || '';

    item.append(stateLabel, contentSpan, metaSpan);
    box.appendChild(item);
    box.scrollTop = box.scrollHeight;
    return item;
  } else {
    const contentSpan = currentItem.querySelector('.utterance-text');
    if (replaceFull) {
      currentItem.dataset.rawText = text;
      contentSpan.textContent = text.trim();
    } else {
      const prevRaw = currentItem.dataset.rawText ?? contentSpan.textContent;
      const needsSpace =
        prevRaw.length > 0 &&
        !/\s$/.test(prevRaw) &&
        !/^\s/.test(text) &&
        !/^[,.;:!?…'")\]]/.test(text);
      const combinedRaw = `${prevRaw}${needsSpace ? ' ' : ''}${text}`;
      currentItem.dataset.rawText = combinedRaw;
      contentSpan.textContent = combinedRaw.replace(/\s{2,}/g, ' ').trim();
    }
    box.scrollTop = box.scrollHeight;
    return currentItem;
  }
}

function recordTurnLatency(ttfaMs, totalMs, previewText) {
  const hint = latencyList.querySelector('.empty-hint');
  if (hint) hint.remove();

  turnCounter += 1;
  const safeTtfa = Math.max(1, Math.round(ttfaMs));
  const safeTotal = Math.max(safeTtfa, Math.round(totalMs));
  latencyHistory.push(safeTtfa);

  const avg = Math.round(
    latencyHistory.reduce((sum, v) => sum + v, 0) / latencyHistory.length
  );
  avgLatencyLabel.textContent = `TB: ${avg} ms`;

  const row = document.createElement('div');
  row.className = 'latency-row';
  const shortText = previewText
    ? previewText.slice(0, 26) + (previewText.length > 26 ? '…' : '')
    : `Câu #${turnCounter}`;

  const preview = document.createElement('span');
  preview.textContent = `#${turnCounter} ${shortText}`;
  const timing = document.createElement('span');
  timing.className = 'latency-ms';
  timing.textContent = `${safeTtfa} ms (Tổng: ${safeTotal} ms)`;
  row.append(preview, timing);
  latencyList.prepend(row);
}

function buildNonZeroKeepAliveWavUrl() {
  const sampleRate = 8000;
  const seconds = 2;
  const numSamples = sampleRate * seconds;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  for (let i = 0; i < numSamples; i++) {
    const sample = i % 2 === 0 ? 3 : -3;
    view.setInt16(44 + i * 2, sample, true);
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  return URL.createObjectURL(blob);
}

async function enableBackgroundKeepAlive() {
  if (!chkBackgroundMode.checked) return;

  audioPlayer.ensureContext();

  if (
    navigator.locks &&
    typeof navigator.locks.request === 'function' &&
    !webLockRelease
  ) {
    navigator.locks
      .request('gemini_live_translator_active_lock', () => {
        return new Promise((resolve) => {
          webLockRelease = resolve;
        });
      })
      .catch(() => {});
  }

  if ('wakeLock' in navigator && document.visibilityState === 'visible') {
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (!isRecording) {
        await sentinel.release().catch(() => {});
      } else {
        wakeLockSentinel = sentinel;
      }
    } catch {}
  }

  if (!isRecording) return;

  if (bgKeepAliveAudio) {
    if (!bgKeepAliveAudio.src) {
      bgKeepAliveAudio.src = buildNonZeroKeepAliveWavUrl();
    }
    bgKeepAliveAudio.volume = 0.02;
    try {
      await bgKeepAliveAudio.play();
    } catch {}
  }

  if (!isRecording) {
    if (bgKeepAliveAudio) bgKeepAliveAudio.pause();
    return;
  }

  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'Đang Phiên Dịch Việt → Anh',
      artist: 'Gemini Live (Chạy nền khi tắt màn hình)',
      album: 'Gemini Live Translator',
    });
    navigator.mediaSession.playbackState = 'playing';
    navigator.mediaSession.setActionHandler('pause', () => {
      if (isRecording) stopLiveSession();
    });
    navigator.mediaSession.setActionHandler('play', () => {
      if (!isRecording) startLiveSession();
    });
  }

  if (watchdogInterval) clearInterval(watchdogInterval);
  watchdogInterval = setInterval(async () => {
    if (!isRecording) return;

    if (micContext && micContext.state === 'suspended') {
      micContext.resume().catch(() => {});
    }
    if (audioPlayer.getState() === 'suspended') {
      audioPlayer.getContext()?.resume().catch(() => {});
    }
    if (
      bgKeepAliveAudio &&
      bgKeepAliveAudio.paused &&
      chkBackgroundMode.checked
    ) {
      bgKeepAliveAudio.play().catch(() => {});
    }
    if (
      !liveClientSession &&
      !isReconnecting &&
      !isStarting &&
      !lastConnectFailureFatal
    ) {
      isReconnecting = true;
      try {
        setStatus('idle', 'Đang tự kết nối lại...');
        const session = await connectDirectGeminiLive();
        if (adoptOrCloseLiveSession(session) && isRecording) {
          setStatus('active', 'Đang nghe');
        }
      } catch (err) {
        await handleFatalLiveConnectError(err, 'Kết nối phiên bị từ chối');
      } finally {
        isReconnecting = false;
        drainPendingReconnects();
      }
    }
  }, 2000);
}

document.addEventListener('visibilitychange', async () => {
  if (!isRecording || !chkBackgroundMode.checked) return;

  if (document.visibilityState === 'visible' && 'wakeLock' in navigator) {
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
    } catch {}
  }
  if (micContext?.state === 'suspended') micContext.resume().catch(() => {});
  if (audioPlayer.getState() === 'suspended') {
    audioPlayer.getContext()?.resume().catch(() => {});
  }
  if (bgKeepAliveAudio?.paused) bgKeepAliveAudio.play().catch(() => {});
});

function stripSsmlTags(text = '') {
  return stripLiveControlTokens(text);
}

async function performProactiveGoAwayReconnect() {
  if (!pendingGoAwayReconnect || isReconnecting || isStarting || !isRecording) {
    return;
  }
  if (turnManager.isModelGenerating()) {
    return;
  }
  pendingGoAwayReconnect = false;
  isReconnecting = true;
  try {
    setStatus('active', 'Đang làm mới kết nối phiên...');
    const session = await connectDirectGeminiLive();
    if (adoptOrCloseLiveSession(session) && isRecording) {
      setStatus('active', 'Đang nghe');
    }
  } catch (err) {
    const handledFatal = await handleFatalLiveConnectError(
      err,
      'Lỗi tự làm mới kết nối'
    );
    if (!handledFatal && (isRecording || isStarting)) {
      setStatus('error', err?.message || 'Lỗi tự làm mới kết nối');
    }
  } finally {
    isReconnecting = false;
    drainPendingReconnects();
  }
}

function scheduleProactiveGoAwayReconnect() {
  pendingGoAwayReconnect = true;
  if (goAwayReconnectTimer) {
    clearTimeout(goAwayReconnectTimer);
    goAwayReconnectTimer = null;
  }
  if (!turnManager.isModelGenerating() && !isReconnecting && isRecording) {
    goAwayReconnectTimer = setTimeout(() => {
      goAwayReconnectTimer = null;
      performProactiveGoAwayReconnect();
    }, 200);
  }
}

export function handleServerResponse(response, sessionMeta = null) {
  const boundSession =
    typeof sessionMeta?.getSession === 'function'
      ? sessionMeta.getSession()
      : sessionMeta?.session ?? null;
  const hasSessionBinding =
    typeof sessionMeta?.getSession === 'function' ||
    Boolean(sessionMeta && 'session' in sessionMeta);
  const isStaleAttempt =
    typeof sessionMeta?.attemptId === 'number' &&
    sessionMeta.attemptId !== activeLiveAttemptId;
  const isInactiveOrSuperseded =
    (!isRecording && !isStarting) ||
    isStaleAttempt ||
    (hasSessionBinding &&
      (!boundSession ||
        (liveClientSession && liveClientSession !== boundSession)));

  if (response?.sessionResumptionUpdate) {
    const upd = response.sessionResumptionUpdate;
    if (!isInactiveOrSuperseded && upd.resumable && upd.newHandle) {
      const resolvedModel =
        sessionMeta?.model || appliedLiveModel || modelSelect?.value || '';
      const resolvedContextSig =
        sessionMeta?.contextSig || appliedLiveContextSig || '';
      if (resolvedModel && resolvedContextSig) {
        sessionResumptionHandle = upd.newHandle;
        sessionResumptionModel = resolvedModel;
        sessionResumptionContextSig = resolvedContextSig;
      }
    }
  }
  if (
    response?.goAway &&
    !isStaleAttempt &&
    !(
      hasSessionBinding &&
      boundSession &&
      liveClientSession &&
      liveClientSession !== boundSession
    )
  ) {
    scheduleProactiveGoAwayReconnect();
  }

  if (isInactiveOrSuperseded) return;

  const content = response?.serverContent;
  if (!content) return;

  if (suppressClearedTurnOutput) {
    const normStatus = String(content.interactionStatus || '').toUpperCase();
    if (content.turnComplete === true && normStatus === 'IN_PROGRESS') {
      suppressClearedTurnSawInProgress = true;
    }
    const isFinalClearBoundary =
      content.interrupted === true ||
      (content.turnComplete === true && normStatus !== 'IN_PROGRESS') ||
      (suppressClearedTurnSawInProgress && normStatus === 'IDLE');

    if (content.inputTranscription?.text && turnManager.getActiveInputTurn()) {
      const rawVn = stripSsmlTags(content.inputTranscription.text);
      if (rawVn) {
        turnManager.appendVnDelta(rawVn, {
          cleanFn: cleanClientFillers,
          filterFillers: chkFilterFillers.checked,
        });
      }
    }

    if (isFinalClearBoundary) {
      resetClearedTurnSuppression();
    }
    return;
  }

  if (content.inputTranscription?.text) {
    const rawVn = stripSsmlTags(content.inputTranscription.text);
    if (rawVn) {
      turnManager.appendVnDelta(rawVn, {
        cleanFn: cleanClientFillers,
        filterFillers: chkFilterFillers.checked,
      });
    }
  }

  if (content.modelTurn?.parts) {
    for (const part of content.modelTurn.parts) {
      if (part.inlineData?.data) {
        const turn = turnManager.onAudioChunk(null);
        const enTurnObj = ensureEnTurnForTurn(turn, turn.enText || '');
        if (enTurnObj) {
          enTurnObj.audioCompleted = false;
          enTurnObj.lastAudioAtMs = performance.now();
        }
        audioPlayer.enqueuePcm24k(turn.id, part.inlineData.data);
        const timing = audioPlayer.getTurnTiming(turn.id);
        if (timing) {
          turnManager.setTurnAudioWindow(turn.id, timing);
          if (enTurnObj) {
            enTurnObj.audioStartTime = timing.audioStartTime;
            enTurnObj.audioEndTime = timing.audioEndTime;
          }
        }
        syncRollingIndicators();
        ensurePlaybackSyncLoop();
      }
      if (part.text && !part.thought && !content.outputTranscription) {
        const cleanEn = stripSsmlTags(part.text);
        if (cleanEn) {
          turnManager.appendEnDelta(cleanEn);
        }
      }
    }
  }

  if (content.outputTranscription?.text) {
    const cleanOut = stripSsmlTags(content.outputTranscription.text);
    if (cleanOut) {
      turnManager.appendEnDelta(cleanOut);
    }
  }

  if (content.interrupted === true) {
    turnManager.handleServerTurnStatus({ interrupted: true });
  }

  if (content.turnComplete === true || content.interactionStatus) {
    const statusResult = turnManager.handleServerTurnStatus({
      turnComplete: content.turnComplete === true,
      interactionStatus: content.interactionStatus || null,
    });
    if (
      statusResult?.completed &&
      pendingGoAwayReconnect &&
      !isReconnecting &&
      isRecording
    ) {
      performProactiveGoAwayReconnect();
    }
  }
}

async function connectDirectGeminiLive() {
  closeActiveLiveClientSession();
  lastConnectFailureFatal = false;
  const attemptId = ++liveConnectAttemptSeq;
  activeLiveAttemptId = attemptId;
  const isAttemptActive = () =>
    activeLiveAttemptId === attemptId && (isRecording || isStarting);

  try {
    const model = modelSelect.value;
    const profileId = activeProfileId || 'default';
    const normalizedContext = normalizeSalesContext(activeSalesContext);
    const contextSig = getSalesContextSignature(normalizedContext);
    const cacheKey = getPrefetchTokenCacheKey();
    const isTranslateModel = model.includes('translate');
    const isExtendedThinkingModel = model.includes('extended-thinking');

    let tokenData;
    try {
      tokenData = await tokenPrefetcher.consume({
        profileId,
        model,
        salesContext: normalizedContext,
        contextSig,
        key: cacheKey,
      });
    } catch (tokenErr) {
      if (!isAttemptActive()) {
        if (activeLiveAttemptId === attemptId) {
          activeLiveAttemptId = 0;
        }
        return null;
      }
      if (tokenErr?.fatal) {
        lastConnectFailureFatal = true;
      }
      throw tokenErr;
    }

    if (!isAttemptActive()) {
      if (activeLiveAttemptId === attemptId) {
        activeLiveAttemptId = 0;
      }
      return null;
    }

    const canResume = Boolean(
      sessionResumptionHandle &&
        sessionResumptionModel === model &&
        sessionResumptionContextSig === contextSig
    );
    const activeHandle = canResume ? sessionResumptionHandle : null;
    if (!canResume) {
      sessionResumptionHandle = null;
    }

    const boundModel = model;
    const boundContextSig = contextSig;
    let sessionRef = null;
    let currentSubAttempt = 1;
    const sessionMeta = {
      attemptId,
      getSession: () => sessionRef,
      model: boundModel,
      contextSig: boundContextSig,
    };
    const createConnectCallbacks = (subAttempt) => {
      const isOwnedByAttempt = () =>
        activeLiveAttemptId === attemptId &&
        currentSubAttempt === subAttempt &&
        (isRecording || isStarting) &&
        (!sessionRef || !liveClientSession || liveClientSession === sessionRef);

      return {
        onopen: () => {
          if (isOwnedByAttempt() && micStream) {
            setStatus('active', 'Đã kết nối');
          }
        },
        onmessage: (response) => {
          if (subAttempt !== currentSubAttempt) return;
          handleServerResponse(response, sessionMeta);
        },
        onerror: (err) => {
          if (!isOwnedByAttempt()) return;
          setStatus('error', err?.message || 'Lỗi kết nối phiên dịch');
        },
        onclose: () => {
          if (subAttempt !== currentSubAttempt || !sessionRef) {
            return;
          }
          if (
            liveClientSession === sessionRef ||
            (!liveClientSession && activeLiveAttemptId === attemptId)
          ) {
            resetClearedTurnSuppression();
            liveClientSession = null;
            appliedLiveModel = '';
            appliedLiveContextSig = '';
            if (activeLiveAttemptId === attemptId) {
              activeLiveAttemptId = 0;
            }
            turnManager.resetActiveTurns();
            if (!isRecording && !isStarting) {
              setStatus('idle', 'Đã ngắt kết nối');
            }
          }
        },
      };
    };

    const connectWithTokenData = async (tokInfo) => {
      const {
        token,
        systemInstruction,
        voiceName,
        voiceGender,
        customVocabulary: serverVocabulary,
      } = tokInfo || {};

      if (!token) {
        throw new Error('Không nhận được Ephemeral Token từ Server');
      }

      const activeProfile = getActiveProfile();
      const resolvedVoiceName =
        voiceName ||
        ((voiceGender || activeProfile.voiceGender) === 'female' ? 'Kore' : 'Puck');

      const ai = new GoogleGenAI({
        apiKey: token,
        vertexai: false,
        httpOptions: { apiVersion: 'v1beta' },
      });

      const speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: resolvedVoiceName,
          },
        },
      };

      const realtimeInputConfig = {
        activityHandling: 'NO_INTERRUPTION',
      };

      const matchesCachedContext =
        tokInfo.model === model && tokInfo.contextSig === contextSig;
      const resolvedSystemInstruction =
        isTranslateModel && conversationHistory.length > 0
          ? buildSalesSystemInstruction(normalizedContext, {
              model,
              isTranslatePreview: true,
              mode: 'live',
              recentHistory: conversationHistory,
            })
          : matchesCachedContext && systemInstruction
            ? systemInstruction
            : buildSalesSystemInstruction(normalizedContext, {
                model,
                isTranslatePreview: isTranslateModel,
                mode: 'live',
              });

      const customVocabulary =
        matchesCachedContext &&
        Array.isArray(serverVocabulary) &&
        serverVocabulary.length > 0
          ? serverVocabulary.slice(0, 100)
          : extractCustomVocabulary(normalizedContext, 100);

      const buildLiveConfig = ({
        includeVocabulary = true,
        includeResumption = true,
        includeThinking = isExtendedThinkingModel,
      } = {}) =>
        buildLiveConnectConfig({
          model,
          responseModalities: [Modality.AUDIO],
          speechConfig,
          realtimeInputConfig,
          systemInstructionText: resolvedSystemInstruction,
          customVocabulary,
          activeHandle,
          includeVocabulary,
          includeResumption,
          includeThinking,
        });

      if (!isAttemptActive()) {
        if (activeLiveAttemptId === attemptId) {
          activeLiveAttemptId = 0;
        }
        return null;
      }

      currentSubAttempt += 1;
      const primarySubAttempt = currentSubAttempt;
      try {
        return await ai.live.connect({
          model,
          config: buildLiveConfig({
            includeVocabulary: true,
            includeResumption: !isTranslateModel || Boolean(activeHandle),
            includeThinking: isExtendedThinkingModel,
          }),
          callbacks: createConnectCallbacks(primarySubAttempt),
        });
      } catch (connectErr) {
        if (!isAttemptActive()) {
          if (activeLiveAttemptId === attemptId) {
            activeLiveAttemptId = 0;
          }
          return null;
        }
        const msgLower = String(connectErr?.message || '').toLowerCase();
        const isThinkingSpecifiedErr =
          msgLower.includes('thinking') && msgLower.includes('must be specified');
        const isRetryableConfigErr =
          msgLower.includes('invalid') ||
          msgLower.includes('unsupported') ||
          msgLower.includes('vocabulary') ||
          msgLower.includes('resumption') ||
          msgLower.includes('compression') ||
          msgLower.includes('argument') ||
          msgLower.includes('thinking');
        if (isRetryableConfigErr) {
          const keepThinking =
            isExtendedThinkingModel &&
            (isThinkingSpecifiedErr || !msgLower.includes('thinking'));
          currentSubAttempt += 1;
          const fallbackSubAttempt = currentSubAttempt;
          try {
            return await ai.live.connect({
              model,
              config: buildLiveConfig({
                includeVocabulary: false,
                includeResumption: false,
                includeThinking: keepThinking,
              }),
              callbacks: createConnectCallbacks(fallbackSubAttempt),
            });
          } catch (retryErr) {
            if (!isAttemptActive()) {
              if (activeLiveAttemptId === attemptId) {
                activeLiveAttemptId = 0;
              }
              return null;
            }
            const retryMsg = String(retryErr?.message || '').toLowerCase();
            if (
              retryMsg.includes('1007') ||
              retryMsg.includes('1008') ||
              retryMsg.includes('api key') ||
              retryMsg.includes('permission') ||
              retryMsg.includes('unauthorized') ||
              retryMsg.includes('forbidden') ||
              retryMsg.includes('unsupported')
            ) {
              retryErr.fatal = true;
              lastConnectFailureFatal = true;
            }
            throw retryErr;
          }
        }
        if (
          msgLower.includes('1007') ||
          msgLower.includes('1008') ||
          msgLower.includes('api key') ||
          msgLower.includes('permission') ||
          msgLower.includes('unauthorized') ||
          msgLower.includes('forbidden')
        ) {
          connectErr.fatal = true;
          lastConnectFailureFatal = true;
        }
        throw connectErr;
      }
    };

    let session;
    try {
      session = await connectWithTokenData(tokenData);
    } catch (firstErr) {
      if (tokenData.fromCache && isAttemptActive()) {
        tokenPrefetcher.invalidate();
        lastConnectFailureFatal = false;
        const freshTokenData = await tokenPrefetcher.consume({
          profileId,
          model,
          salesContext: normalizedContext,
          contextSig,
          key: cacheKey,
        });
        session = await connectWithTokenData(freshTokenData);
      } else {
        throw firstErr;
      }
    }

    if (!session || !isAttemptActive()) {
      if (activeLiveAttemptId === attemptId) {
        activeLiveAttemptId = 0;
      }
      try {
        session?.close();
      } catch {}
      if (!isRecording && !isStarting) {
        setStatus('idle', 'Đã dừng');
      }
      return null;
    }

    sessionRef = session;
    appliedLiveModel = boundModel;
    appliedLiveContextSig = boundContextSig;
    lastConnectFailureFatal = false;
    sessionAttemptIds.set(session, attemptId);

    if (!isTranslateModel && !activeHandle && conversationHistory.length > 0) {
      const historyTurns = formatHistoryForClientContent(conversationHistory, 8);
      if (historyTurns.length > 0) {
        try {
          session.sendClientContent({
            turns: historyTurns,
            turnComplete: false,
          });
        } catch {}
      }
    }

    if (!isAttemptActive()) {
      if (activeLiveAttemptId === attemptId) {
        activeLiveAttemptId = 0;
      }
      try {
        session.close();
      } catch {}
      if (!isRecording && !isStarting) {
        setStatus('idle', 'Đã dừng');
      }
      return null;
    }

    if (micStream) {
      setStatus('active', 'Đã kết nối');
    }
    return session;
  } catch (err) {
    const stillOwned = isAttemptActive();
    if (activeLiveAttemptId === attemptId) {
      activeLiveAttemptId = 0;
      appliedLiveModel = '';
      appliedLiveContextSig = '';
    }
    if (!stillOwned) {
      return null;
    }
    throw err;
  }
}

async function startLiveSession() {
  if (isStarting || isRecording) return;
  flushPendingSalesContextDraft({ prefetchIfIdle: false });
  const activeProfile = getActiveProfile();
  if (doesProfileNeedPinUnlock(activeProfile)) {
    openUnlockConfirm(activeProfile.id, {
      onUnlocked: () => {
        startLiveSession();
      },
    });
    showFeedback(
      `Vui lòng nhập mã PIN để mở khóa hồ sơ "${activeProfile.name}" trên thiết bị này.`
    );
    return;
  }

  isStarting = true;
  resetClearedTurnSuppression();
  void audioPlayer.unlockFromGesture();
  lastConnectFailureFatal = false;
  pendingModelSwitchReconnect = false;
  pendingContextReconnect = false;
  pendingGoAwayReconnect = false;
  if (goAwayReconnectTimer) {
    clearTimeout(goAwayReconnectTimer);
    goAwayReconnectTimer = null;
  }
  let pendingUnlockAfterStartFailure = null;
  let startupAborted = false;
  const abortStartup = () => {
    if (startupAborted) return;
    startupAborted = true;
    liveConnectAttemptSeq += 1;
    activeLiveAttemptId = 0;
    clearPreOpenAudioQueue();
  };
  clearPreOpenAudioQueue();
  closeAddDrawer(false);
  closeDeleteConfirm(false);
  closeUnlockConfirm(false);
  renderProfileBar();
  btnToggleMic.disabled = true;
  btnToggleMic.setAttribute('aria-busy', 'true');
  micBtnLabel.textContent = 'Đang nối…';
  try {
    setStatus('idle', 'Đang xin quyền micro & kết nối...');

    const setupMicAudioPipeline = async (stream) => {
      if (!stream || startupAborted || (!isStarting && !isRecording)) {
        try {
          stream?.getTracks?.().forEach((t) => t.stop());
        } catch {}
        return null;
      }
      micStream = stream;
      const ctx = new (window.AudioContext || window.webkitAudioContext)({
        sampleRate: 16000,
      });
      micContext = ctx;
      await ctx.audioWorklet.addModule('/audio-worklet.js');
      if (
        startupAborted ||
        (!isStarting && !isRecording) ||
        micContext !== ctx
      ) {
        try {
          stream.getTracks().forEach((t) => t.stop());
        } catch {}
        if (micStream === stream) micStream = null;
        if (micContext === ctx) micContext = null;
        await ctx.close().catch(() => {});
        return null;
      }

      const source = ctx.createMediaStreamSource(stream);

      const highPass = ctx.createBiquadFilter();
      highPass.type = 'highpass';
      highPass.frequency.value = 60;

      const node = new AudioWorkletNode(ctx, 'pcm-noise-gate-processor');
      workletNode = node;
      node.port.postMessage({
        noiseThreshold: parseFloat(noiseGateSlider.value) || 0.003,
        speakerPlaying: audioPlayer.isAudioOutputActive(),
      });

      node.port.onmessage = (event) => {
        const data = event.data;
        if (data.type === 'pcm_chunk' || data.type === 'speech_start') {
          setInputLevel(data.rms);
        }
        if (data.type === 'speech_end' || data.type === 'speech_cancel') {
          setInputLevel(0);
        }
        const isBufferingPreOpen =
          !liveClientSession && isStarting && !startupAborted;
        if (!liveClientSession && !isBufferingPreOpen) return;

        if (data.type === 'speech_start') {
          turnManager.startInputTurn({ source: 'voice' });
          vnStatusTag.textContent = isSpeakerPlaying()
            ? 'Đang nghe câu tiếp'
            : 'Đang nghe...';
          syncRollingIndicators();
        } else if (data.type === 'speech_cancel') {
          turnManager.cancelInputTurn();
          vnStatusTag.textContent = isRecording ? 'Đang nghe' : 'Tiếng Việt';
          syncRollingIndicators();
        } else if (data.type === 'pcm_chunk') {
          if (!turnManager.getActiveInputTurn()) {
            turnManager.startInputTurn({ source: 'voice' });
          }
          const encoded = arrayBufferToBase64(data.pcm16);
          if (isBufferingPreOpen) {
            if (preOpenAudioQueue.length >= MAX_PRE_OPEN_AUDIO_FRAMES) {
              preOpenAudioQueue.shift();
            }
            preOpenAudioQueue.push({ kind: 'audio', data: encoded });
            return;
          }
          try {
            liveClientSession.sendRealtimeInput({
              audio: {
                data: encoded,
                mimeType: 'audio/pcm;rate=16000',
              },
            });
          } catch {}
        } else if (data.type === 'speech_end') {
          turnManager.endInputTurn();
          if (isBufferingPreOpen) {
            if (preOpenAudioQueue.length >= MAX_PRE_OPEN_AUDIO_FRAMES) {
              preOpenAudioQueue.shift();
            }
            preOpenAudioQueue.push({ kind: 'audioStreamEnd', data: true });
            syncRollingIndicators();
            return;
          }
          try {
            liveClientSession.sendRealtimeInput({
              audioStreamEnd: true,
            });
          } catch {}
          syncRollingIndicators();
        }
      };

      source.connect(highPass);
      highPass.connect(node);
      return node;
    };

    const mediaTask = (async () => {
      const stream = await acquireMediaWithTimeout({
        getUserMedia: navigator.mediaDevices?.getUserMedia
          ? (c) => navigator.mediaDevices.getUserMedia(c)
          : null,
        constraints: {
          audio: {
            channelCount: 1,
            sampleRate: 16000,
            noiseSuppression: true,
            echoCancellation: true,
            autoGainControl: true,
          },
        },
        timeoutMs: 8000,
        isCancelled: () => startupAborted || (!isStarting && !isRecording),
      });
      const node = await setupMicAudioPipeline(stream);
      return node ? stream : null;
    })();

    const connectTask = connectDirectGeminiLive().then((session) => {
      if (startupAborted || (!isStarting && !isRecording)) {
        if (session) {
          try {
            session.close();
          } catch {}
        }
        return null;
      }
      const adopted = adoptOrCloseLiveSession(session);
      if (adopted) {
        flushPreOpenAudioQueue(adopted);
      }
      return adopted;
    });

    mediaTask.catch(() => {});
    connectTask.catch(() => {});

    const [acquiredStream, session] = await Promise.all([
      mediaTask,
      connectTask,
    ]);
    if (startupAborted || !acquiredStream || !session) {
      abortStartup();
      await stopLiveSession();
      return;
    }

    isRecording = true;
    btnToggleMic.classList.add('recording');
    micBtnLabel.textContent = 'Dừng mic';
    btnToggleMic.setAttribute('aria-pressed', 'true');
    setStatus('active', 'Đang nghe');
    syncRollingIndicators();
    void enableBackgroundKeepAlive();
  } catch (err) {
    abortStartup();
    isStarting = false;
    await stopLiveSession();
    const msg = err?.message || 'Không thể bật mic. Hãy kiểm tra quyền truy cập.';
    setStatus('error', msg);
    if (err?.requiresUnlock) {
      pendingUnlockAfterStartFailure = {
        profileId: err.profileId || activeProfileId || 'default',
        message: msg,
      };
    }
  } finally {
    isStarting = false;
    btnToggleMic.disabled = false;
    btnToggleMic.setAttribute('aria-busy', 'false');
    if (!isRecording) {
      micBtnLabel.textContent = 'Bật mic';
    }
    renderProfileBar();
    if (pendingUnlockAfterStartFailure) {
      openUnlockConfirm(pendingUnlockAfterStartFailure.profileId, {
        onUnlocked: () => {
          startLiveSession();
        },
      });
      showFeedback(pendingUnlockAfterStartFailure.message);
    }
    drainPendingReconnects();
  }
}

async function stopLiveSession() {
  isRecording = false;
  isStarting = false;
  resetClearedTurnSuppression();
  liveConnectAttemptSeq += 1;
  activeLiveAttemptId = 0;
  appliedLiveModel = '';
  appliedLiveContextSig = '';
  pendingModelSwitchReconnect = false;
  pendingContextReconnect = false;
  pendingGoAwayReconnect = false;
  clearPreOpenAudioQueue();
  if (goAwayReconnectTimer) {
    clearTimeout(goAwayReconnectTimer);
    goAwayReconnectTimer = null;
  }
  stopPlaybackSyncLoop();
  btnToggleMic.setAttribute('aria-pressed', 'false');
  setInputLevel(0);
  btnToggleMic.classList.remove('recording');
  micBtnLabel.textContent = 'Bật mic';
  setStatus('idle', 'Đã dừng');
  vnStatusTag.textContent = 'Tiếng Việt';

  if (watchdogInterval) {
    clearInterval(watchdogInterval);
    watchdogInterval = null;
  }
  if (webLockRelease) {
    webLockRelease();
    webLockRelease = null;
  }
  if (workletNode) {
    workletNode.disconnect();
    workletNode = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (micContext) {
    await micContext.close().catch(() => {});
    micContext = null;
  }
  if (wakeLockSentinel) {
    await wakeLockSentinel.release().catch(() => {});
    wakeLockSentinel = null;
  }
  if (bgKeepAliveAudio) {
    bgKeepAliveAudio.pause();
  }
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'paused';
  }
  closeActiveLiveClientSession();
  audioPlayer.clear();
  for (const turn of enTurns) {
    if (turn.manualState && turn.manualState !== 'played') {
      turn.manualState = null;
    }
    turn.turnCompleted = true;
    turn.audioCompleted = true;
    if (!turn.completedAtMs) {
      turn.completedAtMs = performance.now();
    }
    if (turn.vnItem) {
      setVnUtteranceState(turn.vnItem, 'translated');
    }
    applyEnTurnState(turn, 'played');
  }
  showPendingVnBuffer('');
  syncRollingIndicators();
  stopPlaybackSyncLoop();
  renderProfileBar();
}

btnToggleMic.addEventListener('click', () => {
  if (isRecording) {
    stopLiveSession();
  } else {
    void audioPlayer.unlockFromGesture();
    startLiveSession();
  }
});

speedSlider.addEventListener('input', () => {
  playbackSpeed = parseFloat(speedSlider.value) || 1.2;
  speedValueLabel.textContent = `${playbackSpeed.toFixed(2)}×`;
  speedSlider.setAttribute('aria-valuetext', `${playbackSpeed.toFixed(2)} lần`);
  audioPlayer.setSpeed(playbackSpeed);
  syncRollingIndicators();
});

noiseGateSlider.addEventListener('input', () => {
  const val = parseFloat(noiseGateSlider.value) || 0.003;
  noiseGateValueLabel.textContent = val.toFixed(3);
  if (workletNode) {
    workletNode.port.postMessage({ noiseThreshold: val });
  }
});

async function reconnectForModelChange() {
  if (isReconnecting || isStarting) {
    pendingModelSwitchReconnect = true;
    return;
  }
  if (!liveClientSession && !isRecording) return;
  isReconnecting = true;
  try {
    do {
      pendingModelSwitchReconnect = false;
      pendingContextReconnect = false;
      setStatus('idle', 'Đang chuyển mô hình...');
      const session = await connectDirectGeminiLive();
      if (!adoptOrCloseLiveSession(session)) {
        return;
      }
      if (isRecording) {
        setStatus('active', 'Đang nghe');
      }
    } while (
      (pendingModelSwitchReconnect || pendingContextReconnect) &&
      isRecording
    );
  } catch (err) {
    const handledFatal = await handleFatalLiveConnectError(
      err,
      'Không thể chuyển mô hình'
    );
    if (!handledFatal && (isRecording || isStarting)) {
      setStatus('error', err?.message || 'Không thể chuyển mô hình');
    }
  } finally {
    isReconnecting = false;
    drainPendingReconnects();
  }
}

modelSelect.addEventListener('change', async () => {
  invalidateSessionResumption();
  tokenPrefetcher.invalidate();
  if (!liveClientSession && !isReconnecting && !isRecording && !isStarting) {
    maybePrefetchEphemeralToken();
    return;
  }
  await reconnectForModelChange();
});

btnClearHistory.addEventListener('click', () => {
  const activeOutputTurn = turnManager.getActiveOutputTurn();
  const hasInFlightLiveTurn = Boolean(
    liveClientSession &&
      (turnManager.isModelGenerating() ||
        enTurns.some((t) => !t.turnCompleted) ||
        turnManager
          .getTurns()
          .some(
            (t) =>
              t.status === 'awaiting_translation' ||
              t.status === 'generating' ||
              t.status === 'thinking'
          ))
  );
  const hadSawInProgress = Boolean(activeOutputTurn?.sawTurnCompleteInProgress);

  quickTextGeneration += 1;
  quickTextQueue.length = 0;
  activeQuickTextVnItem = null;
  const inFlightController = activeQuickTextAbortController;
  activeQuickTextAbortController = null;
  try {
    inFlightController?.abort();
  } catch {}
  audioPlayer.clear();
  turnManager.clear({ keepHistory: false });
  resetClearedTurnSuppression();
  if (hasInFlightLiveTurn) {
    suppressClearedTurnOutput = true;
    suppressClearedTurnSawInProgress = hadSawInProgress;
    suppressClearedTurnTimer = setTimeout(() => {
      resetClearedTurnSuppression();
    }, 6000);
  }
  invalidateSessionResumption();
  conversationHistory.length = 0;
  vnTranscriptBox.innerHTML =
    '<p class="empty-hint">Bật mic.<br />Nói điều bạn muốn.</p>';
  enTranscriptBox.innerHTML =
    '<p class="empty-hint">Your words,<br />in English.</p>';
  latencyList.innerHTML =
    '<p class="empty-hint">Có bản dịch đầu tiên, độ trễ sẽ hiển thị ở đây.</p>';
  enTurns.length = 0;
  showPendingVnBuffer('');
  btnCopyTranslation.disabled = true;
  vnStatusTag.textContent = 'Tiếng Việt';
  enStatusTag.textContent =
    'Câu tiếp theo được thu ngay cả khi bản dịch đang phát.';
  latencyHistory.length = 0;
  turnCounter = 0;
  quickTextDisplaySeq = 0;
  avgLatencyLabel.textContent = 'TB: -- ms';
  syncRollingIndicators();
});

async function drainQuickTextQueue() {
  if (isDrainingQuickTextQueue) return;
  isDrainingQuickTextQueue = true;
  if (quickTextSubmitBtn) {
    quickTextSubmitBtn.setAttribute('aria-busy', 'true');
  }

  try {
    while (quickTextQueue.length > 0) {
      const item = quickTextQueue.shift();
      if (!item || item.generation !== quickTextGeneration) {
        continue;
      }

      activeQuickTextVnItem = item.vnItem;
      activeQuickTextAbortController =
        typeof AbortController === 'function' ? new AbortController() : null;
      enStatusTag.textContent = 'Đang dịch văn bản...';
      const startedAt = performance.now();

      try {
        const res = await fetch('/api/translate', {
          method: 'POST',
          credentials: 'same-origin',
          signal: activeQuickTextAbortController?.signal,
          headers: {
            'Content-Type': 'application/json',
            'X-GLT-Client': 'web',
          },
          body: JSON.stringify({
            text: item.raw,
            profileId: item.profileId,
            salesContext: item.salesContext,
            history: conversationHistory.slice(-8),
            filterFillers: item.filterFillers,
            requireUnlock: true,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (item.generation !== quickTextGeneration) {
          continue;
        }

        if (!res.ok) {
          if (res.status === 403 && data?.requiresUnlock) {
            quickTextQueue.unshift(item);
            activeQuickTextVnItem = null;
            setVnUtteranceState(item.vnItem, 'translating');
            enStatusTag.textContent = 'Cần mở khóa hồ sơ (PIN)';
            const target = profilesList.find((p) => p.id === item.profileId);
            if (target) target.isUnlocked = false;
            tokenPrefetcher.invalidate();
            const activeProfile =
              profilesList.find((p) => p.id === item.profileId) ||
              getActiveProfile();
            openUnlockConfirm(item.profileId, {
              onUnlocked: () => {
                if (quickTextQueue.length > 0) {
                  void drainQuickTextQueue();
                }
              },
            });
            showFeedback(
              data.error ||
                `Vui lòng nhập mã PIN để mở khóa hồ sơ "${activeProfile.name}".`
            );
            break;
          }
          throw new Error(data.error || `HTTP ${res.status}`);
        }

        if (data.filteredOut || !data.translation) {
          setVnUtteranceState(item.vnItem, 'translated');
          if (!isRecording && connectionBadge?.dataset?.state === 'error') {
            setStatus('idle', 'Sẵn sàng');
          }
          vnStatusTag.textContent = `Đã lọc từ đệm: "${item.raw}"`;
          enStatusTag.textContent =
            'Câu tiếp theo được thu ngay cả khi bản dịch đang phát.';
          continue;
        }

        const totalMs = performance.now() - startedAt;
        const finalVn = data.vnText || item.cleaned;
        const translation = data.translation;
        activeQuickTextVnItem = null;
        setVnUtteranceState(item.vnItem, 'translated');
        if (!isRecording && connectionBadge?.dataset?.state === 'error') {
          setStatus('idle', 'Sẵn sàng');
        }

        const extTurn = turnManager.recordExternalTurn({
          vnText: finalVn,
          enText: translation,
          source: 'text',
        });
        const enEl = appendOrUpdateUtterance(
          enTranscriptBox,
          null,
          translation,
          'Text',
          true,
          'played'
        );
        enEl.dataset.turnId = String(extTurn.id);
        item.vnItem.dataset.turnId = String(extTurn.id);
        enTurns.push({
          id: extTurn.id,
          element: enEl,
          rawText: translation,
          audioStartTime: null,
          audioEndTime: 0,
          turnCompleted: true,
          completedAtMs: performance.now() - 1000,
          manualState: 'played',
          state: 'played',
          vnItem: item.vnItem,
        });
        btnCopyTranslation.disabled = false;
        recordConversationTurn(finalVn, translation);
        recordTurnLatency(data.latencyMs || totalMs, totalMs, translation);
        enStatusTag.textContent = `Phản hồi văn bản: ${Math.round(totalMs)} ms`;
        syncRollingIndicators();

        if (
          liveClientSession &&
          !String(modelSelect?.value || '').includes('translate')
        ) {
          const turnContent = formatHistoryForClientContent(
            [{ vn: finalVn, en: translation }],
            1
          );
          if (turnContent.length > 0) {
            try {
              liveClientSession.sendClientContent({
                turns: turnContent,
                turnComplete: false,
              });
            } catch {}
          }
        }
      } catch (err) {
        if (
          err?.name === 'AbortError' ||
          item.generation !== quickTextGeneration
        ) {
          continue;
        }
        setVnUtteranceState(item.vnItem, 'error');
        const msg = err?.message || 'Không thể dịch văn bản lúc này.';
        setStatus('error', msg);
        enStatusTag.textContent = msg;
        showFeedback(msg);
      } finally {
        activeQuickTextAbortController = null;
        activeQuickTextVnItem = null;
      }
    }
  } finally {
    activeQuickTextAbortController = null;
    activeQuickTextVnItem = null;
    isDrainingQuickTextQueue = false;
    if (quickTextSubmitBtn) {
      quickTextSubmitBtn.setAttribute('aria-busy', 'false');
    }
  }
}

quickTextForm.addEventListener('submit', (e) => {
  e.preventDefault();
  void audioPlayer.unlockFromGesture();
  flushPendingSalesContextDraft({ prefetchIfIdle: false });
  const raw = quickTextInput.value.trim();
  if (!raw) return;

  const activeProfile = getActiveProfile();
  if (doesProfileNeedPinUnlock(activeProfile)) {
    openUnlockConfirm(activeProfile.id, {
      onUnlocked: () => {
        if (quickTextQueue.length > 0) {
          void drainQuickTextQueue();
        }
        if (quickTextInput.value.trim()) {
          quickTextForm.requestSubmit();
        }
      },
    });
    showFeedback(
      `Vui lòng nhập mã PIN để mở khóa hồ sơ "${activeProfile.name}" trên thiết bị này.`
    );
    return;
  }

  const filterFillers = chkFilterFillers.checked;
  const cleaned = cleanClientFillers(raw, filterFillers);
  if (!cleaned) {
    quickTextInput.value = '';
    vnStatusTag.textContent = `Đã lọc từ đệm: "${raw}"`;
    return;
  }

  quickTextInput.value = '';
  const nextSeq = Math.max(quickTextDisplaySeq, turnCounter) + 1;
  quickTextDisplaySeq = nextSeq;
  const vnItem = appendOrUpdateUtterance(
    vnTranscriptBox,
    null,
    cleaned,
    `#${nextSeq}`,
    true,
    'translating'
  );
  if (!isDrainingQuickTextQueue) {
    enStatusTag.textContent = 'Đang dịch văn bản...';
  }

  quickTextQueue.push({
    raw,
    cleaned,
    vnItem,
    profileId: activeProfileId || 'default',
    salesContext: normalizeSalesContext(activeSalesContext),
    filterFillers,
    generation: quickTextGeneration,
  });

  void drainQuickTextQueue();
});

function scheduleSalesContextDraftSave() {
  flushPendingSalesContextDraft({ prefetchIfIdle: true });
}

btnDirViToEn?.addEventListener('click', () => {
  btnDirViToEn.setAttribute('aria-pressed', 'true');
  btnDirTwoWay?.setAttribute('aria-pressed', 'false');
  applySalesContextChanges({ reconnectIfActive: true });
});

btnDirTwoWay?.addEventListener('click', () => {
  btnDirViToEn?.setAttribute('aria-pressed', 'false');
  btnDirTwoWay.setAttribute('aria-pressed', 'true');
  applySalesContextChanges({ reconnectIfActive: true });
});

salesRegisterSelect?.addEventListener('change', () => {
  applySalesContextChanges({ reconnectIfActive: true });
});

for (const inputEl of [
  salesCompanyInput,
  salesProductInput,
  salesCustomerNoteInput,
  salesGlossaryInput,
]) {
  inputEl?.addEventListener('input', () => {
    clearTimeout(salesContextSaveTimer);
    salesContextSaveTimer = setTimeout(scheduleSalesContextDraftSave, 180);
  });
}

btnApplySalesContext?.addEventListener('click', async () => {
  clearTimeout(salesContextSaveTimer);
  salesContextSaveTimer = null;
  await applySalesContextChanges({
    reconnectIfActive: true,
    forceReconnect: true,
  });
  showFeedback('Đã áp dụng ngữ cảnh Sale.');
});

btnResetSalesContext?.addEventListener('click', async () => {
  clearTimeout(salesContextSaveTimer);
  salesContextSaveTimer = null;
  const prevSig = getSalesContextSignature(activeSalesContext);
  activeSalesContext = { ...DEFAULT_SALES_CONTEXT };
  const defaultSig = getSalesContextSignature(activeSalesContext);
  saveSalesContextToStorage(activeSalesContext);
  syncSalesContextUi(activeSalesContext);
  const hasActiveOrConnectingSession = Boolean(
    liveClientSession || isReconnecting || isStarting || isRecording
  );
  if (
    prevSig !== defaultSig ||
    (hasActiveOrConnectingSession && defaultSig !== appliedLiveContextSig)
  ) {
    invalidateSessionResumption();
    tokenPrefetcher.invalidate();
    if (isReconnecting || isStarting) {
      pendingContextReconnect = true;
    } else if (liveClientSession || isRecording) {
      await reconnectActiveSession({
        pendingStatusText: 'Đang đặt lại ngữ cảnh phiên...',
        errorFallbackText: 'Không thể đặt lại ngữ cảnh trên phiên đang chạy',
      });
    } else {
      maybePrefetchEphemeralToken();
    }
  }
  showFeedback('Đã đặt lại ngữ cảnh Sale về mặc định.');
});

syncSalesContextUi(activeSalesContext);

async function loadInitialConfig() {
  await loadProfiles();
  try {
    const res = await fetch('/api/config', { credentials: 'same-origin' });
    const cfg = await res.json();
    const active = getActiveProfile();
    const voiceTag =
      active.voiceLabel || (active.voiceGender === 'female' ? 'Nữ' : 'Nam');
    if (!cfg.hasConfiguredKey && active.id === 'default') {
      if (!isStarting && !isRecording && !isReconnecting && !liveClientSession) {
        setStatus('error', 'Chưa cấu hình GEMINI_API_KEY');
      }
    } else if (
      !isStarting &&
      !isRecording &&
      !isReconnecting &&
      !liveClientSession
    ) {
      setStatus(
        'idle',
        active.id === 'default'
          ? 'Sẵn sàng'
          : `Sẵn sàng · Hồ sơ: ${active.name} (${voiceTag})`
      );
      maybePrefetchEphemeralToken();
    }
  } catch {
    if (!isStarting && !isRecording && !isReconnecting && !liveClientSession) {
      setStatus('error', 'Không kết nối được Server');
    }
  }
}

loadInitialConfig();
