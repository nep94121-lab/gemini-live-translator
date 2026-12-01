import { GoogleGenAI } from '@google/genai';
import {
  DEFAULT_SALES_CONTEXT,
  buildSalesSystemInstruction,
  cleanVietnameseFillers,
  formatHistoryForClientContent,
  normalizeSalesContext,
  stripLiveControlTokens,
} from '../public/sales-context.js';
import {
  createProfileStore,
  getOrCreateOwnerSession,
  getUnlockedProfileIds,
  sanitizeSecretFromText,
} from '../profile-store.js';

export const TRANSLATE_PRIMARY_MODEL = 'gemini-3.8-flash';
export const TRANSLATE_FALLBACK_MODELS = [
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite',
];
export const TRANSLATE_MODEL_TIMEOUTS_MS = Object.freeze({
  'gemini-3.8-flash': 3500,
  'gemini-3.6-flash': 3200,
  'gemini-3.5-flash-lite': 6500,
  'gemini-3-flash-preview': 8000,
  'gemini-3.1-flash-lite': 8500,
});
export const DEFAULT_MODEL_COOLDOWN_MS = 60_000;

const modelCooldownUntil = new Map();
const modelDailyBlockedUntil = new Map();
const scopedDailyBlockedMaps = new WeakMap();

function getDailyBlockedMap(activeCooldownMap) {
  if (activeCooldownMap === modelCooldownUntil) {
    return modelDailyBlockedUntil;
  }
  let map = scopedDailyBlockedMaps.get(activeCooldownMap);
  if (!map) {
    map = new Map();
    scopedDailyBlockedMaps.set(activeCooldownMap, map);
  }
  return map;
}

export function clearTranslateCooldowns() {
  modelCooldownUntil.clear();
  modelDailyBlockedUntil.clear();
}

export function getTranslateTimeoutMs(model) {
  return TRANSLATE_MODEL_TIMEOUTS_MS[model] || 8000;
}

function getModelThinkingConfig(model) {
  if (model.startsWith('gemini-3.8')) {
    return { thinkingConfig: { thinkingLevel: 'low' } };
  }
  if (
    model === 'gemini-3-flash-preview' ||
    model === 'gemini-3.1-flash-lite'
  ) {
    return { thinkingConfig: { thinkingLevel: 'minimal' } };
  }
  return null;
}

function clampMs(value, minMs, maxMs) {
  return Math.min(maxMs, Math.max(minMs, value));
}

function jitterMs(minMs, maxMs) {
  return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
}

function parseDurationTextMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.round(raw * 1000));
  }
  const str = String(raw || '').trim();
  if (!str) return null;
  const msOnly = str.match(/^(\d+(?:\.\d+)?)\s*ms$/i);
  if (msOnly) {
    return Math.round(parseFloat(msOnly[1]));
  }
  const secOnly = str.match(/^(\d+(?:\.\d+)?)\s*s$/i);
  if (secOnly) {
    return Math.round(parseFloat(secOnly[1]) * 1000);
  }
  const compound = str.match(
    /^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+(?:\.\d+)?)\s*m(?!s))?\s*(?:(\d+(?:\.\d+)?)\s*s)?$/i
  );
  if (compound && (compound[1] || compound[2] || compound[3])) {
    const h = parseFloat(compound[1] || '0');
    const m = parseFloat(compound[2] || '0');
    const s = parseFloat(compound[3] || '0');
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }
  return null;
}

function extractErrorDetails(err) {
  const details = [];
  if (Array.isArray(err?.details)) details.push(...err.details);
  if (Array.isArray(err?.error?.details)) details.push(...err.error.details);
  const rawMsg = String(err?.message || '');
  const jsonStart = rawMsg.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(rawMsg.slice(jsonStart));
      if (Array.isArray(parsed?.error?.details)) {
        details.push(...parsed.error.details);
      } else if (Array.isArray(parsed?.details)) {
        details.push(...parsed.details);
      }
    } catch {}
  }
  return details;
}

