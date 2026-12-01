import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  FEATURES,
  TIER1_CHECKS,
  TIER2_CHECKS,
  TIER3_COMBOS,
  TIER4_SCENARIOS,
} from './scenarios.mjs';
import { evaluateRunWithJudge } from './judge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

const DEFAULT_PLAYWRIGHT_PATH =
  'C:/Users/LENOVO/AppData/Roaming/npm/node_modules/promptfoo/node_modules/playwright-core/index.mjs';
const DEFAULT_CHROME_PATH =
  'C:/Program Files/Google/Chrome/Application/chrome.exe';

function getPlaywrightPath() {
  return process.env.PLAYWRIGHT_CORE_PATH || DEFAULT_PLAYWRIGHT_PATH;
}

function getChromePath() {
  return process.env.CHROME_EXECUTABLE_PATH || DEFAULT_CHROME_PATH;
}

function parseCliArgs(argv) {
  const opts = {
    baseUrl: null,
    tiers: ['1', '2', '3', '4'],
    filter: null,
    strict: false,
    judge: false,
    out: null,
    baseline: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--base-url') opts.baseUrl = argv[++i];
    else if (token === '--tiers') {
      const val = String(argv[++i] || '').trim();
      if (val === 'baseline') opts.tiers = ['4'];
      else opts.tiers = val.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (token === '--filter') {
      opts.filter = String(argv[++i] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (token === '--strict') opts.strict = true;
    else if (token === '--judge') opts.judge = true;
    else if (token === '--out') opts.out = argv[++i];
    else if (token === '--baseline') opts.baseline = argv[++i];
  }
  return opts;
}

function isLocalhostUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  } catch {
    return false;
  }
}

function makeTempStoreDir() {
  const preferredBase =
    process.env.E2E_TMP_DIR ||
    'C:/Users/LENOVO/.gemini/antigravity/scratch/teamwork_tmp';
  const suffix = `glt-e2e-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(preferredBase, { recursive: true });
    const dir = path.join(preferredBase, suffix);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    const fallbackDir = path.join(__dirname, `.tmp-${suffix}`);
    fs.mkdirSync(fallbackDir, { recursive: true });
    return fallbackDir;
  }
}

async function startIsolatedLocalServer() {
  const tmpDir = makeTempStoreDir();
  const tmpStoreFile = path.join(tmpDir, 'profiles.json');
  process.env.PROFILE_STORE_FILE_PATH = tmpStoreFile;

  const { createTranslatorServer } = await import(
    pathToFileURL(path.join(ROOT_DIR, 'server.js')).href
  );

  const encryptionKey =
    process.env.PROFILE_ENCRYPTION_KEY || 'e2e-test-encryption-key-32bytes!';
  const sessionSecret =
    process.env.PROFILE_SESSION_SECRET || 'e2e-test-session-secret-32bytes!';

  const { server } = createTranslatorServer({
    profileStoreOptions: {
      filePath: tmpStoreFile,
      encryptionKey,
      sessionSecret,
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    tmpDir,
    tmpStoreFile,
    close: async () => {
      await new Promise((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function attachPageTelemetry(page, bucket) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      bucket.consoleErrors.push({
        ts: Date.now(),
        text: msg.text(),
      });
    }
  });
  page.on('pageerror', (err) => {
    bucket.pageErrors.push({
      ts: Date.now(),
      message: err?.message || String(err),
    });
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      bucket.httpErrors.push({
        ts: Date.now(),
        status: res.status(),
        url: res.url(),
      });
    }
  });
}

async function addObserverInitScript(context) {
  await context.addInitScript(() => {
    const contexts = [];
    window.__e2eAudioContexts = contexts;
    for (const key of ['AudioContext', 'webkitAudioContext']) {
      const Orig = window[key];
      if (!Orig) continue;
      function WrappedAudioContext(...args) {
        const ctx = new Orig(...args);
        contexts.push(ctx);
        return ctx;
      }
      WrappedAudioContext.prototype = Orig.prototype;
      Object.setPrototypeOf(WrappedAudioContext, Orig);
      window[key] = WrappedAudioContext;
    }

    window.__e2eLastCopiedText = null;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = async (text) => {
          window.__e2eLastCopiedText = String(text);
          try {
            return await origWrite(text);
          } catch {
            return undefined;
          }
        };
      }
    } catch {}
  });
}

async function openFreshPage(browser, baseUrl, extraOptions = {}) {
  const contextOptions = {
    permissions: ['microphone', 'clipboard-read', 'clipboard-write'],
    ...extraOptions,
  };
  const context = await browser.newContext(contextOptions);
  await addObserverInitScript(context);
  const page = await context.newPage();
  const telemetry = {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
  };
  attachPageTelemetry(page, telemetry);
  const loadStart = Date.now();
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#profileBar .profile-select', { timeout: 20000 });
  const loadMs = Date.now() - loadStart;
  return { context, page, telemetry, loadMs };
}

async function openSessionDetails(page) {
  const isOpen = await page.$eval('#sessionDetails', (el) => Boolean(el.open));
  if (!isOpen) {
    await page.click('#btnOpenSettings');
    await page.waitForFunction(
      () => document.querySelector('#sessionDetails')?.open === true,
      null,
      { timeout: 5000 }
    );
  }
}

async function setRangeSlider(page, selector, val) {
  await page.$eval(
    selector,
    (el, v) => {
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    },
    val
  );
}

async function openSalesContextDetails(page) {
  const exists = await page.locator('#salesContextDetails').count();
  if (!exists) return false;
  const isOpen = await page.$eval('#salesContextDetails', (el) => Boolean(el.open));
  if (!isOpen) {
    await page.click('#salesContextSummary');
    await page.waitForFunction(
      () => document.querySelector('#salesContextDetails')?.open === true,
      null,
      { timeout: 5000 }
    );
  }
  return true;
}

async function triggerEphemeralTokenViaMicUi(page) {
  const tokenTimeoutErrs = [];
  let req = null;
  let res = null;

  // 1) M2 prefetch-on-load path: glt_sales_context_v1 is persisted in localStorage,
  // so reloading lets loadInitialConfig() -> maybePrefetchEphemeralToken() send POST /api/ephemeral-token.
  const reloadReqPromise = page
    .waitForRequest(
      (r) => r.url().includes('/api/ephemeral-token') && r.method() === 'POST',
      { timeout: 8000 }
    )
    .catch((err) => {
      tokenTimeoutErrs.push(err?.message || String(err));
      return null;
    });
  const reloadResPromise = page
    .waitForResponse(
      (r) =>
        r.url().includes('/api/ephemeral-token') &&
        r.request().method() === 'POST',
      { timeout: 8000 }
    )
    .catch((err) => {
      tokenTimeoutErrs.push(err?.message || String(err));
      return null;
    });

  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
    await page
      .waitForSelector('#profileBar .profile-select', { timeout: 15000 })
      .catch(() => {});
    await page
      .waitForLoadState('networkidle', { timeout: 5000 })
      .catch(() => {});
  } catch (err) {
    tokenTimeoutErrs.push(err?.message || String(err));
  }

  [req, res] = await Promise.all([reloadReqPromise, reloadResPromise]);

  // 2) Fallback for M1 (or prefetch disabled): stub silent 16 kHz MediaStream and click #btnToggleMic.
  if (!req || !res) {
    await page.evaluate(() => {
      if (!navigator.mediaDevices) {
        Object.defineProperty(navigator, 'mediaDevices', {
          value: {},
          configurable: true,
        });
      }
      window.__e2eOrigGetUserMedia = navigator.mediaDevices.getUserMedia;
      navigator.mediaDevices.getUserMedia = async () => {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const ctx = new Ctx({ sampleRate: 16000 });
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        const dest = ctx.createMediaStreamDestination();
        window.__e2eDummyMicCtx = ctx;
        return dest.stream;
      };
    });
    try {
      const micReqPromise = page
        .waitForRequest(
          (r) =>
            r.url().includes('/api/ephemeral-token') && r.method() === 'POST',
          { timeout: 10000 }
        )
        .catch((err) => {
          tokenTimeoutErrs.push(err?.message || String(err));
          return null;
        });
      const micResPromise = page
        .waitForResponse(
          (r) =>
            r.url().includes('/api/ephemeral-token') &&
            r.request().method() === 'POST',
          { timeout: 10000 }
        )
        .catch((err) => {
          tokenTimeoutErrs.push(err?.message || String(err));
          return null;
        });

      await page.click('#btnToggleMic');
      [req, res] = await Promise.all([micReqPromise, micResPromise]);

      await page
        .waitForFunction(
          () => document.querySelector('#btnToggleMic')?.disabled === false,
          null,
          { timeout: 10000 }
        )
        .catch(() => {});

      const isPressed = await page
        .$eval(
          '#btnToggleMic',
          (el) => el.getAttribute('aria-pressed') === 'true'
        )
        .catch(() => false);
      if (isPressed) {
        await page.click('#btnToggleMic').catch(() => {});
        await page
          .waitForFunction(
            () =>
              document
                .querySelector('#btnToggleMic')
                ?.getAttribute('aria-pressed') === 'false',
            null,
            { timeout: 6000 }
          )
          .catch(() => {});
      }
    } catch (err) {
      tokenTimeoutErrs.push(err?.message || String(err));
    } finally {
      await page
        .evaluate(async () => {
          if (window.__e2eDummyMicCtx) {
            await window.__e2eDummyMicCtx.close().catch(() => {});
            delete window.__e2eDummyMicCtx;
          }
          if (
            window.__e2eOrigGetUserMedia !== undefined &&
            navigator.mediaDevices
          ) {
            navigator.mediaDevices.getUserMedia = window.__e2eOrigGetUserMedia;
            delete window.__e2eOrigGetUserMedia;
          }
        })
        .catch(() => {});
    }
  }

  await openSalesContextDetails(page).catch(() => false);
  const storedContext = await page
    .evaluate(() => {
      try {
        return JSON.parse(localStorage.getItem('glt_sales_context_v1') || 'null');
      } catch {
        return null;
      }
    })
    .catch(() => null);

  if (!req || !res) {
    return {
      reqStatus: 0,
      reqBody: null,
      resBody: {},
      storedContext,
      error:
        tokenTimeoutErrs.join('; ') || 'No POST /api/ephemeral-token observed',
    };
  }

  let reqBody = null;
  try {
    reqBody = req.postDataJSON();
  } catch {}
  const resBody = await res.json().catch(() => ({}));
  return {
    reqStatus: res.status(),
    reqBody,
    resBody,
    storedContext,
  };
}

function normalizeViTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/^[.\s…"'“”]+|[.\s…"'“”]+$/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0 && !['à', 'ừm', 'ờ', 'ạ', 'nhé'].includes(w));
}

function tokenOverlapScore(expected, actual) {
  const expTokens = normalizeViTokens(expected);
  const actSet = new Set(normalizeViTokens(actual));
  if (expTokens.length === 0) return actual ? 0 : 1;
  const hits = expTokens.filter((t) => actSet.has(t)).length;
  return hits / expTokens.length;
}

function verifyBurstOrder(inputs, vnItems, enItems) {
  const failures = [];
  if (vnItems.length !== inputs.length) {
    failures.push(`Expected ${inputs.length} VN cards in order, got ${vnItems.length}`);
  }
  if (enItems.length !== inputs.length) {
    failures.push(`Expected ${inputs.length} EN cards in order, got ${enItems.length}`);
  }
  const count = Math.min(inputs.length, vnItems.length);
  for (let i = 0; i < count; i++) {
    const actualVn = vnItems[i]?.rawText || vnItems[i]?.text || '';
    const scores = inputs.map((inp) => tokenOverlapScore(inp, actualVn));
    const selfScore = scores[i];
    const bestIdx = scores.indexOf(Math.max(...scores));
    if (selfScore < 0.5) {
      failures.push(
        `Burst VN turn #${i + 1} mismatch (overlap=${selfScore.toFixed(2)}): expected "${inputs[i]}", got "${actualVn}"`
      );
    } else if (bestIdx !== i && scores[bestIdx] > selfScore) {
      failures.push(
        `Burst VN turn #${i + 1} out of order (matched input #${bestIdx + 1}): "${actualVn}"`
      );
    }
  }
  for (let i = 0; i < Math.min(inputs.length, enItems.length); i++) {
    const actualEn = enItems[i]?.rawText || enItems[i]?.text || '';
    if (!actualEn.trim()) {
      failures.push(`Burst EN turn #${i + 1} is empty`);
    }
  }
  return failures;
}

function mergeTelemetry(target, source) {
  if (!target || !source) return;
  if (Array.isArray(source.consoleErrors)) {
    target.consoleErrors.push(...source.consoleErrors);
  }
  if (Array.isArray(source.pageErrors)) {
    target.pageErrors.push(...source.pageErrors);
  }
  if (Array.isArray(source.httpErrors)) {
    target.httpErrors.push(...source.httpErrors);
  }
}

function filterUnexpectedTelemetry(telemetry, check) {
  const pageErrors = telemetry?.pageErrors || [];
  const rawHttp = telemetry?.httpErrors || [];
  const rawConsole = telemetry?.consoleErrors || [];

  const isAllowedHttp = (err) => {
    const urlPath = (() => {
      try {
        return new URL(err.url).pathname;
      } catch {
        return err.url || '';
      }
    })();
    if (check.kind === 'local_token_500_recovery') {
      return (
        err.status === 500 &&
        (urlPath === '/api/ephemeral-token' || urlPath === '/api/translate')
      );
    }
    if (check.kind === 'api_invalid_model_check') {
      return (
        err.status >= 400 &&
        err.status < 500 &&
        urlPath === '/api/ephemeral-token'
      );
    }
    if (check.kind === 'api_locked_token_403_check') {
      return err.status === 403 && urlPath === '/api/ephemeral-token';
    }
    if (check.kind === 'capability_translate_endpoint_empty') {
      return (
        err.status >= 400 && err.status < 500 && urlPath === '/api/translate'
      );
    }
    if (check.kind === 'local_profile_pin_lockout') {
      return (
        (err.status === 401 || err.status === 403 || err.status === 429) &&
        urlPath.startsWith('/api/profiles')
      );
    }
    return false;
  };

  const unexpectedHttp = rawHttp.filter((e) => !isAllowedHttp(e));
  const hasExpectedHttpFault = rawHttp.some((e) => isAllowedHttp(e));

  const unexpectedConsole = rawConsole.filter((e) => {
    if (hasExpectedHttpFault && unexpectedHttp.length === 0) {
      if (/Failed to load resource/i.test(e.text || '')) return false;
    }
    return true;
  });

  return { pageErrors, unexpectedConsole, unexpectedHttp };
}

function applyStrictTelemetryGate(result, telemetry, check, strict) {
  const safeTel = telemetry || {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
  };
  const summary = {
    consoleErrors: safeTel.consoleErrors.length,
    pageErrors: safeTel.pageErrors.length,
    httpErrors: safeTel.httpErrors.length,
  };
  const enriched = {
    ...result,
    telemetry: summary,
  };
  if (
    strict &&
    result.status !== 'skipped_live_safety' &&
    result.status !== 'capability_missing'
  ) {
    const { pageErrors, unexpectedConsole, unexpectedHttp } =
      filterUnexpectedTelemetry(safeTel, check);
    if (
      pageErrors.length > 0 ||
      unexpectedConsole.length > 0 ||
      unexpectedHttp.length > 0
    ) {
      const telMsg = `Unexpected telemetry: console=${unexpectedConsole.length}, page=${pageErrors.length}, http=${unexpectedHttp.length}`;
      enriched.status = 'fail';
      enriched.detail = enriched.detail
        ? `${enriched.detail}; ${telMsg}`
        : telMsg;
      enriched.telemetryDetails = {
        pageErrors,
        unexpectedConsole,
        unexpectedHttp,
      };
    }
  }
  return enriched;
}

