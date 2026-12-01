import { GoogleGenAI } from '@google/genai';
import {
  DEFAULT_SALES_CONTEXT,
  buildSalesSystemInstruction,
  extractCustomVocabulary,
  normalizeSalesContext,
} from '../public/sales-context.js';
import {
  createProfileStore,
  getOrCreateOwnerSession,
  getUnlockedProfileIds,
  sanitizeSecretFromText,
} from '../profile-store.js';

const DEFAULT_MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live';

let cachedStore = null;
const inflightTokenPromises = new Map();

function getStore() {
  if (!cachedStore) {
    cachedStore = createProfileStore();
  }
  return cachedStore;
}

export async function createEphemeralLiveToken(activeKey) {
  const nowMs = Date.now();
  const expireTime = new Date(nowMs + 60 * 60 * 1000).toISOString();
  const newSessionExpireTime = new Date(nowMs + 30 * 60 * 1000).toISOString();
  const client = new GoogleGenAI({
    apiKey: activeKey,
    vertexai: false,
    httpOptions: { apiVersion: 'v1beta' },
  });
  const token = await client.authTokens.create({
    config: {
      uses: 50,
      expireTime,
      newSessionExpireTime,
    },
  });
  return token?.name || null;
}

async function createOrCoalesceToken(activeKey, cacheKey) {
  if (inflightTokenPromises.has(cacheKey)) {
    return inflightTokenPromises.get(cacheKey);
  }
  const p = createEphemeralLiveToken(activeKey);
  inflightTokenPromises.set(cacheKey, p);
  try {
    return await p;
  } finally {
    inflightTokenPromises.delete(cacheKey);
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  let store;
  try {
    store = getStore();
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Lỗi cấu hình kho hồ sơ' });
  }

  const session = getOrCreateOwnerSession(req, res, store.sessionSecret);
  const unlockedProfileIds = getUnlockedProfileIds(req, store.sessionSecret);
  const profileId =
    req.body?.profileId || req.query?.profileId || 'default';
  const model = req.body?.model || req.query?.model || DEFAULT_MODEL;
  const pin = req.body?.pin ?? req.query?.pin ?? null;
  const requireDefaultUnlock = Boolean(
    req.body?.requireUnlock || req.headers?.['x-glt-client'] === 'web'
  );
  const rawSalesContext =
    req.body?.salesContext ?? req.query?.salesContext ?? DEFAULT_SALES_CONTEXT;
  const normalizedContext = normalizeSalesContext(rawSalesContext);
  const isTranslatePreview = String(model).includes('translate');
  const systemInstruction = buildSalesSystemInstruction(normalizedContext, {
    model,
    isTranslatePreview,
    mode: 'live',
  });
  const customVocabulary = extractCustomVocabulary(normalizedContext, 100);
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
    const coalesceKey = `${resolved.profileId}:${resolved.isCustomProfile ? session.ownerProofHash : 'shared-default'}`;
    const tokenName = await createOrCoalesceToken(resolved.apiKey, coalesceKey);

    return res.status(200).json({
      token: tokenName,
      model,
      apiVersion: 'v1beta',
      profileId: resolved.profileId,
      profileName: resolved.profileName,
      voiceGender: resolved.voiceGender,
      voiceName: resolved.voiceName,
      voiceLabel: resolved.voiceLabel,
      systemInstruction,
      customVocabulary,
    });
  } catch (err) {
    const cleanMsg = sanitizeSecretFromText(
      err?.message || 'Không thể khởi tạo Ephemeral Token',
      resolved.apiKey
    );
    if (resolved.isCustomProfile) {
      return res.status(502).json({
        error: `Khóa API của hồ sơ "${resolved.profileName}" không hợp lệ hoặc đã hết hạn mức (${cleanMsg}).`,
        profileId: resolved.profileId,
        profileName: resolved.profileName,
        profileError: true,
      });
    }
    return res.status(502).json({
      error: cleanMsg,
      fallbackBridge: true,
    });
  }
}