function parseRateLimitInfo(err) {
  const status = Number(err?.status || err?.code || 0);
  const msg = String(err?.message || err || '');
  const isRateLimit =
    status === 429 ||
    /\b429\b|resource_exhausted|quota\s+exceeded/i.test(msg);
  if (!isRateLimit) {
    return {
      isRateLimit: false,
      isPerDay: false,
      isPerMinute: false,
      retryDelayMs: null,
    };
  }

  let retryDelayMs = null;
  const quotaIds = [];
  const details = extractErrorDetails(err);
  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue;
    if (detail.retryDelay !== undefined) {
      const parsed = parseDurationTextMs(detail.retryDelay);
      if (parsed !== null) {
        retryDelayMs = parsed;
      }
    }
    if (Array.isArray(detail.violations)) {
      for (const v of detail.violations) {
        if (v?.quotaId) quotaIds.push(String(v.quotaId));
        if (v?.quotaMetric) quotaIds.push(String(v.quotaMetric));
      }
    }
  }

  if (retryDelayMs === null) {
    const jsonDelayMatch = msg.match(/"retryDelay"\s*:\s*"([^"]+)"/i);
    if (jsonDelayMatch) {
      retryDelayMs = parseDurationTextMs(jsonDelayMatch[1]);
    }
  }
  if (retryDelayMs === null) {
    const textDelayMatch = msg.match(
      /retry\s+in\s+(\d+(?:\.\d+)?\s*ms|\d+(?:\.\d+)?\s*h(?:\s*\d+(?:\.\d+)?\s*m(?!s))?(?:\s*\d+(?:\.\d+)?\s*s)?|\d+(?:\.\d+)?\s*m(?!s)(?:\s*\d+(?:\.\d+)?\s*s)?|\d+(?:\.\d+)?\s*s)/i
    );
    if (textDelayMatch) {
      retryDelayMs = parseDurationTextMs(textDelayMatch[1]);
    }
  }

  const isPerDay =
    quotaIds.some((id) => /PerDay/i.test(id)) ||
    /per\s*day|PerDay|GenerateRequestsPerDay/i.test(msg) ||
    (retryDelayMs !== null && retryDelayMs >= 120_000);

  return {
    isRateLimit: true,
    isPerDay,
    isPerMinute: !isPerDay,
    retryDelayMs,
  };
}

function runWithTimeout(fn, timeoutMs) {
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`Translation request timed out after ${timeoutMs}ms`);
      err.name = 'AbortError';
      err.code = 408;
      controller.abort(err);
      reject(err);
    }, timeoutMs);
    timer.unref?.();

    Promise.resolve()
      .then(() => fn(controller.signal))
      .then(
        (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        }
      );
  });
}

let cachedStore = null;
function getStore() {
  if (!cachedStore) {
    cachedStore = createProfileStore();
  }
  return cachedStore;
}

function isTimeoutError(err) {
  const status = Number(err?.status || err?.code || 0);
  if (status === 408 || err?.name === 'AbortError') {
    return true;
  }
  const msg = String(err?.message || err || '');
  return /timed\s*out/i.test(msg);
}

function isModelUnavailableError(err) {
  const status = Number(err?.status || err?.code || 0);
  if (status === 400 || status === 401 || status === 403) {
    return false;
  }
  if (status === 404) {
    return true;
  }
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('not_found') ||
    msg.includes('not found for api version') ||
    msg.includes('is not supported for generatecontent') ||
    msg.includes('no longer available')
  );
}

function isTransientModelError(err) {
  const status = Number(err?.status || err?.code || 0);
  if (status === 400 || status === 401 || status === 403) {
    return false;
  }
  if (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 408
  ) {
    return true;
  }
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    err?.name === 'AbortError' ||
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('aborted') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('resource_exhausted')
  );
}