async function runReconnectContextCheck(page, check) {
  const turn1 =
    check.turn1 || 'Sản phẩm chủ lực bên em là nền tảng CRM tên NovaDesk.';
  const turn2 =
    check.turn2 || 'Nền tảng đó giúp theo dõi KPI từng nhân viên theo ngày.';

  const tokenResponses = [];
  const onTokenResponse = (res) => {
    try {
      if (
        res.url().includes('/api/ephemeral-token') &&
        res.request().method() === 'POST'
      ) {
        tokenResponses.push(res.status());
      }
    } catch {}
  };
  page.on('response', onTokenResponse);

  const failures = [];
  let r1 = null;
  let r2 = null;
  let historyLen = 0;

  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('#profileBar .profile-select', { timeout: 15000 });
    await page
      .waitForLoadState('networkidle', { timeout: 5000 })
      .catch(() => {});

    await openSessionDetails(page);
    await page.evaluate(() => {
      if (!navigator.mediaDevices) {
        Object.defineProperty(navigator, 'mediaDevices', {
          value: {},
          configurable: true,
        });
      }
      window.__e2eOrigGetUserMedia = navigator.mediaDevices.getUserMedia;
      navigator.mediaDevices.getUserMedia = async () => {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const ctx = new Ctx({ sampleRate: 16000 });
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        const dest = ctx.createMediaStreamDestination();
        window.__e2eDummyMicCtx = ctx;
        return dest.stream;
      };
    });

    await page.click('#btnToggleMic');
    let micActive = false;
    try {
      await page.waitForFunction(
        () => {
          const btn = document.querySelector('#btnToggleMic');
          const badge = document.querySelector('#connectionBadge');
          if (badge?.dataset?.state === 'error') return true;
          return btn?.getAttribute('aria-pressed') === 'true';
        },
        null,
        { timeout: 15000 }
      );
      micActive = await page.$eval(
        '#btnToggleMic',
        (el) => el.getAttribute('aria-pressed') === 'true'
      );
    } catch {
      failures.push('Timed out waiting for mic active on initial live connect');
    }

    if (tokenResponses.length === 0) {
      failures.push('No POST /api/ephemeral-token response observed');
    } else {
      if (tokenResponses.some((s) => s >= 400)) {
        failures.push(
          `POST /api/ephemeral-token returned error HTTP status(es): [${tokenResponses.join(',')}]`
        );
      }
      if (!tokenResponses.some((s) => s === 200)) {
        failures.push(
          `Expected at least one 200 POST /api/ephemeral-token, got [${tokenResponses.join(',')}]`
        );
      }
    }

    if (!micActive) {
      const msg = await page.textContent('#connectionText').catch(() => '');
      failures.push(`Mic did not reach active state: ${msg || 'unknown'}`);
    }

    r1 = await submitTextTurn(page, turn1);
    if (!r1.en || r1.errorTriggered || r1.timedOut) {
      failures.push('Turn 1 failed or timed out');
    } else if (!/NovaDesk/i.test(r1.en)) {
      failures.push(`Turn 1 EN missing NovaDesk: "${r1.en}"`);
    }

    for (const nextModel of [
      'gemini-3.8-live-extended-thinking',
      'gemini-3.8-live',
    ]) {
      await page.selectOption('#modelSelect', nextModel);
      let badgeReached = false;
      try {
        await page.waitForFunction(
          () => {
            const st = document.querySelector('#connectionBadge')?.dataset?.state;
            return st === 'active' || st === 'error';
          },
          null,
          { timeout: 15000 }
        );
        badgeReached = true;
      } catch {
        failures.push(
          `Timed out waiting for #connectionBadge active/error after switch to ${nextModel}`
        );
      }
      if (badgeReached) {
        const badgeAfter = await page.$eval(
          '#connectionBadge',
          (e) => e.dataset.state
        );
        if (badgeAfter === 'error') {
          const msg = await page.textContent('#connectionText');
          failures.push(
            `Connection entered error on reconnect to ${nextModel}: ${msg}`
          );
        }
      }
    }

    if (tokenResponses.some((s) => s >= 400)) {
      failures.push(
        `Token error observed during reconnect: [${tokenResponses.join(',')}]`
      );
    }

    const midSnap = await readTranscriptSnapshot(page);
    if (midSnap.vnItems.length < 1 || midSnap.enItems.length < 1) {
      failures.push(
        `Transcript lost after reconnect (vn=${midSnap.vnItems.length}, en=${midSnap.enItems.length})`
      );
    }

    const translateReqPromise = page
      .waitForRequest(
        (r) => r.url().includes('/api/translate') && r.method() === 'POST',
        { timeout: 15000 }
      )
      .catch(() => null);
    r2 = await submitTextTurn(page, turn2);
    const translateReq = await translateReqPromise;
    if (!translateReq) {
      failures.push('POST /api/translate request not observed for Turn 2');
    } else {
      const translateBody = translateReq.postDataJSON();
      const sentHistory = Array.isArray(translateBody?.history)
        ? translateBody.history
        : [];
      historyLen = sentHistory.length;
      if (
        historyLen < 1 ||
        !String(sentHistory[0]?.vn || '').includes('NovaDesk')
      ) {
        failures.push(
          `POST /api/translate missing Turn 1 NovaDesk history: ${JSON.stringify(sentHistory)}`
        );
      }
    }
    if (!r2.en || r2.errorTriggered || r2.timedOut) {
      failures.push('Turn 2 failed or timed out');
    } else if (!/NovaDesk|platform|CRM/i.test(r2.en)) {
      failures.push(
        `Turn 2 EN missed NovaDesk/platform/CRM referent: "${r2.en}"`
      );
    }
  } finally {
    page.off('response', onTokenResponse);
    try {
      const pressed = await page.$eval(
        '#btnToggleMic',
        (el) => el.getAttribute('aria-pressed') === 'true'
      );
      if (pressed) {
        await page.click('#btnToggleMic');
        await page.waitForFunction(
          () =>
            document
              .querySelector('#btnToggleMic')
              ?.getAttribute('aria-pressed') === 'false',
          null,
          { timeout: 6000 }
        );
      }
    } catch {}
    await page
      .evaluate(async () => {
        if (window.__e2eDummyMicCtx) {
          await window.__e2eDummyMicCtx.close().catch(() => {});
          delete window.__e2eDummyMicCtx;
        }
        if (
          window.__e2eOrigGetUserMedia !== undefined &&
          navigator.mediaDevices
        ) {
          navigator.mediaDevices.getUserMedia = window.__e2eOrigGetUserMedia;
          delete window.__e2eOrigGetUserMedia;
        }
      })
      .catch(() => {});
  }

  return {
    id: check.id,
    feature: check.feature || check.features?.join(','),
    title: check.title,
    status: failures.length ? 'fail' : 'pass',
    detail:
      failures.join('; ') ||
      `tokens=[${tokenResponses.join(',')}], historyLen=${historyLen} | ${r1?.en} | ${r2?.en}`,
  };
}

