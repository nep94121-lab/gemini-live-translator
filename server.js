import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import { WebSocketServer } from 'ws';
import { GoogleGenAI, Modality } from '@google/genai';
import {
  STRICT_TRANSLATOR_PROMPT,
  cleanVietnameseFillers,
  stripLiveControlTokens,
} from './filler-filter.js';
import {
  DEFAULT_SALES_CONTEXT,
  buildLiveConnectConfig,
  buildSalesSystemInstruction,
  extractCustomVocabulary,
  formatHistoryForClientContent,
  normalizeSalesContext,
} from './public/sales-context.js';
import { createEphemeralLiveToken } from './api/ephemeral-token.js';
import { translateSalesText } from './api/translate.js';
import {
  createProfileStore,
  getExistingOwnerSession,
  getOrCreateOwnerSession,
  getUnlockedProfileIds,
  sanitizeSecretFromText,
  setUnlockedProfileIdsCookie,
} from './profile-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });

const DEFAULT_MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live';
const SUPPORTED_MODELS = [
  'gemini-3.8-live',
  'gemini-3.8-live-extended-thinking',
  'gemini-3.5-live-translate-preview',
];

function maskKey(key) {
  if (!key || key.length < 10) return 'Chưa cấu hình';
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

export function createTranslatorServer(options = {}) {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? '';
  const profileStore =
    options.profileStore || createProfileStore(options.profileStoreOptions || {});
  const createEphemeralTokenFn =
    options.createEphemeralTokenFn ||
    (async ({ activeKey }) => createEphemeralLiveToken(activeKey));
  const translateFn = options.translateFn || null;
  const createGoogleGenAI =
    options.createGoogleGenAI || ((cfg) => new GoogleGenAI(cfg));

  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/favicon.ico', (_req, res) => {
    res.type('image/svg+xml');
    res.sendFile(path.join(__dirname, 'public', 'favicon.svg'));
  });

  app.get('/', (_req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  app.get('/api/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    getOrCreateOwnerSession(req, res, profileStore.sessionSecret);
    res.json({
      hasConfiguredKey: Boolean(apiKey),
      maskedKey: maskKey(apiKey),
      defaultModel: DEFAULT_MODEL,
      supportedModels: SUPPORTED_MODELS,
      systemPromptPreview: STRICT_TRANSLATOR_PROMPT,
    });
  });

  app.get('/api/profiles', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const session = getOrCreateOwnerSession(req, res, profileStore.sessionSecret);
    const unlockedProfileIds = getUnlockedProfileIds(
      req,
      profileStore.sessionSecret
    );
    try {
      const profiles = await profileStore.listProfiles(
        session.ownerProofHash,
        unlockedProfileIds
      );
      return res.status(200).json({ profiles });
    } catch (err) {
      return res.status(Number(err?.status) || 500).json({
        error: err?.message || 'Không thể tải danh sách hồ sơ.',
      });
    }
  });

  app.post('/api/profiles', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const session = getOrCreateOwnerSession(req, res, profileStore.sessionSecret);
    const unlockedProfileIds = getUnlockedProfileIds(
      req,
      profileStore.sessionSecret
    );
    try {
      if (req.body?.action === 'unlock') {
        const unlocked = await profileStore.unlockProfile({
          profileId: req.body?.profileId || req.body?.id || 'default',
          pin: req.body?.pin,
          ownerProofHash: session.ownerProofHash,
          unlockedProfileIds,
        });
        setUnlockedProfileIdsCookie(
          req,
          res,
          profileStore.sessionSecret,
          unlocked.unlockedProfileIds
        );
        return res.status(200).json(unlocked);
      }

      if (req.body?.action === 'delete') {
        const deleted = await profileStore.deleteProfile({
          profileId: req.body?.profileId || req.body?.id,
          pin: req.body?.pin,
          ownerProofHash: session.ownerProofHash,
          unlockedProfileIds,
        });
        setUnlockedProfileIdsCookie(
          req,
          res,
          profileStore.sessionSecret,
          deleted.unlockedProfileIds
        );
        return res.status(200).json(deleted);
      }

      const created = await profileStore.createProfile({
        name: req.body?.name,
        apiKey: req.body?.apiKey,
        pin: req.body?.pin,
        voiceGender: req.body?.voiceGender,
        ownerProofHash: session.ownerProofHash,
        unlockedProfileIds,
      });
      setUnlockedProfileIdsCookie(
        req,
        res,
        profileStore.sessionSecret,
        created.unlockedProfileIds
      );
      return res.status(201).json(created);
    } catch (err) {
      const status = Number(err?.status) || 500;
      if (err?.body && typeof err.body === 'object') {
        return res.status(status).json(err.body);
      }
      return res.status(status).json({
        error: sanitizeSecretFromText(
          err?.message || 'Không thể lưu hồ sơ.',
          req.body?.apiKey
        ),
      });
    }
  });

  app.post('/api/profiles/:id/unlock', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const session = getOrCreateOwnerSession(req, res, profileStore.sessionSecret);
    const unlockedProfileIds = getUnlockedProfileIds(
      req,
      profileStore.sessionSecret
    );
    const profileId =
      req.params?.id || req.body?.profileId || req.body?.id || 'default';
    const pin = req.body?.pin ?? req.query?.pin ?? '';
    try {
      const result = await profileStore.unlockProfile({
        profileId,
        pin,
        ownerProofHash: session.ownerProofHash,
        unlockedProfileIds,
      });
      setUnlockedProfileIdsCookie(
        req,
        res,
        profileStore.sessionSecret,
        result.unlockedProfileIds
      );
      return res.status(200).json(result);
    } catch (err) {
      const status = Number(err?.status) || 500;
      if (err?.body && typeof err.body === 'object') {
        return res.status(status).json(err.body);
      }
      return res.status(status).json({
        error: err?.message || 'Không thể mở khóa hồ sơ.',
      });
    }
  });

  const handleDeleteProfile = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const session = getOrCreateOwnerSession(req, res, profileStore.sessionSecret);
    const unlockedProfileIds = getUnlockedProfileIds(
      req,
      profileStore.sessionSecret
    );
    const profileId =
      req.params?.id ||
      req.body?.profileId ||
      req.body?.id ||
      req.query?.profileId ||
      req.query?.id ||
      '';
    const pin = req.body?.pin ?? req.query?.pin ?? '';
    try {
      const result = await profileStore.deleteProfile({
        profileId,
        pin,
        ownerProofHash: session.ownerProofHash,
        unlockedProfileIds,
      });
      setUnlockedProfileIdsCookie(
        req,
        res,
        profileStore.sessionSecret,
        result.unlockedProfileIds
      );
      return res.status(200).json(result);
    } catch (err) {
      const status = Number(err?.status) || 500;
      if (err?.body && typeof err.body === 'object') {
        return res.status(status).json(err.body);
      }
      return res.status(status).json({
        error: err?.message || 'Không thể xóa hồ sơ.',
      });
    }
  };

  app.delete('/api/profiles', handleDeleteProfile);
  app.delete('/api/profiles/:id', handleDeleteProfile);

  app.post('/api/ephemeral-token', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const session = getOrCreateOwnerSession(req, res, profileStore.sessionSecret);
    const unlockedProfileIds = getUnlockedProfileIds(
      req,
      profileStore.sessionSecret
    );
    const profileId = req.body?.profileId || 'default';
    const model = req.body?.model || DEFAULT_MODEL;
    const pin = req.body?.pin ?? null;
    const requireDefaultUnlock = Boolean(
      req.body?.requireUnlock || req.headers['x-glt-client'] === 'web'
    );

    let resolved;
    try {
      resolved = await profileStore.resolveProfileApiKey({
        profileId,
        ownerProofHash: session.ownerProofHash,
        unlockedProfileIds,
        pin,
        requireDefaultUnlock,
        defaultServerApiKey: apiKey,
      });
    } catch (err) {
      const status = Number(err?.status) || 400;
      return res.status(status).json({
        error: err?.message || 'Không thể dùng hồ sơ đã chọn.',
        profileId,
        profileError: true,
        requiresUnlock: Boolean(err?.requiresUnlock),
      });
    }

    const rawSalesContext = req.body?.salesContext ?? DEFAULT_SALES_CONTEXT;
    const normalizedContext = normalizeSalesContext(rawSalesContext);
    const isTranslatePreview = String(model).includes('translate');
    const systemInstruction = buildSalesSystemInstruction(normalizedContext, {
      model,
      isTranslatePreview,
      mode: 'live',
    });
    const customVocabulary = extractCustomVocabulary(normalizedContext, 100);

    try {
      const tokenName = await createEphemeralTokenFn({
        activeKey: resolved.apiKey,
        model,
        profileId: resolved.profileId,
        voiceGender: resolved.voiceGender,
        voiceName: resolved.voiceName,
        salesContext: normalizedContext,
      });
      return res.json({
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
        err?.message || 'Chuyển sang kết nối qua Backend Bridge.',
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
  });

  app.post('/api/translate', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!rawText) {
      return res.status(400).json({ error: 'Vui lòng nhập nội dung cần dịch.' });
    }
    if (rawText.length > 2000) {
      return res.status(400).json({ error: 'Nội dung quá dài (tối đa 2000 ký tự).' });
    }

    const session = getOrCreateOwnerSession(req, res, profileStore.sessionSecret);
    const unlockedProfileIds = getUnlockedProfileIds(
      req,
      profileStore.sessionSecret
    );
    const profileId = req.body?.profileId || 'default';
    const pin = req.body?.pin ?? null;
    const requireDefaultUnlock = Boolean(
      req.body?.requireUnlock || req.headers['x-glt-client'] === 'web'
    );

    let resolved;
    try {
      resolved = await profileStore.resolveProfileApiKey({
        profileId,
        ownerProofHash: session.ownerProofHash,
        unlockedProfileIds,
        pin,
        requireDefaultUnlock,
        defaultServerApiKey: apiKey,
      });
    } catch (err) {
      const status = Number(err?.status) || 400;
      return res.status(status).json({
        error: err?.message || 'Không thể dùng hồ sơ đã chọn.',
        profileId,
        profileError: true,
        requiresUnlock: Boolean(err?.requiresUnlock),
      });
    }

    try {
      const salesContext = normalizeSalesContext(
        req.body?.salesContext ?? DEFAULT_SALES_CONTEXT
      );
      const history = Array.isArray(req.body?.history) ? req.body.history : [];
      const filterFillers = req.body?.filterFillers !== false;
      const result = translateFn
        ? await translateFn({
            apiKey: resolved.apiKey,
            text: rawText,
            salesContext,
            history,
            filterFillers,
            profileId: resolved.profileId,
          })
        : await translateSalesText({
            apiKey: resolved.apiKey,
            text: rawText,
            salesContext,
            history,
            filterFillers,
          });
      return res.status(200).json({
        ...result,
        profileId: resolved.profileId,
        profileName: resolved.profileName,
      });
    } catch (err) {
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
  });

  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  const wss = new WebSocketServer({
    server,
    path: '/ws/live',
    maxPayload: 5 * 1024 * 1024,
  });

  wss.on('connection', (ws, req) => {
    let geminiSession = null;
    let filterFillersEnabled = true;
    let pendingQueue = [];
    let isSessionReady = false;
    let sawTurnCompleteInProgress = false;
    let activeApiKey = apiKey;
    let wsClosed = false;
    let connectAttemptSeq = 0;
    const wsOwnerSession = getExistingOwnerSession(req, profileStore.sessionSecret);
    const wsUnlockedIds = getUnlockedProfileIds(req, profileStore.sessionSecret);

    const sendToClient = (payload) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    ws.on('message', async (rawData) => {
      let msg;
      try {
        msg = JSON.parse(rawData.toString());
      } catch {
        return;
      }

      if (msg.type === 'start') {
        const attemptId = ++connectAttemptSeq;
        const profileId = msg.profileId || 'default';
        const model = msg.model || DEFAULT_MODEL;
        filterFillersEnabled = msg.filterFillers !== false;
        isSessionReady = false;
        sawTurnCompleteInProgress = false;
        pendingQueue = [];

        let resolved;
        try {
          resolved = await profileStore.resolveProfileApiKey({
            profileId,
            ownerProofHash: wsOwnerSession?.ownerProofHash || '',
            unlockedProfileIds: wsUnlockedIds,
            pin: msg.pin ?? null,
            requireDefaultUnlock: Boolean(msg.requireUnlock),
            defaultServerApiKey: apiKey,
          });
          activeApiKey = resolved.apiKey || apiKey;
        } catch (err) {
          if (!wsClosed && attemptId === connectAttemptSeq) {
            sendToClient({
              type: 'error',
              message: err?.message || 'Không thể dùng hồ sơ API đã chọn.',
            });
          }
          return;
        }

        if (wsClosed || attemptId !== connectAttemptSeq) {
          return;
        }

        try {
          if (geminiSession) {
            try {
              geminiSession.close();
            } catch {}
            geminiSession = null;
          }

          // Bắt buộc chỉ định apiVersion: 'v1beta' để tránh lỗi 404 trên Live WebSocket endpoint
          const ai = createGoogleGenAI({
            apiKey: resolved.apiKey,
            vertexai: false,
            httpOptions: { apiVersion: 'v1beta' },
          });

          const lockedVoiceName = resolved.voiceName || 'Puck';
          const speechConfig = {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: lockedVoiceName,
              },
            },
          };
          const realtimeInputConfig = {
            activityHandling: 'NO_INTERRUPTION',
          };

          const isTranslateModel = model.includes('translate');
          const isExtendedThinkingModel = model.includes('extended-thinking');
          const salesContext = normalizeSalesContext(
            msg.salesContext ?? DEFAULT_SALES_CONTEXT
          );
          const customVocabulary = extractCustomVocabulary(salesContext, 100);
          const historyTurns = Array.isArray(msg.history) ? msg.history : [];
          const resumptionHandle =
            typeof msg.resumptionHandle === 'string' && msg.resumptionHandle.trim()
              ? msg.resumptionHandle.trim()
              : null;
          const systemInstructionText = buildSalesSystemInstruction(salesContext, {
            model,
            isTranslatePreview: isTranslateModel,
            mode: 'live',
            recentHistory: isTranslateModel ? historyTurns : [],
          });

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
              systemInstructionText,
              customVocabulary,
              activeHandle: resumptionHandle,
              includeVocabulary,
              includeResumption,
              includeThinking,
            });

          let connectedSession = null;
          const callbacks = {
            onopen: () => {
              if (wsClosed || attemptId !== connectAttemptSeq) return;
            },
            onmessage: (response) => {
              if (wsClosed || attemptId !== connectAttemptSeq) return;
              if (response?.sessionResumptionUpdate) {
                const upd = response.sessionResumptionUpdate;
                sendToClient({
                  type: 'session_resumption',
                  resumable: Boolean(upd.resumable),
                  newHandle: upd.newHandle || null,
                  serverTimestamp: Date.now(),
                });
              }
              if (response?.goAway) {
                sendToClient({
                  type: 'go_away',
                  timeLeft: response.goAway.timeLeft || null,
                  serverTimestamp: Date.now(),
                });
              }
              const content = response?.serverContent;
              if (!content) return;

                if (content.modelTurn?.parts) {
                  for (const part of content.modelTurn.parts) {
                    if (part.inlineData?.data) {
                      sendToClient({
                        type: 'audio',
                        data: part.inlineData.data,
                        mimeType:
                          part.inlineData.mimeType || 'audio/pcm;rate=24000',
                        serverTimestamp: Date.now(),
                      });
                    }
                    if (part.text && !part.thought) {
                      const cleanPartText = stripLiveControlTokens(part.text);
                      if (cleanPartText) {
                        sendToClient({
                          type: 'output_text',
                          text: cleanPartText,
                          serverTimestamp: Date.now(),
                        });
                      }
                    }
                  }
                }

                if (content.inputTranscription?.text) {
                  const rawVn = content.inputTranscription.text;
                  const cleanedVn = cleanVietnameseFillers(
                    rawVn,
                    filterFillersEnabled
                  );
                  sendToClient({
                    type: 'input_transcription',
                    rawText: rawVn,
                    text: cleanedVn,
                    filteredOut:
                      rawVn.trim().length > 0 && cleanedVn.length === 0,
                    serverTimestamp: Date.now(),
                  });
                }

                if (content.outputTranscription?.text) {
                  const cleanOut = stripLiveControlTokens(
                    content.outputTranscription.text
                  );
                  if (cleanOut) {
                    sendToClient({
                      type: 'output_transcription',
                      text: cleanOut,
                      serverTimestamp: Date.now(),
                    });
                  }
                }

                if (content.interrupted === true) {
                  sawTurnCompleteInProgress = false;
                  sendToClient({
                    type: 'interrupted',
                    serverTimestamp: Date.now(),
                  });
                }

                const normInteractionStatus = String(
                  content.interactionStatus || ''
                ).toUpperCase();
                const isTurnCompleteFlag = content.turnComplete === true;
                if (
                  isTurnCompleteFlag &&
                  normInteractionStatus === 'IN_PROGRESS'
                ) {
                  sawTurnCompleteInProgress = true;
                  sendToClient({
                    type: 'interaction_status',
                    interactionStatus: 'IN_PROGRESS',
                    turnComplete: true,
                    serverTimestamp: Date.now(),
                  });
                } else if (
                  (isTurnCompleteFlag &&
                    normInteractionStatus !== 'IN_PROGRESS') ||
                  (!isTurnCompleteFlag &&
                    sawTurnCompleteInProgress &&
                    normInteractionStatus === 'IDLE')
                ) {
                  sawTurnCompleteInProgress = false;
                  sendToClient({
                    type: 'turn_complete',
                    interactionStatus: normInteractionStatus || null,
                    serverTimestamp: Date.now(),
                  });
                }
              },
              onerror: (err) => {
                if (wsClosed || attemptId !== connectAttemptSeq) return;
                sawTurnCompleteInProgress = false;
                sendToClient({
                  type: 'error',
                  message: sanitizeSecretFromText(
                    err?.message || 'Lỗi kết nối Gemini Live API',
                    resolved.apiKey
                  ),
                });
              },
              onclose: (evt) => {
                if (wsClosed || attemptId !== connectAttemptSeq) return;
                if (geminiSession && geminiSession !== connectedSession) return;
                isSessionReady = false;
                sawTurnCompleteInProgress = false;
                sendToClient({
                  type: 'status',
                  status: 'closed',
                  reason: evt?.reason || '',
                });
              },
          };

          try {
            connectedSession = await ai.live.connect({
              model,
              config: buildLiveConfig({
                includeVocabulary: true,
                includeResumption: !isTranslateModel || Boolean(resumptionHandle),
                includeThinking: isExtendedThinkingModel,
              }),
              callbacks,
            });
          } catch (connectErr) {
            if (wsClosed || attemptId !== connectAttemptSeq) {
              return;
            }
            const msgLower = String(connectErr?.message || '').toLowerCase();
            const isThinkingSpecifiedErr =
              msgLower.includes('thinking') &&
              msgLower.includes('must be specified');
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
              connectedSession = await ai.live.connect({
                model,
                config: buildLiveConfig({
                  includeVocabulary: false,
                  includeResumption: false,
                  includeThinking: keepThinking,
                }),
                callbacks,
              });
            } else {
              throw connectErr;
            }
          }

          if (wsClosed || attemptId !== connectAttemptSeq) {
            if (connectedSession) {
              try {
                await connectedSession.close();
              } catch {}
            }
            if (wsClosed) {
              pendingQueue = [];
            }
            return;
          }

          geminiSession = connectedSession;

          if (!isTranslateModel && !resumptionHandle && historyTurns.length > 0) {
            const formattedHistory = formatHistoryForClientContent(historyTurns, 8);
            if (formattedHistory.length > 0) {
              try {
                geminiSession.sendClientContent({
                  turns: formattedHistory,
                  turnComplete: false,
                });
              } catch {}
            }
          }

          if (!isSessionReady) {
            isSessionReady = true;
            sendToClient({
              type: 'status',
              status: 'connected',
              model,
              profileId: resolved.profileId,
              profileName: resolved.profileName,
              voiceGender: resolved.voiceGender,
              voiceName: lockedVoiceName,
            });
          }

          for (const item of pendingQueue) {
            geminiSession.sendRealtimeInput(item);
          }
          pendingQueue = [];
        } catch (err) {
          if (!wsClosed && attemptId === connectAttemptSeq) {
            const cleanErr = sanitizeSecretFromText(
              String(err?.message || err),
              resolved.apiKey
            );
            sendToClient({
              type: 'error',
              message: resolved.isCustomProfile
                ? `Khóa API của hồ sơ "${resolved.profileName}" không hợp lệ hoặc đã hết hạn mức: ${cleanErr}`
                : `Lỗi kết nối: ${cleanErr}`,
            });
          }
        }
        return;
      }

      if (msg.type === 'update_settings') {
        if (typeof msg.filterFillers === 'boolean') {
          filterFillersEnabled = msg.filterFillers;
        }
        return;
      }

      const sendOrQueue = (payload) => {
        if (!geminiSession || !isSessionReady) {
          pendingQueue.push(payload);
          return;
        }
        geminiSession.sendRealtimeInput(payload);
      };

      try {
        if (msg.type === 'audio' && msg.data) {
          sendOrQueue({
            audio: {
              data: msg.data,
              mimeType: 'audio/pcm;rate=16000',
            },
          });
        } else if (msg.type === 'audio_stream_end') {
          sendOrQueue({
            audioStreamEnd: true,
          });
        } else if (msg.type === 'text' && msg.text) {
          const cleaned = cleanVietnameseFillers(msg.text, filterFillersEnabled);
          if (!cleaned) {
            sendToClient({
              type: 'input_transcription',
              rawText: msg.text,
              text: '',
              filteredOut: true,
              serverTimestamp: Date.now(),
            });
            return;
          }
          sendToClient({
            type: 'input_transcription',
            rawText: msg.text,
            text: cleaned,
            filteredOut: false,
            serverTimestamp: Date.now(),
          });
          sendOrQueue({ text: cleaned });
        } else if (msg.type === 'stop') {
          connectAttemptSeq += 1;
          sawTurnCompleteInProgress = false;
          if (geminiSession) {
            try {
              geminiSession.close();
            } catch {}
            geminiSession = null;
          }
          isSessionReady = false;
          pendingQueue = [];
          activeApiKey = apiKey;
        }
      } catch (err) {
        sendToClient({
          type: 'error',
          message: sanitizeSecretFromText(
            err?.message || 'Lỗi gửi dữ liệu tới Gemini Live API',
            activeApiKey
          ),
        });
      }
    });

    ws.on('close', () => {
      wsClosed = true;
      connectAttemptSeq += 1;
      sawTurnCompleteInProgress = false;
      if (geminiSession) {
        try {
          geminiSession.close();
        } catch {}
        geminiSession = null;
      }
      isSessionReady = false;
      pendingQueue = [];
      activeApiKey = apiKey;
    });
  });

  return { app, server, wss, profileStore };
}

const defaultInstance = createTranslatorServer();
export default defaultInstance.app;

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const port = Number(process.env.PORT || 3030);
  defaultInstance.server.listen(port, () => {
    console.log(`Gemini Live Translator running at http://localhost:${port}`);
  });
}