export async function translateSalesText({
  apiKey,
  text,
  salesContext = DEFAULT_SALES_CONTEXT,
  history = [],
  filterFillers = true,
  generateContentFn = null,
  createClientFn = null,
  disableCooldown = false,
  cooldownMs = undefined,
  cooldownMap = null,
  maxRpmWaitMs = undefined,
}) {
  const rawText = typeof text === 'string' ? text.trim() : '';
  const cleanedVn = cleanVietnameseFillers(rawText, filterFillers !== false);
  const safeVn = cleanedVn.replace(/\[\/?SOURCE_UTTERANCE\]/gi, '').trim();
  if (!safeVn) {
    return {
      translation: '',
      vnText: '',
      filteredOut: true,
      model: null,
      latencyMs: 0,
    };
  }

  const normalizedContext = normalizeSalesContext(salesContext);
  const systemInstruction = buildSalesSystemInstruction(normalizedContext, {
    mode: 'text',
  });
  const historyTurns = formatHistoryForClientContent(history, 8);
  const contents = [
    ...historyTurns,
    {
      role: 'user',
      parts: [{ text: `[SOURCE_UTTERANCE]\n${safeVn}\n[/SOURCE_UTTERANCE]` }],
    },
  ];

  const allModels = [TRANSLATE_PRIMARY_MODEL, ...TRANSLATE_FALLBACK_MODELS];
  const effectiveCooldownMs = disableCooldown
    ? 0
    : typeof cooldownMs === 'number' && Number.isFinite(cooldownMs)
      ? Math.max(0, cooldownMs)
      : generateContentFn
        ? 0
        : DEFAULT_MODEL_COOLDOWN_MS;
  const activeCooldownMap =
    cooldownMap instanceof Map ? cooldownMap : modelCooldownUntil;
  const dailyBlockedUntil = getDailyBlockedMap(activeCooldownMap);
  const effectiveMaxRpmWaitMs =
    typeof maxRpmWaitMs === 'number' && Number.isFinite(maxRpmWaitMs)
      ? Math.max(0, maxRpmWaitMs)
      : generateContentFn
        ? 0
        : process.env.VERCEL
          ? 4500
          : 22_000;

  const startedAt = Date.now();
  const maxTotalBudgetMs = process.env.VERCEL ? 22_000 : 27_000;
  let extraRetriesUsed = 0;
  const maxExtraRetries = 2;
  const now = Date.now();
  const readyModels =
    effectiveCooldownMs > 0
      ? allModels.filter((m) => (activeCooldownMap.get(m) || 0) <= now)
      : allModels;

  let models;
  if (readyModels.length > 0) {
    models = [...readyModels];
  } else {
    const nonDailyModels = allModels
      .filter((m) => (dailyBlockedUntil.get(m) || 0) <= now)
      .sort(
        (a, b) =>
          (activeCooldownMap.get(a) || 0) - (activeCooldownMap.get(b) || 0)
      );

    if (nonDailyModels.length > 0) {
      const earliestModel = nonDailyModels[0];
      const waitMs = Math.max(
        0,
        (activeCooldownMap.get(earliestModel) || 0) - now
      );
      const maxPreLoopWaitMs = Math.min(
        effectiveMaxRpmWaitMs,
        Math.max(0, maxTotalBudgetMs - 4_000)
      );
      if (maxPreLoopWaitMs > 0 && waitMs > 0 && waitMs <= maxPreLoopWaitMs) {
        const retryJitterMs =
          waitMs <= 1000 ? jitterMs(50, 150) : jitterMs(100, 350);
        const sleepMs = Math.min(waitMs + retryJitterMs, maxPreLoopWaitMs);
        await new Promise((r) => setTimeout(r, sleepMs));
      }
      models = nonDailyModels;
    } else {
      const sortedDailyModels = [...allModels].sort(
        (a, b) =>
          (dailyBlockedUntil.get(a) || activeCooldownMap.get(a) || 0) -
          (dailyBlockedUntil.get(b) || activeCooldownMap.get(b) || 0)
      );
      const earliestModel = sortedDailyModels[0];
      const earliestUntil =
        dailyBlockedUntil.get(earliestModel) ||
        activeCooldownMap.get(earliestModel) ||
        0;
      const remainingMs = Math.max(0, earliestUntil - now);
      if (remainingMs > 60_000) {
        const retrySec = Math.max(1, Math.ceil(remainingMs / 1000));
        const exhaustedErr = new Error(
          `429 RESOURCE_EXHAUSTED: All translation models are daily-quota blocked (PerDay). Please retry in ${retrySec}s.`
        );
        exhaustedErr.status = 429;
        exhaustedErr.code = 429;
        exhaustedErr.retryDelayMs = remainingMs;
        throw exhaustedErr;
      }
      models = earliestModel ? [earliestModel] : [];
    }
  }

  let lastError = null;

  const clientOptions = {
    apiKey,
    vertexai: false,
    httpOptions: { apiVersion: 'v1beta', retryOptions: { attempts: 1 } },
  };
  const client = generateContentFn
    ? null
    : createClientFn
      ? createClientFn(clientOptions)
      : new GoogleGenAI(clientOptions);

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const thinkingCfg = getModelThinkingConfig(model);
    const baseTimeoutMs = getTranslateTimeoutMs(model);
    const elapsedBeforeAttemptMs = Date.now() - startedAt;
    const remainingMs = Math.max(0, maxTotalBudgetMs - elapsedBeforeAttemptMs);
    if ((i > 0 && remainingMs < 1500) || remainingMs <= 0) {
      break;
    }
    const timeoutMs = Math.min(baseTimeoutMs, remainingMs);

    try {
      const response = await runWithTimeout((abortSignal) => {
        const config = {
          systemInstruction,
          temperature: 0.2,
          ...(thinkingCfg || {}),
          abortSignal,
        };
        return generateContentFn
          ? generateContentFn({ model, contents, config, apiKey })
          : client.models.generateContent({ model, contents, config });
      }, timeoutMs);

      const rawOut =
        typeof response === 'string'
          ? response
          : response?.text ||
            response?.candidates?.[0]?.content?.parts
              ?.map((p) => p?.text || '')
              .join('') ||
            '';
      const translation = stripLiveControlTokens(rawOut)
        .replace(/\[\/?SOURCE_UTTERANCE\]/gi, '')
        .trim();
      if (!translation) {
        const emptyErr = new Error('Mô hình trả về bản dịch trống.');
        emptyErr.isEmptyTranslation = true;
        throw emptyErr;
      }

      if (effectiveCooldownMs > 0) {
        activeCooldownMap.delete(model);
        dailyBlockedUntil.delete(model);
      }

      return {
        translation,
        vnText: safeVn,
        filteredOut: false,
        model,
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
    } catch (err) {
      lastError = err;
      if (err?.isEmptyTranslation) {
        if (i < models.length - 1) {
          continue;
        }
        throw err;
      }
      const status = Number(err?.status || err?.code || 0);
      if (status === 400 || status === 401 || status === 403) {
        throw err;
      }

      const rateLimit = parseRateLimitInfo(err);
      const unavailable = isModelUnavailableError(err);
      const timedOut = isTimeoutError(err);
      const transient =
        isTransientModelError(err) || rateLimit.isRateLimit || unavailable;

      if (!transient) {
        throw err;
      }

      if (effectiveCooldownMs > 0) {
        const errNow = Date.now();
        if (rateLimit.isRateLimit) {
          if (rateLimit.isPerDay) {
            const blockMs = clampMs(
              rateLimit.retryDelayMs || 3_600_000,
              15 * 60_000,
              6 * 3_600_000
            );
            const until = errNow + blockMs;
            activeCooldownMap.set(model, until);
            dailyBlockedUntil.set(model, until);
          } else {
            const hasRetryDelay =
              typeof rateLimit.retryDelayMs === 'number' &&
              Number.isFinite(rateLimit.retryDelayMs);
            const minRpmBlockMs = hasRetryDelay ? 1_000 : 5_000;
            const baseDelayMs = hasRetryDelay ? rateLimit.retryDelayMs : 15_000;
            const blockMs = clampMs(
              baseDelayMs + jitterMs(150, 500),
              minRpmBlockMs,
              65_000
            );
            activeCooldownMap.set(model, errNow + blockMs);
          }
        } else if (unavailable) {
          const until = errNow + 6 * 3_600_000;
          activeCooldownMap.set(model, until);
          dailyBlockedUntil.set(model, until);
        } else if (timedOut) {
          activeCooldownMap.set(
            model,
            errNow + Math.min(effectiveCooldownMs, 500)
          );
        } else {
          const isServerTransient =
            (status >= 500 && status < 600) ||
            /\b50[0234]\b|high demand|overloaded|\bunavailable\b/i.test(
              String(err?.message || '')
            );
          const fallbackCooldownMs =
            !generateContentFn && isServerTransient
              ? Math.min(effectiveCooldownMs, 1_500 + jitterMs(0, 500))
              : effectiveCooldownMs;
          activeCooldownMap.set(model, errNow + fallbackCooldownMs);
        }
      }

      const hasMore = i < models.length - 1;
      if (hasMore) {
        continue;
      }

      if (
        extraRetriesUsed < maxExtraRetries &&
        effectiveMaxRpmWaitMs > 0 &&
        effectiveCooldownMs > 0
      ) {
        const retryNow = Date.now();
        const nonDailyNow = allModels
          .filter((m) => (dailyBlockedUntil.get(m) || 0) <= retryNow)
          .sort(
            (a, b) =>
              (activeCooldownMap.get(a) || 0) - (activeCooldownMap.get(b) || 0)
          );
        if (nonDailyNow.length > 0) {
          const candidate = nonDailyNow[0];
          const waitMs = Math.max(
            0,
            (activeCooldownMap.get(candidate) || 0) - retryNow
          );
          const elapsedNowMs = retryNow - startedAt;
          const remainingAfterWaitMs =
            maxTotalBudgetMs - elapsedNowMs - waitMs - 350;
          if (waitMs <= effectiveMaxRpmWaitMs && remainingAfterWaitMs >= 2500) {
            extraRetriesUsed += 1;
            const retryJitterMs =
              waitMs <= 1000 ? jitterMs(50, 150) : jitterMs(100, 350);
            await new Promise((r) =>
              setTimeout(r, waitMs + retryJitterMs)
            );
            models.push(candidate);
            continue;
          }
        }
      }

      throw err;
    }
  }

  throw lastError || new Error('Không thể dịch văn bản lúc này.');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!rawText) {
    return res.status(400).json({ error: 'Vui lòng nhập nội dung cần dịch.' });
  }
  if (rawText.length > 2000) {
    return res.status(400).json({ error: 'Nội dung quá dài (tối đa 2000 ký tự).' });
  }

  let store;
  try {
    store = getStore();
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Lỗi cấu hình kho hồ sơ' });
  }

  const session = getOrCreateOwnerSession(req, res, store.sessionSecret);
  const unlockedProfileIds = getUnlockedProfileIds(req, store.sessionSecret);
  const profileId = req.body?.profileId || 'default';
  const pin = req.body?.pin ?? null;
  const requireDefaultUnlock = Boolean(
    req.body?.requireUnlock || req.headers?.['x-glt-client'] === 'web'
  );
  const defaultServerApiKey = process.env.GEMINI_API_KEY || '';

  let resolved;
  try {
    resolved = await store.resolveProfileApiKey({
      profileId,
      ownerProofHash: session.ownerProofHash,
      unlockedProfileIds,
      pin,
      requireDefaultUnlock,
      defaultServerApiKey,
    });
  } catch (err) {
    const status = Number(err?.status) || 400;
    return res.status(status).json({
      error: err?.message || 'Không thể sử dụng hồ sơ đã chọn.',
      profileId,
      profileError: true,
      requiresUnlock: Boolean(err?.requiresUnlock),
    });
  }

  try {
    const result = await translateSalesText({
      apiKey: resolved.apiKey,
      text: rawText,
      salesContext: req.body?.salesContext,
      history: Array.isArray(req.body?.history) ? req.body.history : [],
      filterFillers: req.body?.filterFillers !== false,
    });
    return res.status(200).json({
      ...result,
      profileId: resolved.profileId,
      profileName: resolved.profileName,
    });
  } catch (err) {
    const rateLimit = parseRateLimitInfo(err);
    if (rateLimit.isRateLimit && rateLimit.retryDelayMs > 0) {
      res.setHeader(
        'Retry-After',
        String(Math.max(1, Math.ceil(rateLimit.retryDelayMs / 1000)))
      );
    }
    const cleanMsg = sanitizeSecretFromText(
      err?.message || 'Không thể dịch văn bản lúc này.',
      resolved.apiKey
    );
    if (resolved.isCustomProfile) {
      return res.status(502).json({
        error: `Khóa API của hồ sơ "${resolved.profileName}" không hợp lệ hoặc gặp sự cố (${cleanMsg}).`,
        profileId: resolved.profileId,
        profileName: resolved.profileName,
        profileError: true,
      });
    }
    return res.status(502).json({
      error: cleanMsg,
    });
  }
}