async function unlockDefaultProfileUi(page, state, context = null) {
  const defaultBtn = page.locator('.profile-select[data-profile-id="default"]');
  await defaultBtn.waitFor({ state: 'visible', timeout: 10000 });

  // Check if already unlocked on this session
  const alreadyUnlocked = await page.evaluate(async () => {
    const res = await fetch('/api/profiles', { credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    const def = (data.profiles || []).find((p) => p.id === 'default');
    return Boolean(def?.isUnlocked);
  });
  if (alreadyUnlocked) return { unlocked: true, already: true };

  if (state.isLiveTarget && state.liveUnlockAttempted) {
    if (!state.liveUnlockSucceeded) {
      throw new Error(
        'Live default PIN unlock already failed once; aborting further live unlock attempts for safety.'
      );
    }
  }

  const pin = state.isLiveTarget
    ? process.env.E2E_LIVE_PIN || '512005'
    : process.env.E2E_DEFAULT_PIN || '512005';

  if (state.isLiveTarget) {
    state.liveUnlockAttempted = true;
  }

  await defaultBtn.click();
  await page.waitForSelector('#profileUnlockConfirm:not([hidden])', {
    timeout: 5000,
  });
  await page.fill('#profileUnlockPinInput', pin);
  await page.click('#btnConfirmUnlockProfile');

  const outcome = await Promise.race([
    page
      .waitForSelector('#profileUnlockConfirm', { state: 'hidden', timeout: 12000 })
      .then(() => ({ ok: true })),
    page
      .waitForSelector('#profileUnlockError:not([hidden])', { timeout: 12000 })
      .then(async () => ({
        ok: false,
        error: await page.textContent('#profileUnlockError'),
      })),
  ]);

  if (!outcome.ok) {
    if (state.isLiveTarget) state.liveUnlockSucceeded = false;
    throw new Error(`PIN unlock failed: ${outcome.error}`);
  }
  if (state.isLiveTarget) state.liveUnlockSucceeded = true;
  if (context && !state.cachedStorageState) {
    state.cachedStorageState = await context.storageState();
  }
  return { unlocked: true, already: false };
}

function parseLatencyRowText(text) {
  // Expected: "526 ms (Tổng: 5666 ms)"
  const m = String(text || '').match(/(\d+)\s*ms\s*\(Tổng:\s*(\d+)\s*ms\)/i);
  if (!m) return { firstByteMs: null, totalTurnMs: null };
  return {
    firstByteMs: Number(m[1]),
    totalTurnMs: Number(m[2]),
  };
}

async function readAudioContextSummary(page) {
  return page.evaluate(() => {
    const list = window.__e2eAudioContexts || [];
    return list.map((ctx) => ({
      state: ctx.state,
      currentTime: Number((ctx.currentTime || 0).toFixed(3)),
      sampleRate: ctx.sampleRate || null,
    }));
  });
}

async function readTranscriptSnapshot(page) {
  return page.evaluate(() => {
    const vnItems = [
      ...document.querySelectorAll('#vnTranscriptBox .utterance-item'),
    ].map((el) => ({
      vnState: el.dataset.vnState || null,
      text: el.querySelector('.utterance-text')?.textContent?.trim() || '',
      rawText: el.dataset.rawText || '',
    }));

    const enItems = [
      ...document.querySelectorAll('#enTranscriptBox .utterance-item'),
    ].map((el) => ({
      enState: el.dataset.enState || null,
      text: el.querySelector('.utterance-text')?.textContent?.trim() || '',
      rawText: el.dataset.rawText || '',
      hasHighlightSpans: Boolean(
        el.querySelector('.word-active, .word-spoken, .word-upcoming')
      ),
    }));

    const latencyRows = [
      ...document.querySelectorAll('#latencyList .latency-row'),
    ].map((el) => ({
      preview: el.children[0]?.textContent?.trim() || '',
      timing: el.children[1]?.textContent?.trim() || '',
    }));

    const pendingBox = document.querySelector('#vnPendingBox');
    const pendingText =
      document.querySelector('#vnLiveBufferText')?.textContent?.trim() || '';

    return {
      vnItems,
      enItems,
      latencyRows,
      avgLatency:
        document.querySelector('#avgLatencyLabel')?.textContent?.trim() || '',
      enStatusTag:
        document.querySelector('#enStatusTag')?.textContent?.trim() || '',
      vnStatusTag:
        document.querySelector('#vnStatusTag')?.textContent?.trim() || '',
      connectionState:
        document.querySelector('#connectionBadge')?.dataset?.state || '',
      connectionText:
        document.querySelector('#connectionText')?.textContent?.trim() || '',
      pendingHidden: pendingBox ? Boolean(pendingBox.hidden) : true,
      pendingText,
      copyDisabled: Boolean(
        document.querySelector('#btnCopyTranslation')?.disabled
      ),
    };
  });
}

async function submitTextTurn(page, text, options = {}) {
  const timeoutMs = options.timeoutMs || 30000;
  const settlePlaybackMs = options.settlePlaybackMs ?? 3200;

  await openSessionDetails(page);
  const before = await readTranscriptSnapshot(page);
  const prevVnCount = before.vnItems.length;
  const prevEnCount = before.enItems.length;
  const prevLatCount = before.latencyRows.length;

  const prevBadgeState = before.connectionState;
  await page.fill('#quickTextInput', text);
  const submitAt = Date.now();
  await page.click('#quickTextForm button[type="submit"]');

  if (options.expectFilteredOnly) {
    await page.waitForTimeout(450);
    const snap = await readTranscriptSnapshot(page);
    return {
      input: text,
      filteredLocally: snap.enItems.length === prevEnCount,
      vnStatusTag: snap.vnStatusTag,
      snapshot: snap,
    };
  }

  let timedOut = false;
  let errorTriggered = false;
  try {
    await page.waitForFunction(
      ({ expectedLat, expectedEn, wasError }) => {
        const badgeState =
          document.querySelector('#connectionBadge')?.dataset?.state;
        const latCount = document.querySelectorAll(
          '#latencyList .latency-row'
        ).length;
        const enCount = document.querySelectorAll(
          '#enTranscriptBox .utterance-item'
        ).length;
        if (!wasError && badgeState === 'error') return true;
        return latCount >= expectedLat && enCount >= expectedEn;
      },
      {
        expectedLat: prevLatCount + 1,
        expectedEn: prevEnCount + 1,
        wasError: prevBadgeState === 'error',
      },
      { timeout: timeoutMs }
    );
  } catch {
    timedOut = true;
  }

  const completedAt = Date.now();
  const afterComplete = await readTranscriptSnapshot(page);
  if (prevBadgeState !== 'error' && afterComplete.connectionState === 'error') {
    errorTriggered = true;
  }

  // Wait up to settlePlaybackMs for the new EN card to finish speaking -> played
  if (!timedOut && !errorTriggered && settlePlaybackMs > 0) {
    try {
      await page.waitForFunction(
        (idx) => {
          const cards = document.querySelectorAll(
            '#enTranscriptBox .utterance-item'
          );
          const card = cards[idx];
          return card && card.dataset.enState === 'played';
        },
        prevEnCount,
        { timeout: settlePlaybackMs }
      );
    } catch {
      // In pre-fix baseline, AudioContext suspended leaves cards in speaking/queued!
    }
  }

  const snap = await readTranscriptSnapshot(page);
  const audioContexts = await readAudioContextSummary(page);
  const latestLatRow = snap.latencyRows[0] || null;
  const parsedLat = parseLatencyRowText(latestLatRow?.timing);
  const wallMs = completedAt - submitAt;
  const queueWaitMs =
    parsedLat.totalTurnMs !== null
      ? Math.max(0, wallMs - parsedLat.totalTurnMs)
      : null;

  const newVn = snap.vnItems[prevVnCount] || null;
  const newEn = snap.enItems[prevEnCount] || null;
  const inputValueAfter = await page.inputValue('#quickTextInput');

  return {
    input: text,
    vn: newVn?.text || '',
    vnState: newVn?.vnState || null,
    en: newEn?.rawText || newEn?.text || '',
    enVisibleText: newEn?.text || '',
    enState: newEn?.enState || null,
    stuckCard: Boolean(newEn && newEn.enState !== 'played'),
    timedOut,
    errorTriggered,
    connectionState: snap.connectionState,
    connectionText: snap.connectionText,
    firstByteMs: parsedLat.firstByteMs,
    totalTurnMs: parsedLat.totalTurnMs,
    wallMs,
    queueWaitMs,
    pendingHiddenAfter: snap.pendingHidden,
    pendingTextAfter: snap.pendingText,
    audioContextStates: audioContexts.map((c) => c.state),
    audioContexts,
    inputCleared: inputValueAfter === '',
    vnCountAfter: snap.vnItems.length,
    enCountAfter: snap.enItems.length,
    latCountAfter: snap.latencyRows.length,
    snapshot: snap,
  };
}

async function submitBurstTurns(page, texts, options = {}) {
  const timeoutMs = options.timeoutMs || 45000;
  await openSessionDetails(page);
  const before = await readTranscriptSnapshot(page);
  const prevVnCount = before.vnItems.length;
  const prevEnCount = before.enItems.length;
  const prevLatCount = before.latencyRows.length;
  const count = texts.length;

  const burstStart = Date.now();
  for (let i = 0; i < count; i++) {
    await page.fill('#quickTextInput', texts[i]);
    await page.click('#quickTextForm button[type="submit"]');
    if (options.interSubmitDelayMs) {
      await page.waitForTimeout(options.interSubmitDelayMs);
    } else {
      await page.waitForTimeout(120);
    }
    if (i === 0 && options.onMidBurst) {
      await options.onMidBurst();
    }
  }

  let timedOut = false;
  try {
    await page.waitForFunction(
      ({ expectedLat, expectedEn }) => {
        const latCount = document.querySelectorAll(
          '#latencyList .latency-row'
        ).length;
        const enCount = document.querySelectorAll(
          '#enTranscriptBox .utterance-item'
        ).length;
        return latCount >= expectedLat && enCount >= expectedEn;
      },
      { expectedLat: prevLatCount + count, expectedEn: prevEnCount + count },
      { timeout: timeoutMs }
    );
  } catch {
    timedOut = true;
  }

  // Wait briefly for playback cards to settle
  try {
    await page.waitForFunction(
      ({ fromIdx, total }) => {
        const cards = [
          ...document.querySelectorAll('#enTranscriptBox .utterance-item'),
        ].slice(fromIdx, fromIdx + total);
        return (
          cards.length === total &&
          cards.every((c) => c.dataset.enState === 'played')
        );
      },
      { fromIdx: prevEnCount, total: count },
      { timeout: 5000 }
    );
  } catch {}

  const snap = await readTranscriptSnapshot(page);
  const audioContexts = await readAudioContextSummary(page);
  const totalBurstMs = Date.now() - burstStart;
  const vnSlice = snap.vnItems.slice(prevVnCount);
  const enSlice = snap.enItems.slice(prevEnCount);
  const stuckCards = enSlice.filter((c) => c.enState !== 'played').length;

  return {
    inputs: texts,
    vnItems: vnSlice,
    enItems: enSlice,
    newLatencyRows: snap.latencyRows.slice(
      0,
      Math.max(0, snap.latencyRows.length - prevLatCount)
    ),
    timedOut,
    totalBurstMs,
    stuckCards,
    pendingHiddenAfter: snap.pendingHidden,
    pendingTextAfter: snap.pendingText,
    audioContextStates: audioContexts.map((c) => c.state),
    snapshot: snap,
  };
}

async function detectCapabilities(browser, baseUrl) {
  const { context, page } = await openFreshPage(browser, baseUrl);
  try {
    const domCaps = await page.evaluate(() => {
      const q = (sel) => Boolean(document.querySelector(sel));
      return {
        salesContextUi: q(
          '#salesContextDrawer, #salesContextForm, #salesCompanyInput, #btnSalesContext, [data-sales-context]'
        ),
        salesRegisterSelect: q(
          '#salesRegisterSelect, #registerSelect, [name="salesRegister"]'
        ),
        glossaryInput: q(
          '#salesGlossaryInput, #glossaryInput, [name="glossaryTerms"], #glossaryTermsInput'
        ),
        directionToggle: q(
          '#btnDirTwoWay, #btnToggleDirection, #directionToggle, #translationDirection'
        ),
        sessionResumptionMarker: Boolean(
          document.querySelector('script[src*="turn-manager"]')
        ),
      };
    });

    const apiTranslateProbe = await page.evaluate(async () => {
      try {
        const res = await fetch('/api/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        return res.status !== 404;
      } catch {
        return false;
      }
    });

    let turnManagerPresent = false;
    try {
      const res = await fetch(`${baseUrl}/turn-manager.js`);
      turnManagerPresent = res.status === 200;
    } catch {}

    return {
      ...domCaps,
      apiTranslateEndpoint: apiTranslateProbe,
      translatePreviewTextSupport: apiTranslateProbe,
      sessionResumptionUiOrTelemetry:
        domCaps.sessionResumptionMarker || turnManagerPresent,
      micTimeoutGuard: turnManagerPresent,
    };
  } finally {
    await context.close();
  }
}

async function runFakeMicProbe(
  playwright,
  baseUrl,
  wavFilename,
  state,
  extraSetupOrOpts = null
) {
  const wavAbs = path.join(FIXTURES_DIR, wavFilename);
  if (!fs.existsSync(wavAbs)) {
    throw new Error(`Missing WAV fixture: ${wavAbs}`);
  }

  const opts =
    typeof extraSetupOrOpts === 'function'
      ? { extraSetup: extraSetupOrOpts }
      : extraSetupOrOpts || {};

  const browser = await playwright.chromium.launch({
    executablePath: getChromePath(),
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      `--use-file-for-fake-audio-capture=${wavAbs}%noloop`,
    ],
  });

  const telemetry = {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
  };

  try {
    const context = await browser.newContext({
      permissions: ['microphone', 'clipboard-read', 'clipboard-write'],
      ...(state.cachedStorageState ? { storageState: state.cachedStorageState } : {}),
    });
    await addObserverInitScript(context);
    const page = await context.newPage();
    attachPageTelemetry(page, telemetry);

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('#profileBar .profile-select', { timeout: 20000 });

    await unlockDefaultProfileUi(page, state, context);
    if (opts.extraSetup) {
      await opts.extraSetup(page);
    }

    const startClickMs = Date.now();
    await page.click('#btnToggleMic');

    let micStarted = false;
    let micConnectError = null;
    try {
      await page.waitForFunction(
        () => {
          const btn = document.querySelector('#btnToggleMic');
          const badge = document.querySelector('#connectionBadge');
          if (badge?.dataset?.state === 'error') return true;
          return btn?.getAttribute('aria-pressed') === 'true';
        },
        null,
        { timeout: 15000 }
      );
      micStarted = await page.$eval(
        '#btnToggleMic',
        (el) => el.getAttribute('aria-pressed') === 'true'
      );
      if (!micStarted) {
        micConnectError = await page.textContent('#connectionText');
      }
    } catch {
      micConnectError = `Timeout waiting for mic active (label="${await page.textContent('#micBtnLabel')}")`;
    }

    const micConnectMs = Date.now() - startClickMs;

    const expectedTurns = wavFilename === 's5_unfinished_pause.wav' ? 2 : 1;
    let timedOut = false;
    let partialTurnTimeout = false;
    let observedSpeaking = false;
    let audioContextsDuringSpeaking = [];
    let onSpeakingResult = null;
    let afterSettleResult = null;
    let audioContextsBeforeStop = [];

    if (micStarted) {
      if (opts.onSpeaking) {
        try {
          await page.waitForFunction(
            () => {
              const speaking = document.querySelector(
                '#enTranscriptBox .utterance-item[data-en-state="speaking"]'
              );
              const ctxs = window.__e2eAudioContexts || [];
              return Boolean(speaking) && ctxs.some((c) => c.state === 'running');
            },
            null,
            { timeout: 28000 }
          );
          observedSpeaking = true;
        } catch {}
        audioContextsDuringSpeaking = await readAudioContextSummary(page);
        onSpeakingResult = await opts.onSpeaking(page, {
          observedSpeaking,
          audioContextsDuringSpeaking,
          telemetry,
        });
      }

      if (!opts.skipPlaybackSettle) {
        try {
          await page.waitForFunction(
            (minCount) => {
              const enCount = document.querySelectorAll(
                '#enTranscriptBox .utterance-item'
              ).length;
              const latCount = document.querySelectorAll(
                '#latencyList .latency-row'
              ).length;
              return enCount >= minCount && latCount >= minCount;
            },
            expectedTurns,
            { timeout: expectedTurns > 1 ? 34000 : 28000 }
          );
        } catch {
          const enCount = await page.$$eval(
            '#enTranscriptBox .utterance-item',
            (els) => els.length
          );
          if (enCount === 0) timedOut = true;
          else if (expectedTurns > 1 && enCount < expectedTurns) {
            partialTurnTimeout = true;
          }
        }

        // Wait for ALL rendered EN cards to complete playback -> 'played'
        try {
          await page.waitForFunction(
            () => {
              const cards = [
                ...document.querySelectorAll('#enTranscriptBox .utterance-item'),
              ];
              return (
                cards.length > 0 &&
                cards.every((c) => c.dataset.enState === 'played')
              );
            },
            null,
            { timeout: expectedTurns > 1 ? 10000 : 5000 }
          );
        } catch {}
      }

      if (opts.afterSettle) {
        afterSettleResult = await opts.afterSettle(page);
      }

      audioContextsBeforeStop = await readAudioContextSummary(page);

      // Stop mic
      const stillPressed = await page.$eval(
        '#btnToggleMic',
        (el) => el.getAttribute('aria-pressed') === 'true'
      );
      if (stillPressed) {
        await page.click('#btnToggleMic');
        await page.waitForFunction(
          () =>
            document.querySelector('#btnToggleMic')?.getAttribute('aria-pressed') ===
            'false',
          null,
          { timeout: 6000 }
        );
      }
    }

    const snap = await readTranscriptSnapshot(page);
    const audioContextsAfterStop = await readAudioContextSummary(page);
    const micLabelAfterStop = await page.textContent('#micBtnLabel');
    const badgeAfterStop = await page.$eval(
      '#connectionBadge',
      (el) => el.dataset.state
    );

    return {
      wavFile: wavFilename,
      micStarted,
      micConnectMs,
      micConnectError,
      expectedTurns,
      timedOut,
      partialTurnTimeout,
      observedSpeaking,
      onSpeakingResult,
      afterSettleResult,
      vnItems: snap.vnItems,
      enItems: snap.enItems,
      latencyRows: snap.latencyRows,
      micLabelAfterStop: micLabelAfterStop?.trim(),
      badgeAfterStop,
      audioContextsDuringSpeaking,
      audioContextsBeforeStop,
      audioContextsAfterStop,
      audioContextStates: (micStarted
        ? audioContextsBeforeStop
        : audioContextsAfterStop
      ).map((c) => c.state),
      telemetry,
    };
  } finally {
    await browser.close();
  }
}

function evalTextAssertions(turnRes, assertions = {}) {
  const failures = [];
  if (assertions.nonEmptyEn && !turnRes.en) {
    failures.push('Empty English translation');
  }
  if (assertions.nonEmptyVn && !turnRes.vn) {
    failures.push('Empty Vietnamese transcript');
  }
  if (assertions.clearsInput && !turnRes.inputCleared) {
    failures.push('Expected #quickTextInput to clear after submit');
  }
  if (assertions.vnContains && !turnRes.vn.includes(assertions.vnContains)) {
    failures.push(`Expected VN transcript to include "${assertions.vnContains}"`);
  }
  if (assertions.vnStateTranslated && turnRes.vnState !== 'translated') {
    failures.push(`Expected data-vn-state="translated", got "${turnRes.vnState}"`);
  }
  if (assertions.validEnStates && !assertions.validEnStates.includes(turnRes.enState)) {
    failures.push(`Unexpected data-en-state="${turnRes.enState}"`);
  }
  if (assertions.vnNotStartsWith) {
    for (const prefix of assertions.vnNotStartsWith) {
      if (turnRes.vn.startsWith(prefix)) {
        failures.push(`VN transcript still starts with filler "${prefix}"`);
      }
    }
  }
  const regexGroups = [
    assertions.matchAny,
    assertions.matchAnySecond,
    assertions.matchAnyThird,
  ].filter(Boolean);
  for (const group of regexGroups) {
    if (!group.some((re) => re.test(turnRes.en))) {
      failures.push(
        `EN "${turnRes.en}" did not match any expected pattern: ${group.map(String).join(', ')}`
      );
    }
  }
  if (assertions.mustNotMatch) {
    for (const re of assertions.mustNotMatch) {
      if (re.test(turnRes.en)) {
        failures.push(`EN "${turnRes.en}" matched forbidden pattern ${re}`);
      }
    }
  }
  if (assertions.cleanPlayedDom && turnRes.enState === 'played') {
    if (/<|>/.test(turnRes.enVisibleText) && !turnRes.en.includes('<')) {
      failures.push('Unexpected HTML markup in played card');
    }
  }
  return failures;
}

async function runSingleCheck({
  check,
  browser,
  playwright,
  baseUrl,
  capabilities,
  state,
  strict,
}) {
  console.error(`[e2e] check ${check.id}: ${check.title}`);
  if (check.requiresCapability && !capabilities[check.requiresCapability]) {
    if (strict) {
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: 'fail',
        detail: `Missing required capability: ${check.requiresCapability}`,
      };
    }
    return {
      id: check.id,
      feature: check.feature,
      title: check.title,
      status: 'capability_missing',
      detail: `Deferred until M1/M2 implements ${check.requiresCapability}`,
    };
  }

  if (
    state.isLiveTarget &&
    (check.kind.startsWith('local_profile_') ||
      check.kind === 'local_token_500_recovery' ||
      check.kind === 'combo_local_profile_lifecycle')
  ) {
    return {
      id: check.id,
      feature: check.feature || check.features?.join(','),
      title: check.title,
      status: 'skipped_live_safety',
      detail: 'Skipped mutating/error-fault test on live URL',
    };
  }

  // Dedicated fake-mic checks
  if (
    check.kind === 'fake_mic' ||
    check.kind === 'fake_mic_stop_check' ||
    check.kind === 'combo_fake_mic_full' ||
    check.kind === 'combo_fake_mic_noise_gate' ||
    check.kind === 'combo_fake_mic_paused'
  ) {
    try {
      const probe = await runFakeMicProbe(
        playwright,
        baseUrl,
        check.wavFile,
        state,
        check.noiseGate
          ? {
              extraSetup: async (page) => {
                await openSessionDetails(page);
                await setRangeSlider(page, '#noiseGateSlider', check.noiseGate);
              },
            }
          : null
      );
      const failures = [];
      if (!probe.micStarted) failures.push(probe.micConnectError || 'Mic did not start');
      if (probe.timedOut) failures.push('Fake-mic translation timed out');
      if (probe.enItems.length === 0 || !probe.enItems[0]?.text) {
        failures.push('No English translation captured from fake-mic WAV');
      }

      const combinedVn = probe.vnItems
        .map((v) => v.rawText || v.text)
        .filter(Boolean)
        .join(' ')
        .trim();
      const combinedEn = probe.enItems
        .map((e) => e.rawText || e.text)
        .filter(Boolean)
        .join(' ')
        .trim();
      const combinedEnVisible = probe.enItems
        .map((e) => e.text)
        .filter(Boolean)
        .join(' ')
        .trim();
      const probeTurn = {
        vn: combinedVn,
        vnState:
          probe.vnItems.length > 0 &&
          probe.vnItems.every((v) => v.vnState === 'translated')
            ? 'translated'
            : probe.vnItems[probe.vnItems.length - 1]?.vnState || null,
        en: combinedEn,
        enVisibleText: combinedEnVisible,
        enState:
          probe.enItems.length > 0 &&
          probe.enItems.every((e) => e.enState === 'played')
            ? 'played'
            : probe.enItems[probe.enItems.length - 1]?.enState || null,
        inputCleared: true,
      };

      if (check.assertions) {
        failures.push(...evalTextAssertions(probeTurn, check.assertions));
      }

      if (check.wavFile === 's5_unfinished_pause.wav') {
        const hasClause2 =
          /100%|refund|money\s*back|full\s*refund|no\s*(?:fee|cost|charge)/i.test(
            combinedEn
          );
        if (!hasClause2) {
          failures.push(
            `s5_unfinished_pause.wav dropped Clause 2 (turns=${probe.enItems.length}, EN="${combinedEn}")`
          );
        } else if (probe.enItems.length < 2 && probe.partialTurnTimeout) {
          const hasClause1 = /14[\s-]*day|trial/i.test(combinedEn);
          if (!hasClause1) {
            failures.push(
              `s5_unfinished_pause.wav expected 2 turns, got ${probe.enItems.length}`
            );
          }
        }
      }

      if (check.kind === 'fake_mic_stop_check') {
        if (probe.micLabelAfterStop !== 'Bật mic') {
          failures.push(`Expected "Bật mic", got "${probe.micLabelAfterStop}"`);
        }
        if (probe.badgeAfterStop !== 'idle') {
          failures.push(`Expected badge "idle" after stop, got "${probe.badgeAfterStop}"`);
        }
        const micCtxsAfterStop = (probe.audioContextsAfterStop || []).filter(
          (c) => c.sampleRate === 16000
        );
        if (
          micCtxsAfterStop.length === 0 ||
          micCtxsAfterStop.some((c) => c.state !== 'closed')
        ) {
          failures.push(
            `Expected 16kHz micContext to be closed after stop, got ${JSON.stringify(probe.audioContextsAfterStop)}`
          );
        }
      }
      if (strict && probe.enItems.some((c) => c.enState !== 'played')) {
        failures.push('Fake-mic EN card stuck in speaking/queued');
      }
      if (strict) {
        const activeCtxs = probe.audioContextsBeforeStop || [];
        if (activeCtxs.length === 0) {
          failures.push('No AudioContext created during fake-mic session');
        } else {
          const nonRunning = activeCtxs.filter((c) => c.state !== 'running');
          if (nonRunning.length > 0) {
            failures.push(
              `AudioContext not running before stop: ${activeCtxs.map((c) => `${c.sampleRate || '?'}Hz:${c.state}`).join(',')}`
            );
          }
          const hasPlayback = activeCtxs.some(
            (c) =>
              c.state === 'running' &&
              (c.sampleRate === 24000 || activeCtxs.length >= 2)
          );
          if (!hasPlayback) {
            failures.push(
              `Playback AudioContext missing or not running: ${JSON.stringify(activeCtxs)}`
            );
          }
        }
      }
      return applyStrictTelemetryGate(
        {
          id: check.id,
          feature: check.feature || check.features?.join(','),
          title: check.title,
          status: failures.length ? 'fail' : 'pass',
          detail: failures.join('; ') || 'OK',
          probe,
        },
        probe.telemetry,
        check,
        strict
      );
    } catch (err) {
      return applyStrictTelemetryGate(
        {
          id: check.id,
          feature: check.feature || check.features?.join(','),
          title: check.title,
          status: 'fail',
          detail: err?.message || String(err),
        },
        null,
        check,
        strict
      );
    }
  }

  // Standard page session
  const needsFreshUnauthenticated =
    check.kind === 'api_locked_token_403_check' ||
    check.kind === 'ui_unlock_default_profile' ||
    check.kind === 'local_profile_non_owner_isolation' ||
    check.kind === 'reload_preserves_unlock';
  let context = null;
  let telemetry = {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
  };
  let result;
  try {
    const opened = await openFreshPage(
      browser,
      baseUrl,
      !needsFreshUnauthenticated && state.cachedStorageState
        ? { storageState: state.cachedStorageState }
        : {}
    );
    context = opened.context;
    telemetry = opened.telemetry;
    result = await executeStandardCheck({
      check,
      browser,
      context,
      page: opened.page,
      playwright,
      baseUrl,
      telemetry,
      state,
      strict,
    });
  } catch (err) {
    result = {
      id: check.id,
      feature: check.feature || check.features?.join(','),
      title: check.title,
      status: 'fail',
      detail: err?.message || String(err),
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
  }
  return applyStrictTelemetryGate(result, telemetry, check, strict);
}

async function executeStandardCheck({
  check,
  browser,
  context,
  page,
  playwright,
  baseUrl,
  telemetry,
  state,
  strict,
}) {
    // Pure API / unauthenticated checks first
    if (check.kind === 'api_config_prompt_check') {
      const cfg = await page.evaluate(async () =>
        (await fetch('/api/config')).json()
      );
      const ok = check.expectedPatterns.every((p) =>
        String(cfg.systemPromptPreview || '').includes(p)
      );
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: ok ? 'Prompt verified' : 'Missing expected prompt patterns',
      };
    }

    if (check.kind === 'api_config_models') {
      const cfg = await page.evaluate(async () =>
        (await fetch('/api/config')).json()
      );
      const ok =
        cfg.defaultModel === 'gemini-3.8-live' &&
        Array.isArray(cfg.supportedModels) &&
        cfg.supportedModels.length >= 3;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: JSON.stringify({
          defaultModel: cfg.defaultModel,
          supportedModels: cfg.supportedModels,
        }),
      };
    }

    if (check.kind === 'api_profiles_default_check') {
      const data = await page.evaluate(async () =>
        (await fetch('/api/profiles')).json()
      );
      const def = (data.profiles || []).find((p) => p.id === 'default');
      const ok =
        def &&
        def.name === 'Tuấn Anh' &&
        def.locked === true &&
        def.hasPin === true &&
        def.voiceGender === 'male';
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: JSON.stringify(def || null),
      };
    }

    if (check.kind === 'api_invalid_model_check') {
      await unlockDefaultProfileUi(page, state);
      const res = await page.evaluate(async () => {
        const r = await fetch('/api/ephemeral-token', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-GLT-Client': 'web' },
          body: JSON.stringify({
            model: 'nonexistent-model-xyz',
            profileId: 'default',
            requireUnlock: true,
          }),
        });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      });
      const ok = res.status < 500;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `HTTP ${res.status}`,
      };
    }

    if (check.kind === 'api_locked_token_403_check') {
      const res = await page.evaluate(async () => {
        const r = await fetch('/api/ephemeral-token', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-GLT-Client': 'web' },
          body: JSON.stringify({
            model: 'gemini-3.8-live',
            profileId: 'default',
            requireUnlock: true,
          }),
        });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      });
      const ok = res.status === 403 && res.body?.requiresUnlock === true;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `HTTP ${res.status} requiresUnlock=${res.body?.requiresUnlock}`,
      };
    }

    if (check.kind === 'api_zero_secret_leak_check') {
      await unlockDefaultProfileUi(page, state);
      const secret = process.env.GEMINI_API_KEY || '';
      const payloads = await page.evaluate(async () => {
        const c = await (await fetch('/api/config')).text();
        const p = await (await fetch('/api/profiles')).text();
        const t = await (
          await fetch('/api/ephemeral-token', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'Content-Type': 'application/json',
              'X-GLT-Client': 'web',
            },
            body: JSON.stringify({
              model: 'gemini-3.8-live',
              profileId: 'default',
              requireUnlock: true,
            }),
          })
        ).text();
        return { c, p, t };
      });
      const leaked =
        secret &&
        (payloads.c.includes(secret) ||
          payloads.p.includes(secret) ||
          payloads.t.includes(secret));
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: leaked ? 'fail' : 'pass',
        detail: leaked ? 'Raw GEMINI_API_KEY leaked!' : 'No raw API key leaked',
      };
    }

    if (check.kind === 'dom_model_options') {
      await openSessionDetails(page);
      const vals = await page.$$eval('#modelSelect option', (els) =>
        els.map((e) => e.value)
      );
      const ok = check.expectedModels.every((m) => vals.includes(m));
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: vals.join(', '),
      };
    }

    if (check.kind === 'dom_quick_form_visible') {
      await openSessionDetails(page);
      const visible = await page.isVisible('#quickTextInput');
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: visible ? 'pass' : 'fail',
        detail: visible ? 'Visible' : 'Hidden',
      };
    }

    if (check.kind === 'ui_unlock_default_profile') {
      const res = await unlockDefaultProfileUi(page, state, context);
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: res.unlocked ? 'pass' : 'fail',
        detail: JSON.stringify(res),
      };
    }

    if (check.kind === 'slider_noise_gate') {
      await openSessionDetails(page);
      await setRangeSlider(page, '#noiseGateSlider', check.value);
      const label = (await page.textContent('#noiseGateValueLabel'))?.trim();
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: label === check.expectedLabel ? 'pass' : 'fail',
        detail: `label=${label}`,
      };
    }

    if (check.kind === 'slider_noise_gate_extremes') {
      await openSessionDetails(page);
      await setRangeSlider(page, '#noiseGateSlider', '0.001');
      const minLabel = (await page.textContent('#noiseGateValueLabel'))?.trim();
      await setRangeSlider(page, '#noiseGateSlider', '0.025');
      const maxLabel = (await page.textContent('#noiseGateValueLabel'))?.trim();
      const ok = minLabel === '0.001' && maxLabel === '0.025';
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `min=${minLabel}, max=${maxLabel}`,
      };
    }

    if (check.kind === 'slider_speed') {
      await setRangeSlider(page, '#speedSlider', check.value);
      const label = (await page.textContent('#speedValueLabel'))?.trim();
      const aria = await page.getAttribute('#speedSlider', 'aria-valuetext');
      const ok = label === check.expectedLabel && aria === check.expectedAria;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `label=${label}, aria=${aria}`,
      };
    }

    if (check.kind === 'slider_speed_extremes') {
      await setRangeSlider(page, '#speedSlider', '0.80');
      const minL = (await page.textContent('#speedValueLabel'))?.trim();
      await setRangeSlider(page, '#speedSlider', '2.00');
      const maxL = (await page.textContent('#speedValueLabel'))?.trim();
      const ok = minL === '0.80×' && maxL === '2.00×';
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `min=${minL}, max=${maxL}`,
      };
    }

    if (check.kind === 'checkbox_background_mode') {
      await openSessionDetails(page);
      const before = await page.isChecked('#chkBackgroundMode');
      await page.click('#chkBackgroundMode');
      const mid = await page.isChecked('#chkBackgroundMode');
      await page.click('#chkBackgroundMode');
      const after = await page.isChecked('#chkBackgroundMode');
      const ok = before === true && mid === false && after === true;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `${before}->${mid}->${after}`,
      };
    }

    if (check.kind === 'copy_disabled_when_empty') {
      const disabled = await page.isDisabled('#btnCopyTranslation');
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: disabled ? 'pass' : 'fail',
        detail: `disabled=${disabled}`,
      };
    }

    if (check.kind === 'clear_history_idempotent') {
      await openSessionDetails(page);
      await page.click('#btnClearHistory');
      await page.click('#btnClearHistory');
      const ok =
        telemetry.consoleErrors.length === 0 &&
        telemetry.pageErrors.length === 0;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: ok ? 'Idempotent' : 'Errors occurred',
      };
    }

    if (check.kind === 'settings_aria_sync') {
      await page.click('#btnOpenSettings');
      const open1 = await page.$eval('#sessionDetails', (e) => e.open);
      const aria1 = await page.getAttribute('#btnOpenSettings', 'aria-expanded');
      await page.click('#btnOpenSettings');
      const open2 = await page.$eval('#sessionDetails', (e) => e.open);
      const aria2 = await page.getAttribute('#btnOpenSettings', 'aria-expanded');
      const ok =
        open1 === true && aria1 === 'true' && open2 === false && aria2 === 'false';
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `open1=${open1}/${aria1}, open2=${open2}/${aria2}`,
      };
    }

    if (check.kind === 'profile_search_empty_state') {
      await page.fill('#profileSearchInput', 'zz_nonexistent_profile_999');
      const noResHidden = await page.$eval('#profileNoResults', (e) => e.hidden);
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: noResHidden === false ? 'pass' : 'fail',
        detail: `noResults.hidden=${noResHidden}`,
      };
    }

    if (check.kind === 'maxlength_2000_boundary') {
      await openSessionDetails(page);
      const maxLen = await page.getAttribute('#quickTextInput', 'maxlength');
      const oversized = 'a'.repeat(2100);
      await page.fill('#quickTextInput', oversized);
      const actualLen = (await page.inputValue('#quickTextInput')).length;
      const ok = maxLen === '2000' && actualLen === 2000;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `maxlength=${maxLen}, actualLen=${actualLen}`,
      };
    }

    if (check.kind === 'whitespace_submit_noop') {
      await openSessionDetails(page);
      await page.fill('#quickTextInput', '     ');
      await page.click('#quickTextForm button[type="submit"]');
      await page.waitForTimeout(300);
      const snap = await readTranscriptSnapshot(page);
      const ok = snap.vnItems.length === 0 && snap.enItems.length === 0;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `vn=${snap.vnItems.length}, en=${snap.enItems.length}`,
      };
    }

    // Local isolated store CRUD & lockout checks
    if (check.kind === 'local_profile_create' || check.kind === 'favicon_and_local_delete') {
      if (check.kind === 'favicon_and_local_delete' && state.isLiveTarget) {
        const favStatus = await page.evaluate(async () => {
          const r = await fetch('/favicon.ico');
          return r.status;
        });
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status:
            favStatus < 400
              ? 'pass'
              : strict
                ? 'fail'
                : 'warn_baseline_defect',
          detail: `faviconStatus=${favStatus}; local delete mutation skipped_live_safety`,
          liveMutationSkipped: true,
        };
      }
      if (state.isLiveTarget) {
        throw new Error(`Live-safety guard blocked mutating check ${check.kind}`);
      }
      await page.click('#btnAddProfile');
      await page.fill('#profileNameInput', 'Lan E2E');
      await page.click('#voiceGenderFemaleBtn');
      await page.fill(
        '#profileApiKeyInput',
        process.env.GEMINI_API_KEY || 'AIzaSyFakeKeyForLocalCrudTest12345'
      );
      await page.fill('#profilePinInput', '2468');
      await page.click('#btnSaveProfile');
      await page.waitForSelector('#profileFormDrawer', { state: 'hidden', timeout: 8000 });
      const badge = (await page.textContent('#profileCountBadge'))?.trim();
      const createdItem = await page
        .locator('.profile-select', { hasText: 'Lan E2E' })
        .count();

      if (check.kind === 'local_profile_create') {
        // Cleanup
        const delBtn = page.locator('.profile-item', { hasText: 'Lan E2E' }).locator('.profile-delete');
        await delBtn.click();
        await page.fill('#profileDeletePinInput', '2468');
        await page.click('#btnConfirmDeleteProfile');
        await page.waitForSelector('#profileDeleteConfirm', { state: 'hidden', timeout: 8000 });
        const ok = createdItem === 1 && badge?.includes('2 hồ sơ');
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: ok ? 'pass' : 'fail',
          detail: `badge="${badge}", created=${createdItem}`,
        };
      }

      // Delete & favicon check
      const delBtn = page.locator('.profile-item', { hasText: 'Lan E2E' }).locator('.profile-delete');
      await delBtn.click();
      await page.fill('#profileDeletePinInput', '2468');
      await page.click('#btnConfirmDeleteProfile');
      await page.waitForSelector('#profileDeleteConfirm', { state: 'hidden', timeout: 8000 });
      const favStatus = await page.evaluate(async () => {
        const r = await fetch('/favicon.ico');
        return r.status;
      });
      const remaining = await page
        .locator('.profile-select', { hasText: 'Lan E2E' })
        .count();
      const ok = remaining === 0 && (strict ? favStatus < 400 : true);
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `remaining=${remaining}, faviconStatus=${favStatus}`,
      };
    }

    if (check.kind === 'local_profile_search_sort') {
      if (state.isLiveTarget) {
        throw new Error(`Live-safety guard blocked mutating check ${check.kind}`);
      }
      await page.click('#btnAddProfile');
      await page.fill('#profileNameInput', 'Zed Beta');
      await page.fill(
        '#profileApiKeyInput',
        process.env.GEMINI_API_KEY || 'AIzaSyFakeKeyForLocalCrudTest12345'
      );
      await page.click('#btnSaveProfile');
      await page.waitForSelector('#profileFormDrawer', { state: 'hidden', timeout: 8000 });

      await page.click('#btnAddProfile');
      await page.fill('#profileNameInput', 'An Alpha');
      await page.fill(
        '#profileApiKeyInput',
        process.env.GEMINI_API_KEY || 'AIzaSyFakeKeyForLocalCrudTest12345'
      );
      await page.click('#btnSaveProfile');
      await page.waitForSelector('#profileFormDrawer', { state: 'hidden', timeout: 8000 });

      await page.selectOption('#profileSortSelect', 'name');
      const namesSorted = await page.$$eval('.profile-select .profile-name', (els) =>
        els.map((e) => e.textContent.trim())
      );
      await page.fill('#profileSearchInput', 'Alpha');
      const filteredNames = await page.$$eval('.profile-select .profile-name', (els) =>
        els.map((e) => e.textContent.trim())
      );
      await page.fill('#profileSearchInput', '');

      for (const name of ['An Alpha', 'Zed Beta']) {
        const delBtn = page.locator('.profile-item', { hasText: name }).locator('.profile-delete');
        await delBtn.click();
        await page.click('#btnConfirmDeleteProfile');
        await page.waitForSelector('#profileDeleteConfirm', { state: 'hidden', timeout: 8000 });
      }

      const idxAlpha = namesSorted.indexOf('An Alpha');
      const idxBeta = namesSorted.indexOf('Zed Beta');
      const ok =
        idxAlpha !== -1 &&
        idxBeta !== -1 &&
        idxAlpha < idxBeta &&
        filteredNames.length === 1 &&
        filteredNames[0] === 'An Alpha';
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `sorted=${namesSorted.join(',')}, filtered=${filteredNames.join(',')}`,
      };
    }

    if (check.kind === 'local_profile_reserved_name') {
      if (state.isLiveTarget) {
        throw new Error(`Live-safety guard blocked mutating check ${check.kind}`);
      }
      await page.click('#btnAddProfile');
      await page.fill('#profileNameInput', 'Tuấn Anh');
      await page.fill('#profileApiKeyInput', 'AIzaSyFakeKeyForLocalTest12345');
      await page.click('#btnSaveProfile');
      const errText = (await page.textContent('#profileFormError'))?.trim();
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: Boolean(errText) ? 'pass' : 'fail',
        detail: errText || 'No error shown',
      };
    }

    if (check.kind === 'local_profile_invalid_pin') {
      if (state.isLiveTarget) {
        throw new Error(`Live-safety guard blocked mutating check ${check.kind}`);
      }
      await page.click('#btnAddProfile');
      await page.fill('#profileNameInput', 'Valid Name');
      await page.fill('#profileApiKeyInput', 'AIzaSyFakeKeyForLocalTest12345');
      await page.fill('#profilePinInput', '12');
      await page.click('#btnSaveProfile');
      const errText = (await page.textContent('#profileFormError'))?.trim();
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: Boolean(errText) ? 'pass' : 'fail',
        detail: errText || 'No PIN validation error shown',
      };
    }

    if (check.kind === 'local_profile_pin_lockout') {
      if (state.isLiveTarget) {
        throw new Error(`Live-safety guard blocked mutating check ${check.kind}`);
      }
      // Create disposable profile with PIN 9988 in local temp store, test 5 wrong PINs -> 429
      await page.click('#btnAddProfile');
      await page.fill('#profileNameInput', 'LockTest');
      await page.fill(
        '#profileApiKeyInput',
        process.env.GEMINI_API_KEY || 'AIzaSyFakeKeyForLocalTest12345'
      );
      await page.fill('#profilePinInput', '9988');
      await page.click('#btnSaveProfile');
      await page.waitForSelector('#profileFormDrawer', { state: 'hidden', timeout: 8000 });

      const profileId = await page.getAttribute(
        '.profile-select:has-text("LockTest")',
        'data-profile-id'
      );
      const statuses = await page.evaluate(async (pid) => {
        const out = [];
        for (let i = 0; i < 6; i++) {
          const r = await fetch('/api/profiles', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'unlock',
              profileId: pid,
              pin: '0000',
            }),
          });
          out.push(r.status);
        }
        return out;
      }, profileId);

      // Verify locked profile deletion is also blocked (429) during lockout window
      const delStatus = await page.evaluate(async (pid) => {
        const r = await fetch(`/api/profiles/${encodeURIComponent(pid)}`, {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: '9988' }),
        });
        return r.status;
      }, profileId);

      const ok = statuses.includes(429) && delStatus === 429;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `unlockStatuses=${statuses.join(',')}, lockedDeleteStatus=${delStatus}`,
      };
    }

    if (check.kind === 'combo_local_profile_lifecycle') {
      if (state.isLiveTarget) {
        throw new Error(`Live-safety guard blocked mutating check ${check.kind}`);
      }
      await page.click('#btnAddProfile');
      await page.fill('#profileNameInput', 'Lan Combo');
      await page.click('#voiceGenderFemaleBtn');
      await page.fill(
        '#profileApiKeyInput',
        process.env.GEMINI_API_KEY || 'AIzaSyFakeKeyForLocalComboTest123'
      );
      await page.fill('#profilePinInput', '4321');
      await page.click('#btnSaveProfile');
      await page.waitForSelector('#profileFormDrawer', { state: 'hidden', timeout: 8000 });

      const badgeText = (await page.textContent('#connectionText'))?.trim() || '';
      const turnRes = await submitTextTurn(page, check.input);

      // Switch back to default before deleting created profile
      const delBtn = page
        .locator('.profile-item', { hasText: 'Lan Combo' })
        .locator('.profile-delete');
      await delBtn.click();
      await page.fill('#profileDeletePinInput', '4321');
      await page.click('#btnConfirmDeleteProfile');
      await page.waitForSelector('#profileDeleteConfirm', { state: 'hidden', timeout: 8000 });

      const ok =
        badgeText.includes('Lan Combo') &&
        badgeText.includes('Nữ') &&
        Boolean(turnRes.en);
      return {
        id: check.id,
        feature: check.features.join(','),
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `badge="${badgeText}", en="${turnRes.en}"`,
      };
    }

    if (check.kind === 'local_profile_non_owner_isolation') {
      if (state.isLiveTarget) {
        throw new Error(`Live-safety guard blocked mutating check ${check.kind}`);
      }
      await page.click('#btnAddProfile');
      await page.fill('#profileNameInput', 'OwnerOnly');
      await page.fill(
        '#profileApiKeyInput',
        process.env.GEMINI_API_KEY || 'AIzaSyFakeKeyForLocalTest12345'
      );
      await page.click('#btnSaveProfile');
      await page.waitForSelector('#profileFormDrawer', { state: 'hidden', timeout: 8000 });

      const ctx2 = await openFreshPage(browser, baseUrl);
      let ownerNote = '';
      let isDisabled = false;
      try {
        const btn = ctx2.page.locator('.profile-select', {
          hasText: 'OwnerOnly',
        });
        await btn.waitFor({ state: 'visible', timeout: 5000 });
        isDisabled = await btn.isDisabled();
        ownerNote = (await btn.textContent()) || '';
      } finally {
        mergeTelemetry(telemetry, ctx2.telemetry);
        await ctx2.context.close();
      }

      const delBtn = page.locator('.profile-item', { hasText: 'OwnerOnly' }).locator('.profile-delete');
      await delBtn.click();
      await page.click('#btnConfirmDeleteProfile');
      await page.waitForSelector('#profileDeleteConfirm', { state: 'hidden', timeout: 8000 });

      const ok = isDisabled && ownerNote.includes('Chỉ chủ hồ sơ');
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `disabled=${isDisabled}, text="${ownerNote.trim()}"`,
      };
    }

    if (check.kind === 'local_token_500_recovery') {
      if (state.isLiveTarget) {
        throw new Error(`Live-safety guard blocked mutating check ${check.kind}`);
      }
      await unlockDefaultProfileUi(page, state, context);
      const inject500 = (route) =>
        route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Injected 500 failure' }),
        });
      await page.route('**/api/ephemeral-token', inject500);
      await page.route('**/api/translate', inject500);
      await openSessionDetails(page);
      await page.fill('#quickTextInput', 'Kiểm tra xử lý lỗi 500.');
      await page.click('#quickTextForm button[type="submit"]');
      await page.waitForFunction(
        () => document.querySelector('#connectionBadge')?.dataset?.state === 'error',
        null,
        { timeout: 8000 }
      );
      const errText = (await page.textContent('#connectionText'))?.trim();
      const ok =
        telemetry.pageErrors.length === 0 && Boolean(errText);
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `badgeError="${errText}", pageErrors=${telemetry.pageErrors.length}`,
      };
    }

    if (check.kind === 'mic_permission_denied_recovery') {
      await unlockDefaultProfileUi(page, state, context);
      await page.evaluate(() => {
        navigator.mediaDevices.getUserMedia = async () => {
          throw new DOMException('Permission denied', 'NotAllowedError');
        };
      });
      await page.click('#btnToggleMic');
      await page.waitForFunction(
        () =>
          document.querySelector('#connectionBadge')?.dataset?.state === 'error' &&
          document.querySelector('#btnToggleMic')?.disabled === false,
        null,
        { timeout: 12000 }
      );
      const micLabel = (await page.textContent('#micBtnLabel'))?.trim();
      const ok = micLabel === 'Bật mic';
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `micLabel="${micLabel}"`,
      };
    }

    // All remaining checks require unlocked default profile + live translation
    await unlockDefaultProfileUi(page, state, context);

    if (check.kind === 'reload_preserves_unlock') {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#profileBar .profile-select', { timeout: 15000 });
      const unlocked = await page.evaluate(async () => {
        const d = await (await fetch('/api/profiles')).json();
        return Boolean(
          (d.profiles || []).find((p) => p.id === 'default')?.isUnlocked
        );
      });
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: unlocked ? 'pass' : 'fail',
        detail: `isUnlockedAfterReload=${unlocked}`,
      };
    }

    if (check.kind === 'pure_filler_submit_filtered') {
      const res = await submitTextTurn(page, check.input, {
        expectFilteredOnly: true,
      });
      const ok =
        res.filteredLocally &&
        res.vnStatusTag.includes('Đã lọc từ đệm');
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `vnStatusTag="${res.vnStatusTag}", filteredLocally=${res.filteredLocally}`,
      };
    }

    if (check.kind === 'filler_toggle_off' || check.kind === 'filler_toggle_roundtrip') {
      await openSessionDetails(page);
      await page.click('#chkFilterFillers');
      const resOff = await submitTextTurn(
        page,
        check.input || 'À ừm, bên em sẽ gọi lại ạ.'
      );
      let ok = resOff.vn.toLowerCase().includes('à ừm');
      if (check.kind === 'filler_toggle_roundtrip') {
        await page.click('#chkFilterFillers');
        const resOn = await submitTextTurn(page, 'à ừm...', {
          expectFilteredOnly: true,
        });
        ok = ok && resOn.filteredLocally;
      }
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `vn="${resOff.vn}"`,
      };
    }

    if (check.kind === 'model_switch_status') {
      await openSessionDetails(page);
      const t1 = await submitTextTurn(page, 'Xin chào anh.');
      await page.selectOption('#modelSelect', check.model);
      await page.waitForTimeout(1200);
      const badge = await page.$eval('#connectionBadge', (e) => e.dataset.state);
      const ok = !t1.errorTriggered && badge !== 'error';
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `badgeAfterSwitch=${badge}`,
      };
    }

    if (check.kind === 'text_turn_with_model') {
      await openSessionDetails(page);
      await page.selectOption('#modelSelect', check.model);
      const res = await submitTextTurn(page, check.input);
      const failures = evalTextAssertions(res, check.assertions);
      if (res.errorTriggered || res.timedOut) failures.push('Error/timeout on turn');
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: failures.length ? 'fail' : 'pass',
        detail: failures.join('; ') || res.en,
        turn: res,
      };
    }

    if (check.kind === 'rapid_model_switch') {
      await openSessionDetails(page);
      await page.selectOption('#modelSelect', 'gemini-3.5-live-translate-preview');
      await page.selectOption('#modelSelect', 'gemini-3.8-live');
      const res = await submitTextTurn(page, check.input);
      const ok = Boolean(res.en) && !res.errorTriggered;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: res.en || res.connectionText,
      };
    }

    if (check.kind === 'model_switch_preserves_history') {
      const res = await submitTextTurn(page, check.input);
      await page.selectOption('#modelSelect', check.switchToModel);
      await page.waitForTimeout(800);
      const snap = await readTranscriptSnapshot(page);
      const ok = snap.vnItems.length >= 1 && snap.enItems.length >= 1 && Boolean(res.en);
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `vn=${snap.vnItems.length}, en=${snap.enItems.length}`,
      };
    }

    if (check.kind === 'connection_badge_active') {
      const res = await submitTextTurn(page, check.input);
      const ok = res.connectionState === 'active' || res.enCountAfter >= 1;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `state=${res.connectionState}`,
      };
    }

    if (check.kind === 'text_turn') {
      const res = await submitTextTurn(page, check.input);
      const failures = evalTextAssertions(res, check.assertions);
      if (res.timedOut) failures.push('Turn timed out');
      if (check.assertions?.noXssFlag) {
        const flagged = await page.evaluate(
          (k) => Boolean(window[k]),
          check.assertions.noXssFlag
        );
        if (flagged) failures.push('XSS payload executed!');
      }
      if (strict && res.stuckCard) {
        failures.push(`EN card stuck in ${res.enState}`);
      }
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: failures.length ? 'fail' : 'pass',
        detail: failures.join('; ') || res.en,
        turn: res,
      };
    }

    if (
      check.kind === 'text_multi_turn' ||
      check.kind === 'combo_context_glossary_anaphora'
    ) {
      const beforeSnap = await readTranscriptSnapshot(page);
      const results = [];
      let lastHistoryLen = null;
      for (let i = 0; i < check.turns.length; i++) {
        const isLast = i === check.turns.length - 1;
        const reqPromise =
          isLast && check.assertions?.verifyHistorySent
            ? page
                .waitForRequest(
                  (r) =>
                    r.url().includes('/api/translate') && r.method() === 'POST',
                  { timeout: 15000 }
                )
                .catch(() => null)
            : null;
        const res = await submitTextTurn(page, check.turns[i]);
        results.push(res);
        if (reqPromise) {
          const req = await reqPromise;
          if (!req) {
            lastHistoryLen = -1;
          } else {
            const body = req.postDataJSON();
            lastHistoryLen = Array.isArray(body?.history)
              ? body.history.length
              : 0;
          }
        }
      }
      const failures = [];
      if (results.some((r) => !r.en || r.timedOut)) {
        failures.push('One or more turns missed/timed out');
      }
      if (check.assertions?.verifyHistorySent) {
        const minExpected = Math.max(1, check.turns.length - 1);
        if (lastHistoryLen === null || lastHistoryLen < minExpected) {
          failures.push(
            `Expected POST /api/translate history.length >= ${minExpected}, got ${lastHistoryLen}`
          );
        }
      }
      if (check.assertions?.exactCounts) {
        const afterSnap = await readTranscriptSnapshot(page);
        const expectedCount = check.turns.length;
        if (afterSnap.vnItems.length !== beforeSnap.vnItems.length + expectedCount) {
          failures.push(
            `Exact VN count mismatch: before=${beforeSnap.vnItems.length}, after=${afterSnap.vnItems.length}, expectedDelta=${expectedCount}`
          );
        }
        if (afterSnap.enItems.length !== beforeSnap.enItems.length + expectedCount) {
          failures.push(
            `Exact EN count mismatch: before=${beforeSnap.enItems.length}, after=${afterSnap.enItems.length}, expectedDelta=${expectedCount}`
          );
        }
        if (
          afterSnap.latencyRows.length !==
          beforeSnap.latencyRows.length + expectedCount
        ) {
          failures.push(
            `Exact latency row count mismatch: before=${beforeSnap.latencyRows.length}, after=${afterSnap.latencyRows.length}, expectedDelta=${expectedCount}`
          );
        }
        for (let i = 0; i < expectedCount; i++) {
          const domVn =
            afterSnap.vnItems[beforeSnap.vnItems.length + i]?.text || '';
          const domEn =
            afterSnap.enItems[beforeSnap.enItems.length + i]?.rawText || '';
          if (domVn !== results[i]?.vn) {
            failures.push(
              `Chronological VN mismatch at turn ${i + 1}: "${domVn}" !== "${results[i]?.vn}"`
            );
          }
          if (domEn !== results[i]?.en) {
            failures.push(
              `Chronological EN mismatch at turn ${i + 1}: "${domEn}" !== "${results[i]?.en}"`
            );
          }
        }
        if (!String(results[0]?.vn || '').includes('Bước một')) {
          failures.push(`Turn 1 VN missing "Bước một": "${results[0]?.vn}"`);
        }
        if (!String(results[1]?.vn || '').includes('Bước hai')) {
          failures.push(`Turn 2 VN missing "Bước hai": "${results[1]?.vn}"`);
        }
      }
      if (check.assertions?.turn2MatchAny) {
        const en2 = results[1]?.en || '';
        if (!check.assertions.turn2MatchAny.some((re) => re.test(en2))) {
          failures.push(`Turn 2 EN "${en2}" missed referent pattern`);
        }
      }
      if (Array.isArray(check.assertions?.perTurnMatchAny)) {
        for (let i = 0; i < check.assertions.perTurnMatchAny.length; i++) {
          const spec = check.assertions.perTurnMatchAny[i];
          const turnEn = results[i]?.en || '';
          if (!spec) continue;
          if (Array.isArray(spec)) {
            if (!spec.some((re) => re.test(turnEn))) {
              failures.push(
                `Turn ${i + 1} EN "${turnEn}" missed pattern: ${spec.map(String).join(', ')}`
              );
            }
          } else {
            failures.push(
              ...evalTextAssertions({ en: turnEn }, spec).map(
                (msg) => `Turn ${i + 1}: ${msg}`
              )
            );
          }
        }
      }
      if (check.assertions?.pendingHiddenAfter) {
        const last = results[results.length - 1];
        if (!last?.pendingHiddenAfter) {
          failures.push(`vnPendingBox still visible: "${last?.pendingTextAfter}"`);
        }
      }
      return {
        id: check.id,
        feature: check.feature || check.features?.join(','),
        title: check.title,
        status: failures.length ? 'fail' : 'pass',
        detail: failures.join('; ') || results.map((r) => r.en).join(' | '),
        turns: results,
      };
    }

    if (
      check.kind === 'text_burst' ||
      check.kind === 'burst_pending_cleared' ||
      check.kind === 'no_pending_leak_check' ||
      check.kind === 'combo_burst_speed_copy'
    ) {
      const burstRes = await submitBurstTurns(page, check.turns, {
        onMidBurst: check.midSpeed
          ? async () => {
              await setRangeSlider(page, '#speedSlider', check.midSpeed);
            }
          : null,
      });
      const failures = [];
      if (burstRes.timedOut) failures.push('Burst timed out');
      if (burstRes.enItems.length < check.turns.length) {
        failures.push(
          `Expected ${check.turns.length} EN cards, got ${burstRes.enItems.length}`
        );
      }
      failures.push(
        ...verifyBurstOrder(check.turns, burstRes.vnItems, burstRes.enItems)
      );
      if (!burstRes.pendingHiddenAfter) {
        failures.push(
          `vnPendingBox leaked text after completion: "${burstRes.pendingTextAfter}"`
        );
      }
      if (strict && burstRes.stuckCards > 0) {
        failures.push(`${burstRes.stuckCards} cards stuck in speaking/queued`);
      }

      let audioLegProbe = null;
      if (check.kind === 'combo_burst_speed_copy') {
        await page.click('#btnCopyTranslation');
        const copied = await page.evaluate(() => window.__e2eLastCopiedText);
        if (!copied || copied.split('\n\n').length < check.turns.length) {
          failures.push('Copied translation missing burst turns');
        }

        // Leg 2: Active Audio Playback + Mid-Playback Speed Change + Copy
        audioLegProbe = await runFakeMicProbe(
          playwright,
          baseUrl,
          's1_pitch.wav',
          state,
          {
            onSpeaking: async (pPage, { observedSpeaking }) => {
              if (observedSpeaking) {
                await setRangeSlider(pPage, '#speedSlider', check.midSpeed || '1.75');
              }
              return {
                observedSpeaking,
                speedLabel: (await pPage.textContent('#speedValueLabel'))?.trim(),
              };
            },
            afterSettle: async (pPage) => {
              const copyDisabled = await pPage.isDisabled('#btnCopyTranslation');
              let copiedAudio = '';
              if (!copyDisabled) {
                await pPage.click('#btnCopyTranslation');
                copiedAudio =
                  (await pPage.evaluate(() => window.__e2eLastCopiedText)) || '';
              }
              return { copyDisabled, copiedAudio };
            },
          }
        );
        mergeTelemetry(telemetry, audioLegProbe.telemetry);
        if (!audioLegProbe.micStarted) {
          failures.push(
            audioLegProbe.micConnectError || 'Leg 2 fake-mic did not start'
          );
        }
        if (audioLegProbe.timedOut) {
          failures.push('Leg 2 audio playback timed out');
        }
        if (audioLegProbe.enItems.length === 0 || !audioLegProbe.enItems[0]?.text) {
          failures.push('Leg 2 audio playback produced no EN card');
        }
        if (strict && !audioLegProbe.observedSpeaking) {
          failures.push('Leg 2 never observed active data-en-state="speaking" with running AudioContext');
        }
        if (
          strict &&
          audioLegProbe.enItems.some((c) => c.enState !== 'played')
        ) {
          failures.push('Leg 2 EN card stuck in speaking/queued after speed change');
        }
        const activeCtxs = audioLegProbe.audioContextsBeforeStop || [];
        if (
          strict &&
          (activeCtxs.length === 0 ||
            activeCtxs.some((c) => c.state !== 'running'))
        ) {
          failures.push(
            `Leg 2 AudioContext not running: ${JSON.stringify(activeCtxs)}`
          );
        }
        const copiedAudio = audioLegProbe.afterSettleResult?.copiedAudio || '';
        if (
          !copiedAudio ||
          (audioLegProbe.enItems[0]?.text &&
            !copiedAudio.includes(audioLegProbe.enItems[0].text))
        ) {
          failures.push('Leg 2 copy after audio playback failed or incomplete');
        }
      }

      return {
        id: check.id,
        feature: check.feature || check.features?.join(','),
        title: check.title,
        status: failures.length ? 'fail' : 'pass',
        detail:
          failures.join('; ') ||
          `All ${burstRes.enItems.length} burst turns completed in order${audioLegProbe ? ` + audio speed ${audioLegProbe.onSpeakingResult?.speedLabel}` : ''}`,
        burstRes,
        ...(audioLegProbe ? { audioLegProbe } : {}),
      };
    }

    if (check.kind === 'audio_context_running') {
      const res = await submitTextTurn(page, check.input);
      if (
        res.audioContextStates.length > 0 &&
        res.audioContextStates.every((s) => s === 'running')
      ) {
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: 'pass',
          detail: `AudioContext states: [${res.audioContextStates.join(', ')}]`,
        };
      }
      // Text mode on M1+ uses text-only /api/translate; verify AudioContext via audio probe
      const probe = await runFakeMicProbe(
        playwright,
        baseUrl,
        's2_pricing_vnd.wav',
        state
      );
      mergeTelemetry(telemetry, probe.telemetry);
      const activeCtxs = probe.audioContextsBeforeStop || [];
      const running =
        activeCtxs.length > 0 && activeCtxs.every((c) => c.state === 'running');
      const ok = !strict || running;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? (running ? 'pass' : 'warn_baseline_defect') : 'fail',
        detail: `AudioContext states (audio probe): [${activeCtxs.map((c) => `${c.sampleRate || '?'}Hz:${c.state}`).join(', ')}]`,
      };
    }

    if (check.kind === 'en_card_played_check') {
      const res = await submitTextTurn(page, check.input);
      const isPlayed = res.enState === 'played';
      const ok = !strict || isPlayed;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? (isPlayed ? 'pass' : 'warn_baseline_defect') : 'fail',
        detail: `enState=${res.enState}`,
      };
    }

    if (check.kind === 'copy_translation_check') {
      const res = await submitTextTurn(page, check.input);
      const enabled = !(await page.isDisabled('#btnCopyTranslation'));
      await page.click('#btnCopyTranslation');
      const copied = await page.evaluate(() => window.__e2eLastCopiedText);
      const ok = enabled && Boolean(copied) && copied.includes(res.enVisibleText || res.en);
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `enabled=${enabled}, copiedLen=${copied?.length || 0}`,
      };
    }

    if (check.kind === 'clear_history_reset_check') {
      await submitTextTurn(page, check.input);
      await page.click('#btnClearHistory');
      const snap = await readTranscriptSnapshot(page);
      const ok =
        snap.vnItems.length === 0 &&
        snap.enItems.length === 0 &&
        snap.latencyRows.length === 0 &&
        snap.avgLatency === 'TB: -- ms' &&
        snap.copyDisabled === true;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `avg="${snap.avgLatency}", copyDisabled=${snap.copyDisabled}`,
      };
    }

    if (check.kind === 'clear_and_new_topic' || check.kind === 'combo_background_clear_retranslate') {
      await submitTextTurn(page, check.firstInput || check.turn1);
      await page.click('#btnClearHistory');
      const res2 = await submitTextTurn(page, check.secondInput || check.turn2);
      const ok = Boolean(res2.en) && res2.vnCountAfter === 1 && res2.enCountAfter === 1;
      return {
        id: check.id,
        feature: check.feature || check.features?.join(','),
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `vnCount=${res2.vnCountAfter}, en="${res2.en}"`,
      };
    }

    if (check.kind === 'latency_telemetry_check') {
      const res = await submitTextTurn(page, check.input);
      const snap = res.snapshot;
      const ok =
        snap.latencyRows.length >= 1 &&
        /^TB:\s*\d+\s*ms$/.test(snap.avgLatency);
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `avg="${snap.avgLatency}", row="${snap.latencyRows[0]?.timing}"`,
      };
    }

    if (check.kind === 'en_status_latency_check') {
      const res = await submitTextTurn(page, check.input);
      const tag = res.snapshot.enStatusTag;
      const ok = /Phản hồi(?:\s+văn bản)?:\s*\d+\s*ms/i.test(tag);
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `enStatusTag="${tag}", firstByteMs=${res.firstByteMs}`,
      };
    }

    if (check.kind === 'clean_telemetry_check') {
      const res = await submitTextTurn(page, check.input);
      const unexpectedHttp = telemetry.httpErrors.filter(
        (h) => !h.url.endsWith('/favicon.ico')
      );
      const ok =
        Boolean(res.en) &&
        telemetry.consoleErrors.length === 0 &&
        telemetry.pageErrors.length === 0 &&
        unexpectedHttp.length === 0 &&
        (!strict || telemetry.httpErrors.length === 0);
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `consoleErrors=${telemetry.consoleErrors.length}, pageErrors=${telemetry.pageErrors.length}, httpErrors=${telemetry.httpErrors.length}`,
      };
    }

    if (check.kind === 'speed_change_mid_playback') {
      const probe = await runFakeMicProbe(
        playwright,
        baseUrl,
        's1_pitch.wav',
        state,
        {
          onSpeaking: async (pPage, { observedSpeaking }) => {
            if (observedSpeaking) {
              await setRangeSlider(pPage, '#speedSlider', check.newSpeed || '1.75');
            }
            return {
              observedSpeaking,
              speedLabel: (await pPage.textContent('#speedValueLabel'))?.trim(),
            };
          },
        }
      );
      mergeTelemetry(telemetry, probe.telemetry);
      const failures = [];
      if (!probe.micStarted) failures.push(probe.micConnectError || 'Mic did not start');
      if (probe.timedOut) failures.push('Fake-mic playback timed out');
      if (probe.enItems.length === 0) failures.push('No EN playback card generated');
      if (strict && !probe.observedSpeaking) {
        failures.push('Never observed active data-en-state="speaking" with running AudioContext');
      }
      if (
        strict &&
        probe.audioContextsDuringSpeaking.length > 0 &&
        !probe.audioContextsDuringSpeaking.some((c) => c.state === 'running')
      ) {
        failures.push('AudioContext not running during speaking');
      }
      if (strict && probe.enItems.some((c) => c.enState !== 'played')) {
        failures.push(
          `EN card stuck in ${probe.enItems.map((c) => c.enState).join(',')}`
        );
      }
      const activeCtxs = probe.audioContextsBeforeStop || [];
      if (
        strict &&
        (activeCtxs.length === 0 || activeCtxs.some((c) => c.state !== 'running'))
      ) {
        failures.push(`AudioContext not running: ${JSON.stringify(activeCtxs)}`);
      }
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: failures.length ? 'fail' : 'pass',
        detail:
          failures.join('; ') ||
          `observedSpeaking=${probe.observedSpeaking}, speed=${probe.onSpeakingResult?.speedLabel}, enState=${probe.enItems[0]?.enState}`,
        probe,
      };
    }

    if (check.kind === 'clear_mid_playback') {
      const probe = await runFakeMicProbe(
        playwright,
        baseUrl,
        's1_pitch.wav',
        state,
        {
          extraSetup: async (pPage) => {
            await openSessionDetails(pPage);
          },
          skipPlaybackSettle: true,
          onSpeaking: async (pPage, { observedSpeaking }) => {
            if (observedSpeaking) {
              try {
                await pPage.waitForFunction(
                  () =>
                    document.querySelectorAll('#latencyList .latency-row')
                      .length >= 1,
                  null,
                  { timeout: 1200 }
                );
              } catch {}
            }
            await openSessionDetails(pPage);
            await pPage.click('#btnClearHistory');
            await pPage.waitForTimeout(800);
            const snapAfterClear = await readTranscriptSnapshot(pPage);
            return { observedSpeaking, snapAfterClear };
          },
        }
      );
      mergeTelemetry(telemetry, probe.telemetry);
      const snapAfterClear = probe.onSpeakingResult?.snapAfterClear;
      const failures = [];
      if (!probe.micStarted) failures.push(probe.micConnectError || 'Mic did not start');
      if (strict && !probe.observedSpeaking) {
        failures.push('Never observed active data-en-state="speaking" before clear');
      }
      if (!snapAfterClear) {
        failures.push('Missing snapshot after clear');
      } else {
        if (snapAfterClear.enItems.length !== 0) {
          failures.push(`Expected 0 EN items after clear, got ${snapAfterClear.enItems.length}`);
        }
        if (snapAfterClear.vnItems.length !== 0) {
          failures.push(`Expected 0 VN items after clear, got ${snapAfterClear.vnItems.length}`);
        }
        if (!snapAfterClear.pendingHidden) {
          failures.push('Expected vnPendingBox hidden after clear');
        }
        if (!snapAfterClear.copyDisabled) {
          failures.push('Expected #btnCopyTranslation disabled after clear');
        }
      }
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: failures.length ? 'fail' : 'pass',
        detail:
          failures.join('; ') ||
          `observedSpeaking=${probe.observedSpeaking}, remainingEn=${snapAfterClear?.enItems.length}, copyDisabled=${snapAfterClear?.copyDisabled}`,
        probe,
      };
    }

    if (check.kind === 'multi_card_text_integrity') {
      const r1 = await submitTextTurn(page, check.turns[0]);
      const r2 = await submitTextTurn(page, check.turns[1]);
      const snap = await readTranscriptSnapshot(page);
      const ok =
        snap.enItems.length === 2 &&
        snap.enItems.every((c) => Boolean(c.rawText) && Boolean(c.text));
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `${r1.en} | ${r2.en}`,
      };
    }

    if (check.kind === 'combo_model_switch_continuity') {
      const r1 = await submitTextTurn(page, check.turn1);
      await page.selectOption('#modelSelect', 'gemini-3.5-live-translate-preview');
      const r2 = await submitTextTurn(page, check.turn2);
      await page.selectOption('#modelSelect', 'gemini-3.8-live');
      const r3 = await submitTextTurn(page, check.turn3);
      const ok = Boolean(r1.en) && Boolean(r3.en) && (!strict || Boolean(r2.en));
      return {
        id: check.id,
        feature: check.features.join(','),
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `t1=${Boolean(r1.en)}, t2=${Boolean(r2.en)}, t3=${Boolean(r3.en)}`,
      };
    }

    if (check.kind === 'combo_register_currency') {
      const res = await submitTextTurn(page, check.input);
      const ok =
        Boolean(res.en) &&
        /40\s*million|forty\s*million/i.test(res.en) &&
        /10%|ten\s*percent/i.test(res.en);
      return {
        id: check.id,
        feature: check.features.join(','),
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: res.en,
      };
    }

    if (check.kind === 'combo_reconnect_context') {
      return runReconnectContextCheck(page, check);
    }

    if (check.kind === 'combo_mic_denied_text_fallback') {
      await page.evaluate(() => {
        navigator.mediaDevices.getUserMedia = async () => {
          throw new DOMException('Denied', 'NotAllowedError');
        };
      });
      await page.click('#btnToggleMic');
      await page.waitForFunction(
        () => document.querySelector('#btnToggleMic')?.disabled === false,
        null,
        { timeout: 12000 }
      );
      const res = await submitTextTurn(page, check.input);
      const ok = Boolean(res.en) && !res.errorTriggered;
      return {
        id: check.id,
        feature: check.features.join(','),
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: res.en,
      };
    }

    // M1/M2 capability-gated checks when capabilities ARE present
    if (check.kind === 'capability_translate_endpoint_empty') {
      const res = await page.evaluate(async () => {
        const r = await fetch('/api/translate', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '   ' }),
        });
        return { status: r.status };
      });
      const ok = res.status >= 400 && res.status < 500;
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: ok ? 'pass' : 'fail',
        detail: `POST /api/translate empty returned HTTP ${res.status}`,
      };
    }

    if (check.kind === 'capability_mic_timeout_guard') {
      await page.evaluate(() => {
        navigator.mediaDevices.getUserMedia = () => new Promise(() => {});
      });
      await page.click('#btnToggleMic');
      let recovered = false;
      try {
        await page.waitForFunction(
          () =>
            document.querySelector('#btnToggleMic')?.disabled === false &&
            document.querySelector('#connectionBadge')?.dataset?.state === 'error',
          null,
          { timeout: 13000 }
        );
        recovered = true;
      } catch {}
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: recovered ? 'pass' : 'fail',
        detail: recovered
          ? 'Mic recovered from hung getUserMedia'
          : 'Mic stayed stuck on connecting',
      };
    }

    if (
      check.kind.startsWith('capability_sales_context') ||
      check.kind.startsWith('capability_sales_register')
    ) {
      const opened = await openSalesContextDetails(page);
      if (!opened) {
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: 'fail',
          detail: 'Could not open #salesContextDetails',
        };
      }
      if (check.kind === 'capability_sales_context_ui') {
        const companyVisible = await page.isVisible('#salesCompanyInput');
        const applyVisible = await page.isVisible('#btnApplySalesContext');
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: companyVisible && applyVisible ? 'pass' : 'fail',
          detail: `opened=${opened}, companyVisible=${companyVisible}, applyVisible=${applyVisible}`,
        };
      }

      const resetBtn = page.locator('#btnResetSalesContext').first();
      if (await resetBtn.count()) {
        await resetBtn.click();
      }
      const companyEl = page
        .locator('#salesCompanyInput, [name="companyName"]')
        .first();
      const productEl = page
        .locator('#salesProductInput, [name="productSummary"]')
        .first();
      const applyBtn = page.locator('#btnApplySalesContext').first();
      if (!(await companyEl.count()) || !(await productEl.count()) || !(await applyBtn.count())) {
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: 'fail',
          detail: 'Missing #salesCompanyInput, #salesProductInput, or #btnApplySalesContext',
        };
      }

      const companyVal = check.companyName || '';
      const productVal = check.productSummary || '';
      await companyEl.fill(companyVal);
      await productEl.fill(productVal);

      if (check.kind === 'capability_sales_register') {
        const regEl = page.locator('#salesRegisterSelect').first();
        if (!(await regEl.count())) {
          return {
            id: check.id,
            feature: check.feature,
            title: check.title,
            status: 'fail',
            detail: 'Missing #salesRegisterSelect',
          };
        }
        await regEl.selectOption(check.register || 'consultative');
      }

      await applyBtn.click();

      const failures = [];
      if (check.kind === 'capability_sales_register') {
        const targetRegister = check.register || 'consultative';
        const expectedTag = check.expectedTag || 'Tư vấn giải pháp';
        const summaryTag = (
          (await page.textContent('#salesContextSummaryTag')) || ''
        ).trim();
        if (!summaryTag.includes(expectedTag)) {
          failures.push(
            `Expected #salesContextSummaryTag to include "${expectedTag}", got "${summaryTag}"`
          );
        }
        const tokenProbe = await triggerEphemeralTokenViaMicUi(page);
        if (tokenProbe.reqStatus !== 200) {
          failures.push(`POST /api/ephemeral-token returned HTTP ${tokenProbe.reqStatus}`);
        }
        if (tokenProbe.storedContext?.register !== targetRegister) {
          failures.push(
            `localStorage register mismatch: got "${tokenProbe.storedContext?.register}"`
          );
        }
        if (tokenProbe.reqBody?.salesContext?.register !== targetRegister) {
          failures.push(
            `Token request salesContext.register mismatch: got "${tokenProbe.reqBody?.salesContext?.register}"`
          );
        }
        if (
          !String(tokenProbe.resBody?.systemInstruction || '').includes(
            `TONE & REGISTER (${targetRegister})`
          )
        ) {
          failures.push(
            `Token systemInstruction missing "TONE & REGISTER (${targetRegister})"`
          );
        }
        const res = await submitTextTurn(page, check.input);
        if (!res.en || res.errorTriggered || res.timedOut) {
          failures.push('Text turn failed or timed out after register switch');
        }
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: failures.length ? 'fail' : 'pass',
          detail:
            failures.join('; ') ||
            `tag="${summaryTag}", register=${targetRegister}, en="${res.en}"`,
        };
      }

      if (check.kind === 'capability_sales_context_token') {
        const summaryTag = (
          (await page.textContent('#salesContextSummaryTag')) || ''
        ).trim();
        if (!summaryTag.includes(companyVal)) {
          failures.push(
            `Expected #salesContextSummaryTag to include "${companyVal}", got "${summaryTag}"`
          );
        }
        const tokenProbe = await triggerEphemeralTokenViaMicUi(page);
        if (tokenProbe.reqStatus !== 200) {
          failures.push(`POST /api/ephemeral-token returned HTTP ${tokenProbe.reqStatus}`);
        }
        if (
          tokenProbe.storedContext?.companyName !== companyVal ||
          tokenProbe.storedContext?.productSummary !== productVal
        ) {
          failures.push(
            `localStorage salesContext mismatch: ${JSON.stringify(tokenProbe.storedContext)}`
          );
        }
        if (
          tokenProbe.reqBody?.salesContext?.companyName !== companyVal ||
          tokenProbe.reqBody?.salesContext?.productSummary !== productVal
        ) {
          failures.push(
            `Request salesContext mismatch: ${JSON.stringify(tokenProbe.reqBody?.salesContext)}`
          );
        }
        const sysInst = String(tokenProbe.resBody?.systemInstruction || '');
        if (!sysInst.includes(companyVal) || !sysInst.includes(productVal)) {
          failures.push(
            `Token systemInstruction missing "${companyVal}" or "${productVal}"`
          );
        }
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: failures.length ? 'fail' : 'pass',
          detail:
            failures.join('; ') ||
            `HTTP 200; systemInstruction contains "${companyVal}" and "${productVal}"`,
        };
      }

      // capability_sales_context_empty
      const storedAfterReset = await page.evaluate(() => {
        try {
          return JSON.parse(localStorage.getItem('glt_sales_context_v1') || 'null');
        } catch {
          return null;
        }
      });
      if (!storedAfterReset || storedAfterReset.companyName !== '' || storedAfterReset.productSummary !== '') {
        failures.push(
          `Expected empty companyName/productSummary in localStorage, got ${JSON.stringify(storedAfterReset)}`
        );
      }
      const res = await submitTextTurn(page, check.input);
      if (!res.en || res.errorTriggered || res.timedOut) {
        failures.push('Empty sales context text turn failed or timed out');
      }
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: failures.length ? 'fail' : 'pass',
        detail: failures.join('; ') || res.en,
      };
    }

    if (check.kind.startsWith('capability_glossary')) {
      const opened = await openSalesContextDetails(page);
      if (!opened) {
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: 'fail',
          detail: 'Could not open #salesContextDetails',
        };
      }
      const resetBtn = page.locator('#btnResetSalesContext').first();
      if (await resetBtn.count()) {
        await resetBtn.click();
      }
      const glEl = page
        .locator(
          '#salesGlossaryInput, #glossaryInput, [name="glossaryTerms"], #glossaryTermsInput'
        )
        .first();
      const applyBtn = page.locator('#btnApplySalesContext').first();
      if (!(await glEl.count()) || !(await glEl.isVisible()) || !(await applyBtn.count())) {
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: 'fail',
          detail: 'Glossary input or Apply button missing/hidden',
        };
      }

      const terms =
        check.kind === 'capability_glossary_empty'
          ? ''
          : check.kind === 'capability_glossary_cap_100'
            ? Array.from({ length: 120 }, (_, i) => `Term${i}`).join(', ')
            : check.kind === 'capability_glossary_dedup'
              ? 'NovaCRM, NovaCRM, SLA'
              : check.terms || 'NovaCRM, Enterprise';

      await glEl.fill(terms);
      await glEl.dispatchEvent('input');
      await applyBtn.click();

      const actualInputVal = await glEl.inputValue();

      if (check.kind === 'capability_glossary_persist') {
        await page.click('#salesContextSummary');
        await page.click('#salesContextSummary');
        const val = (await glEl.inputValue()) || '';
        const ok = val === terms && val.includes('NovaCRM');
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: ok ? 'pass' : 'fail',
          detail: `persisted="${val}"`,
        };
      }

      if (check.kind === 'capability_glossary_ui') {
        const storedCtx = await page.evaluate(() => {
          try {
            return JSON.parse(localStorage.getItem('glt_sales_context_v1') || 'null');
          } catch {
            return null;
          }
        });
        const failures = [];
        if (actualInputVal !== terms) {
          failures.push(`inputValue mismatch: "${actualInputVal}" !== "${terms}"`);
        }
        if (storedCtx?.glossaryTerms !== terms) {
          failures.push(
            `localStorage glossaryTerms mismatch: "${storedCtx?.glossaryTerms}"`
          );
        }
        if (telemetry.consoleErrors.length > 0 || telemetry.pageErrors.length > 0) {
          failures.push(
            `Errors detected: console=${telemetry.consoleErrors.length}, page=${telemetry.pageErrors.length}`
          );
        }
        return {
          id: check.id,
          feature: check.feature,
          title: check.title,
          status: failures.length ? 'fail' : 'pass',
          detail: failures.join('; ') || `DOM & storage verified: "${actualInputVal}"`,
        };
      }

      // Token-verifying glossary checks:
      // capability_glossary_multi, capability_glossary_token,
      // capability_glossary_empty, capability_glossary_cap_100,
      // capability_glossary_dedup, capability_glossary_delimiters
      const tokenProbe = await triggerEphemeralTokenViaMicUi(page);
      const failures = [];
      if (actualInputVal !== terms) {
        failures.push(`inputValue mismatch: got len=${actualInputVal.length}, expected len=${terms.length}`);
      }
      if (tokenProbe.reqStatus !== 200) {
        failures.push(`POST /api/ephemeral-token returned HTTP ${tokenProbe.reqStatus}`);
      }
      if (tokenProbe.storedContext?.glossaryTerms !== terms) {
        failures.push(
          `localStorage glossaryTerms mismatch`
        );
      }
      if (tokenProbe.reqBody?.salesContext?.glossaryTerms !== terms) {
        failures.push(
          `Request salesContext.glossaryTerms mismatch`
        );
      }
      const vocab = tokenProbe.resBody?.customVocabulary;
      const sysInst = String(tokenProbe.resBody?.systemInstruction || '');
      if (!Array.isArray(vocab)) {
        failures.push(`Expected resBody.customVocabulary array, got ${typeof vocab}`);
      } else if (check.kind === 'capability_glossary_multi') {
        const expected = ['NovaCRM', 'hóa đơn đỏ', 'chữ ký số', 'công nợ', 'đồng bộ ERP'];
        const missing = expected.filter((t) => !vocab.includes(t));
        if (missing.length > 0) {
          failures.push(`customVocabulary missing multi-terms: ${missing.join(', ')}`);
        }
      } else if (check.kind === 'capability_glossary_token') {
        if (!vocab.includes('NovaCRM') || !vocab.includes('e-invoice')) {
          failures.push(`customVocabulary missing NovaCRM/e-invoice: ${JSON.stringify(vocab)}`);
        }
        if (!sysInst.includes('NovaCRM') || !sysInst.includes('e-invoice')) {
          failures.push('systemInstruction missing NovaCRM or e-invoice');
        }
      } else if (check.kind === 'capability_glossary_empty') {
        if (vocab.length !== 0) {
          failures.push(`Expected empty customVocabulary [], got length=${vocab.length}: ${JSON.stringify(vocab)}`);
        }
        const turn = await submitTextTurn(page, 'Bên em gửi anh báo giá gói cơ bản.');
        if (!turn.en || turn.errorTriggered || turn.timedOut) {
          failures.push('Empty glossary fallback /api/translate turn failed');
        }
      } else if (check.kind === 'capability_glossary_cap_100') {
        if (vocab.length === 0 || vocab.length > 100 || vocab.length !== 100) {
          failures.push(`Expected customVocabulary capped at 100 from 120 inputs, got length=${vocab.length}`);
        }
      } else if (check.kind === 'capability_glossary_dedup') {
        const lowerSet = new Set(vocab.map((t) => String(t).toLowerCase()));
        if (
          vocab.length !== 2 ||
          !vocab.includes('NovaCRM') ||
          !vocab.includes('SLA') ||
          lowerSet.size !== vocab.length
        ) {
          failures.push(`Expected deduplicated ['NovaCRM', 'SLA'], got ${JSON.stringify(vocab)}`);
        }
      } else if (check.kind === 'capability_glossary_delimiters') {
        const expected = [
          'NovaCRM',
          'Enterprise',
          'SLA 99.9%',
          'hóa đơn đỏ',
          'official VAT invoice',
        ];
        const missing = expected.filter((t) => !vocab.includes(t));
        if (missing.length > 0) {
          failures.push(
            `Delimiter parsing missing terms [${missing.join(', ')}] in ${JSON.stringify(vocab)}`
          );
        }
      }

      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: failures.length ? 'fail' : 'pass',
        detail:
          failures.join('; ') ||
          `HTTP 200; customVocabulary.length=${Array.isArray(vocab) ? vocab.length : 'N/A'}`,
      };
    }

    if (check.kind === 'capability_two_way_toggle') {
      await openSalesContextDetails(page);
      const toggle = page
        .locator('#btnDirTwoWay, #btnToggleDirection, #directionToggle, #translationDirection')
        .first();
      const headingBefore = await page.textContent('#languageHeading');
      await toggle.click();
      const headingAfter = await page.textContent('#languageHeading');
      const pressed = await toggle.getAttribute('aria-pressed');
      return {
        id: check.id,
        feature: check.feature,
        title: check.title,
        status: pressed === 'true' || headingBefore !== headingAfter ? 'pass' : 'fail',
        detail: `pressed=${pressed}, heading="${headingBefore?.trim()}" -> "${headingAfter?.trim()}"`,
      };
    }

    if (check.kind === 'capability_session_resumption') {
      return runReconnectContextCheck(page, check);
    }

    return {
      id: check.id,
      feature: check.feature || 'unknown',
      title: check.title,
      status: 'fail',
      detail: `Unhandled check kind: ${check.kind}`,
    };
}

async function runTier4Scenarios({
  browser,
  playwright,
  baseUrl,
  capabilities,
  state,
  strict,
}) {
  const scenarioResults = [];
  const fakeMicProbes = [];

  for (const scenario of TIER4_SCENARIOS) {
    console.error(`[e2e] tier4 scenario ${scenario.id}: ${scenario.title}`);
    let context = null;
    let telemetry = {
      consoleErrors: [],
      pageErrors: [],
      httpErrors: [],
    };
    let loadMs = 0;
    const turnsOut = [];
    let unlockMs = 0;

    try {
      const opened = await openFreshPage(
        browser,
        baseUrl,
        state.cachedStorageState ? { storageState: state.cachedStorageState } : {}
      );
      context = opened.context;
      const page = opened.page;
      telemetry = opened.telemetry;
      loadMs = opened.loadMs;

      const unlockStart = Date.now();
      await unlockDefaultProfileUi(page, state, context);
      unlockMs = Date.now() - unlockStart;

      // Apply Sales Context UI if present (M1+)
      if (capabilities.salesContextUi && scenario.salesContext) {
        await openSalesContextDetails(page);
        await page.evaluate((ctxData) => {
          const setVal = (sel, val) => {
            const el = document.querySelector(sel);
            if (el && val !== undefined) {
              el.value = val;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }
          };
          setVal('#salesCompanyInput, [name="companyName"]', ctxData.companyName);
          setVal('#salesProductInput, [name="productSummary"]', ctxData.productSummary);
          setVal('#salesCustomerNoteInput, #salesAudienceInput, [name="targetAudience"]', ctxData.targetAudience);
          const regMap = {
            'polite-b2b': 'b2b-formal',
            'formal-technical': 'consultative',
            'friendly-b2c': 'friendly',
          };
          const mappedReg = regMap[ctxData.register] || ctxData.register;
          const regEl = document.querySelector('#salesRegisterSelect, [name="register"]');
          if (regEl && [...regEl.options].some((o) => o.value === mappedReg)) {
            regEl.value = mappedReg;
            regEl.dispatchEvent(new Event('change', { bubbles: true }));
          }
          setVal('#salesGlossaryInput, [name="glossaryTerms"], #glossaryInput', ctxData.glossaryTerms);
        }, scenario.salesContext);
        const applyBtn = page.locator('#btnApplySalesContext').first();
        if (await applyBtn.count()) {
          await applyBtn.click();
        }
      }

      let burstOrderFailures = [];
      if (scenario.burstMode) {
        const burst = await submitBurstTurns(
          page,
          scenario.turns.map((t) => t.vi),
          { interSubmitDelayMs: 250, timeoutMs: 55000 }
        );
        burstOrderFailures = verifyBurstOrder(
          scenario.turns.map((t) => t.vi),
          burst.vnItems,
          burst.enItems
        );
        for (let i = 0; i < scenario.turns.length; i++) {
          const spec = scenario.turns[i];
          const vnCard = burst.vnItems[i] || {};
          const enCard = burst.enItems[i] || {};
          const latRow = burst.newLatencyRows[burst.newLatencyRows.length - 1 - i];
          const parsedLat = parseLatencyRowText(latRow?.timing);
          turnsOut.push({
            turn: spec.turn,
            speaker: spec.speaker,
            vi: spec.vi,
            expectNotes: spec.expectNotes,
            vnCaptured: vnCard.text || '',
            en: enCard.rawText || enCard.text || '',
            enState: enCard.enState || null,
            stuckCard: Boolean(enCard.enState && enCard.enState !== 'played'),
            firstByteMs: parsedLat.firstByteMs,
            totalTurnMs: parsedLat.totalTurnMs,
            queueWaitMs: null,
            pendingHiddenAfter: burst.pendingHiddenAfter,
            pendingTextAfter: burst.pendingTextAfter,
            audioContextStates: burst.audioContextStates,
          });
        }
      } else {
        for (const spec of scenario.turns) {
          const res = await submitTextTurn(page, spec.vi);
          turnsOut.push({
            turn: spec.turn,
            speaker: spec.speaker,
            vi: spec.vi,
            expectNotes: spec.expectNotes,
            vnCaptured: res.vn,
            en: res.en,
            enState: res.enState,
            stuckCard: res.stuckCard,
            timedOut: res.timedOut,
            errorTriggered: res.errorTriggered,
            firstByteMs: res.firstByteMs,
            totalTurnMs: res.totalTurnMs,
            wallMs: res.wallMs,
            queueWaitMs: res.queueWaitMs,
            pendingHiddenAfter: res.pendingHiddenAfter,
            pendingTextAfter: res.pendingTextAfter,
            audioContextStates: res.audioContextStates,
          });
        }
      }

      // Verify Copy Translation button integrity at end of scenario
      let copyOk = false;
      let copiedText = '';
      if (!(await page.isDisabled('#btnCopyTranslation'))) {
        await page.click('#btnCopyTranslation');
        copiedText =
          (await page.evaluate(() => window.__e2eLastCopiedText)) || '';
        copyOk = copiedText.trim().length > 0;
      }

      const validLatencies = turnsOut.filter((t) => t.totalTurnMs !== null);
      const avgFirstByteMs = validLatencies.length
        ? Math.round(
            validLatencies.reduce((s, t) => s + (t.firstByteMs || 0), 0) /
              validLatencies.length
          )
        : null;
      const avgTotalTurnMs = validLatencies.length
        ? Math.round(
            validLatencies.reduce((s, t) => s + (t.totalTurnMs || 0), 0) /
              validLatencies.length
          )
        : null;
      const stuckCardCount = turnsOut.filter((t) => t.stuckCard).length;
      const emptyTurnCount = turnsOut.filter((t) => !t.en).length;

      const scenarioDefects = [];
      if (emptyTurnCount > 0) {
        scenarioDefects.push(`${emptyTurnCount} empty EN turn(s)`);
      }
      if (stuckCardCount > 0) {
        scenarioDefects.push(`${stuckCardCount} stuck playback card(s)`);
      }
      if (burstOrderFailures.length > 0) {
        scenarioDefects.push(...burstOrderFailures);
      }
      if (telemetry.httpErrors.length > 0) {
        scenarioDefects.push(
          `HTTP >=400: ${telemetry.httpErrors.map((e) => `${e.status} ${new URL(e.url).pathname}`).join(', ')}`
        );
      }

      scenarioResults.push({
        id: scenario.id,
        title: scenario.title,
        complexity: scenario.complexity,
        features: scenario.features,
        salesContext: scenario.salesContext,
        loadMs,
        unlockMs,
        avgFirstByteMs,
        avgTotalTurnMs,
        stuckCardCount,
        emptyTurnCount,
        burstOrderFailures,
        copyOk,
        copiedLength: copiedText.length,
        telemetry,
        defects: scenarioDefects,
        passedStrict:
          emptyTurnCount === 0 &&
          stuckCardCount === 0 &&
          burstOrderFailures.length === 0 &&
          telemetry.consoleErrors.length === 0 &&
          telemetry.pageErrors.length === 0 &&
          telemetry.httpErrors.length === 0 &&
          copyOk,
        turns: turnsOut,
      });
    } catch (err) {
      scenarioResults.push({
        id: scenario.id,
        title: scenario.title,
        complexity: scenario.complexity,
        features: scenario.features,
        salesContext: scenario.salesContext,
        loadMs,
        unlockMs,
        avgFirstByteMs: null,
        avgTotalTurnMs: null,
        stuckCardCount: 0,
        emptyTurnCount: scenario.turns.length,
        burstOrderFailures: [],
        copyOk: false,
        copiedLength: 0,
        telemetry,
        defects: [err?.message || String(err)],
        passedStrict: false,
        turns: turnsOut,
      });
    } finally {
      if (context) {
        await context.close().catch(() => {});
      }
    }

    // Run fake-mic WAV audio probe for scenarios that define fakeMicProbeWav
    if (scenario.fakeMicProbeWav) {
      console.error(`[e2e] fake-mic probe ${scenario.id}: ${scenario.fakeMicProbeWav}`);
      try {
        const probe = await runFakeMicProbe(
          playwright,
          baseUrl,
          scenario.fakeMicProbeWav,
          state
        );
        const combinedEn = probe.enItems
          .map((e) => e.rawText || e.text)
          .filter(Boolean)
          .join(' ')
          .trim();
        const extraProbeFlags =
          scenario.fakeMicProbeWav === 's5_unfinished_pause.wav'
            ? {
                clause2Completed:
                  /100%|refund|money\s*back|full\s*refund|no\s*(?:fee|cost|charge)/i.test(
                    combinedEn
                  ),
              }
            : {};
        fakeMicProbes.push({
          scenarioId: scenario.id,
          ...probe,
          ...extraProbeFlags,
        });
      } catch (err) {
        fakeMicProbes.push({
          scenarioId: scenario.id,
          wavFile: scenario.fakeMicProbeWav,
          micStarted: false,
          error: err?.message || String(err),
          telemetry: {
            consoleErrors: [],
            pageErrors: [],
            httpErrors: [],
          },
        });
      }
    }
  }

  return { scenarioResults, fakeMicProbes };
}

function summarizeChecks(items) {
  const counts = {
    total: items.length,
    pass: 0,
    fail: 0,
    capability_missing: 0,
    skipped_live_safety: 0,
    warn_baseline_defect: 0,
  };
  for (const item of items) {
    counts[item.status] = (counts[item.status] || 0) + 1;
  }
  return counts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const playwright = await import(pathToFileURL(getPlaywrightPath()).href);

  let localServer = null;
  let baseUrl = opts.baseUrl;
  if (!baseUrl) {
    localServer = await startIsolatedLocalServer();
    baseUrl = localServer.baseUrl;
  }

  const isLiveTarget = !isLocalhostUrl(baseUrl);
  const state = {
    isLiveTarget,
    liveUnlockAttempted: false,
    liveUnlockSucceeded: false,
  };

  const browser = await playwright.chromium.launch({
    executablePath: getChromePath(),
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required'],
  });

  try {
    // Initial capability & cold load probe (kept separate so initialTelemetry stays pure)
    const capabilities = await detectCapabilities(browser, baseUrl);
    const probePage = await openFreshPage(browser, baseUrl);
    const initialTelemetry = probePage.telemetry;
    const initialLoadMs = probePage.loadMs;
    await probePage.context.close();

    const tiersOut = {};
    let tier4Out = { scenarioResults: [], fakeMicProbes: [] };

    const matchesFilter = (id) =>
      !opts.filter || opts.filter.includes(id);

    if (opts.tiers.includes('1')) {
      const results = [];
      for (const check of TIER1_CHECKS.filter((c) => matchesFilter(c.id))) {
        results.push(
          await runSingleCheck({
            check,
            browser,
            playwright,
            baseUrl,
            capabilities,
            state,
            strict: opts.strict,
          })
        );
      }
      tiersOut.tier1 = { summary: summarizeChecks(results), checks: results };
    }

    if (opts.tiers.includes('2')) {
      const results = [];
      for (const check of TIER2_CHECKS.filter((c) => matchesFilter(c.id))) {
        results.push(
          await runSingleCheck({
            check,
            browser,
            playwright,
            baseUrl,
            capabilities,
            state,
            strict: opts.strict,
          })
        );
      }
      tiersOut.tier2 = { summary: summarizeChecks(results), checks: results };
    }

    if (opts.tiers.includes('3')) {
      const results = [];
      for (const combo of TIER3_COMBOS.filter((c) => matchesFilter(c.id))) {
        results.push(
          await runSingleCheck({
            check: combo,
            browser,
            playwright,
            baseUrl,
            capabilities,
            state,
            strict: opts.strict,
          })
        );
      }
      tiersOut.tier3 = { summary: summarizeChecks(results), checks: results };
    }

    if (opts.tiers.includes('4')) {
      tier4Out = await runTier4Scenarios({
        browser,
        playwright,
        baseUrl,
        capabilities,
        state,
        strict: opts.strict,
      });
      tiersOut.tier4 = {
        summary: {
          scenarioCount: tier4Out.scenarioResults.length,
          turnCount: tier4Out.scenarioResults.reduce(
            (s, r) => s + r.turns.length,
            0
          ),
          strictPassedScenarios: tier4Out.scenarioResults.filter(
            (s) => s.passedStrict
          ).length,
          fakeMicProbeCount: tier4Out.fakeMicProbes.length,
        },
        scenarios: tier4Out.scenarioResults,
      };
    }

    const report = {
      meta: {
        timestamp: new Date().toISOString(),
        baseUrl,
        isLiveTarget,
        strict: opts.strict,
        tiersRequested: opts.tiers,
        initialLoadMs,
        featuresCataloged: FEATURES.length,
      },
      capabilityProbe: capabilities,
      initialTelemetry,
      tiers: tiersOut,
      scenarios: tier4Out.scenarioResults,
      fakeMicProbes: tier4Out.fakeMicProbes,
    };

    if (opts.judge && tier4Out.scenarioResults.length > 0) {
      const baselineData = opts.baseline
        ? JSON.parse(fs.readFileSync(path.resolve(opts.baseline), 'utf8'))
        : null;
      report.judge = await evaluateRunWithJudge({
        runData: report,
        baselineData,
      });
    }

    const allChecks = [
      ...(tiersOut.tier1?.checks || []),
      ...(tiersOut.tier2?.checks || []),
      ...(tiersOut.tier3?.checks || []),
    ];
    const totalFailures = allChecks.filter((c) => c.status === 'fail').length;
    const tier4StrictFailures = opts.strict
      ? tier4Out.scenarioResults.filter((s) => !s.passedStrict).length
      : 0;

    report.summary = {
      tier1: tiersOut.tier1?.summary || null,
      tier2: tiersOut.tier2?.summary || null,
      tier3: tiersOut.tier3?.summary || null,
      tier4: tiersOut.tier4?.summary || null,
      totalFailures: totalFailures + tier4StrictFailures,
      judgeSummary: report.judge?.summary || null,
    };

    if (opts.out) {
      const outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    console.log(JSON.stringify(report.summary, null, 2));

    if (opts.strict && report.summary.totalFailures > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    if (localServer) {
      await localServer.close();
    }
  }
}

await main();
