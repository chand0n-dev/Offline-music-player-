import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const ALLOWED_GEMINI_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3-flash-preview',
  'gemini-3.5-flash',
  'gemini-3.1-pro-preview'
]);

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a', 'audio/x-m4a',
  'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/flac', 'audio/aac',
  'audio/opus', 'audio/webm'
]);

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/manifest.webmanifest', { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8' }],
  ['/sw.js', { file: 'sw.js', type: 'application/javascript; charset=utf-8' }],
  ['/icon-192.png', { file: 'icon-192.png', type: 'image/png' }],
  ['/icon-512.png', { file: 'icon-512.png', type: 'image/png' }]
]);

function sha256(val) {
  return crypto.createHash('sha256').update(String(val)).digest();
}

function sha256Hex(val) {
  return crypto.createHash('sha256').update(String(val)).digest('hex');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function b64urlEncode(bufOrStr) {
  return Buffer.from(bufOrStr).toString('base64url');
}

function b64urlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function sanitizeStr(val, maxLen = 200) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, maxLen);
}

function parseJSONResponse(text) {
  const clean = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('AI did not return valid JSON');
  return JSON.parse(clean.slice(start, end + 1));
}

function parseUsers(env) {
  const users = new Map();
  if (env.PULSEDECK_USERS) {
    for (const pair of String(env.PULSEDECK_USERS).split(',')) {
      const idx = pair.indexOf(':');
      if (idx <= 0) continue;
      const u = sanitizeStr(pair.slice(0, idx), 64);
      const p = pair.slice(idx + 1).trim();
      if (u && p.length >= 16) users.set(u, p);
    }
  }
  if (env.PULSEDECK_ACCESS_TOKEN && String(env.PULSEDECK_ACCESS_TOKEN).trim().length >= 16) {
    if (!users.has('owner')) {
      users.set('owner', String(env.PULSEDECK_ACCESS_TOKEN).trim());
    }
  }
  return users;
}

class HttpError extends Error {
  constructor(status, message, code = 'BAD_REQUEST', retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function createConfig(env = process.env) {
  const defaultModel = sanitizeStr(env.GEMINI_MODEL || 'gemini-3.5-flash-lite', 64) || 'gemini-3.5-flash-lite';
  const origins = String(env.ALLOWED_ORIGIN || 'http://localhost:8080,http://127.0.0.1:8080')
    .split(',')
    .map(s => s.trim())
    .filter(s => s && s !== '*');
  const nodeEnv = env.NODE_ENV || 'development';

  return {
    port: Number(env.PORT || 8787),
    host: env.HOST || '127.0.0.1',
    nodeEnv,
    allowedOrigins: new Set(origins),
    users: parseUsers(env),
    sessionSecret: env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    sessionVersion: sanitizeStr(env.SESSION_VERSION || '1', 16) || '1',
    sessionTtlMs: Number(env.SESSION_TTL_MS || 12 * 60 * 60 * 1000),
    geminiApiKey: env.GEMINI_API_KEY || '',
    geminiModel: defaultModel,
    anthropicApiKey: env.ANTHROPIC_API_KEY || '',
    anthropicModel: sanitizeStr(env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514', 64),
    requestTimeoutMs: Math.max(5000, Math.min(60000, Number(env.REQUEST_TIMEOUT_MS || 30000))),
    dailyQuotaPerUser: Math.max(1, Number(env.DAILY_QUOTA_PER_USER || env.DAILY_QUOTA_PER_SESSION || 200)),
    dailyTokenQuotaPerUser: Math.max(1000, Number(env.DAILY_TOKEN_QUOTA_PER_USER || 100000)),
    dailyGlobalQuota: Math.max(1, Number(env.DAILY_GLOBAL_QUOTA || 1000)),
    serveStatic: env.SERVE_STATIC === 'true',
    httpsCookies: env.HTTPS_COOKIES === 'true' || nodeEnv === 'production',
    enforceHttps: env.ENFORCE_HTTPS ? env.ENFORCE_HTTPS === 'true' : nodeEnv === 'production',
    classifyCacheTtlMs: Number(env.CLASSIFY_CACHE_TTL_MS || 24 * 60 * 60 * 1000),
    classifyCacheMax: Number(env.CLASSIFY_CACHE_MAX || 500)
  };
}

export function createPulseDeckHandler(customConfig = null, fetchImpl = globalThis.fetch) {
  const cfg = customConfig || createConfig();
  const rateBuckets = new Map();
  const dailyUserQuotas = new Map();
  const dailyUserTokens = new Map();
  const dailyGlobalQuotas = new Map();
  const revokedSessions = new Map();

  // Safe, metadata-only classification cache & in-flight deduplication
  const classifyCache = new Map();
  const inflightClassify = new Map();

  const perfStats = {
    aiRequests: 0,
    streamRequests: 0,
    cacheHits: 0,
    dedupHits: 0,
    errors: 0,
    timeouts: 0,
    totalTtftMs: 0,
    ttftSamples: 0,
    totalGeminiMs: 0,
    geminiSamples: 0,
    totalPromptTokens: 0,
    totalOutputTokens: 0
  };

  const securityStats = {
    authFailures: 0,
    rateLimitHits: 0,
    quotaHits: 0,
    corsBlocked: 0,
    csrfBlocked: 0,
    invalidInputs: 0,
    upstreamQuotaErrors: 0
  };

  function securityAlert(type, detail) {
    if (cfg.nodeEnv !== 'test') {
      console.warn(`[SECURITY_ALERT] [${new Date().toISOString()}] type=${type} detail=${detail}`);
    }
  }

  function recordLatency({ ttftMs = null, geminiMs = null, usage = null, userId = null }) {
    if (typeof ttftMs === 'number' && ttftMs >= 0) {
      perfStats.totalTtftMs += ttftMs;
      perfStats.ttftSamples += 1;
    }
    if (typeof geminiMs === 'number' && geminiMs >= 0) {
      perfStats.totalGeminiMs += geminiMs;
      perfStats.geminiSamples += 1;
    }
    if (usage) {
      const prompt = Number(usage.promptTokenCount || 0);
      const output = Number(usage.candidatesTokenCount || 0);
      const total = Number(usage.totalTokenCount || (prompt + output));
      perfStats.totalPromptTokens += prompt;
      perfStats.totalOutputTokens += output;
      if (userId && total > 0) {
        const day = new Date().toISOString().slice(0, 10);
        const key = `${userId}:${day}`;
        dailyUserTokens.set(key, (dailyUserTokens.get(key) || 0) + total);
      }
    }
  }

  function getCachedClassify(key) {
    const entry = classifyCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      classifyCache.delete(key);
      return null;
    }
    classifyCache.delete(key);
    classifyCache.set(key, entry);
    return entry.value;
  }

  function setCachedClassify(key, value) {
    if (classifyCache.size >= cfg.classifyCacheMax) {
      const oldestKey = classifyCache.keys().next().value;
      if (oldestKey !== undefined) classifyCache.delete(oldestKey);
    }
    classifyCache.set(key, { value, expiresAt: Date.now() + cfg.classifyCacheTtlMs });
  }

  function checkRateLimit(key, limit, windowMs) {
    const now = Date.now();
    let bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      bucket = { start: now, count: 0 };
      rateBuckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000));
      securityStats.rateLimitHits += 1;
      if (securityStats.rateLimitHits % 5 === 0) securityAlert('RATE_LIMIT', `hits=${securityStats.rateLimitHits}`);
      return { allowed: false, retryAfter };
    }
    return { allowed: true, retryAfter: 0 };
  }

  function enforceRateLimits(endpoint, ip, userId) {
    const limits = endpoint === 'chat' ? { user: 20, ip: 30 } : endpoint === 'classify' ? { user: 30, ip: 45 } : { user: 10, ip: 20 };
    const rUser = checkRateLimit(`${endpoint}:u:${userId}`, limits.user, 60 * 1000);
    if (!rUser.allowed) return rUser;
    return checkRateLimit(`${endpoint}:ip:${ip}`, limits.ip, 60 * 1000);
  }

  function checkQuotas(userId) {
    const day = new Date().toISOString().slice(0, 10);
    const userKey = `${userId}:${day}`;

    const userUsed = (dailyUserQuotas.get(userKey) || 0) + 1;
    if (userUsed > cfg.dailyQuotaPerUser) {
      securityStats.quotaHits += 1;
      securityAlert('USER_QUOTA_EXCEEDED', `hits=${securityStats.quotaHits}`);
      return { ok: false, reason: 'Daily AI request quota reached for this user.' };
    }

    const userTokens = dailyUserTokens.get(userKey) || 0;
    if (userTokens >= cfg.dailyTokenQuotaPerUser) {
      securityStats.quotaHits += 1;
      securityAlert('TOKEN_QUOTA_EXCEEDED', `hits=${securityStats.quotaHits}`);
      return { ok: false, reason: 'Daily token quota reached for this user.' };
    }

    const globalUsed = (dailyGlobalQuotas.get(day) || 0) + 1;
    if (globalUsed > cfg.dailyGlobalQuota) {
      securityStats.quotaHits += 1;
      securityAlert('GLOBAL_QUOTA_EXCEEDED', `hits=${securityStats.quotaHits}`);
      return { ok: false, reason: 'Service daily capacity reached. Please try again tomorrow.' };
    }

    dailyUserQuotas.set(userKey, userUsed);
    dailyGlobalQuotas.set(day, globalUsed);
    return { ok: true };
  }

  function signSession(userId) {
    const now = Date.now();
    const payload = {
      sub: userId,
      jti: crypto.randomUUID(),
      ver: cfg.sessionVersion,
      csrf: crypto.randomBytes(16).toString('hex'),
      iat: now,
      exp: now + cfg.sessionTtlMs
    };
    const body = b64urlEncode(JSON.stringify(payload));
    const sig = crypto.createHmac('sha256', cfg.sessionSecret).update(body).digest('base64url');
    return { token: `${body}.${sig}`, payload };
  }

  function verifySessionToken(token) {
    if (!token || typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const body = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto.createHmac('sha256', cfg.sessionSecret).update(body).digest('base64url');
    if (!timingSafeEqualStr(sig, expected)) return null;
    try {
      const payload = JSON.parse(b64urlDecode(body));
      if (!payload || typeof payload.sub !== 'string' || typeof payload.jti !== 'string' || typeof payload.exp !== 'number') return null;
      if (payload.ver !== cfg.sessionVersion) return null;
      if (payload.exp <= Date.now()) return null;
      const revExp = revokedSessions.get(payload.jti);
      if (revExp && revExp > Date.now()) return null;
      return payload;
    } catch {
      return null;
    }
  }

  function getClientIP(req) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
      return fwd.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  function isLocalHostHeader(req) {
    const host = String(req.headers.host || '').toLowerCase();
    return host.startsWith('localhost') || host.startsWith('127.0.0.1');
  }

  function resolveCorsOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return { hasOrigin: false, allowed: true, origin: '' };
    if (cfg.allowedOrigins.has(origin)) return { hasOrigin: true, allowed: true, origin };
    return { hasOrigin: true, allowed: false, origin };
  }

  function baseHeaders(corsOrigin, extra = {}) {
    const headers = {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'geolocation=(), camera=(), microphone=()',
      'Cache-Control': 'no-store',
      'Vary': 'Origin',
      ...extra
    };
    if (cfg.httpsCookies || cfg.enforceHttps) {
      headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
    }
    if (corsOrigin) {
      headers['Access-Control-Allow-Origin'] = corsOrigin;
      headers['Access-Control-Allow-Credentials'] = 'true';
      headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-CSRF-Token';
      headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    }
    return headers;
  }

  function sendJSON(res, status, data, corsOrigin = '', extraHeaders = {}) {
    res.writeHead(status, baseHeaders(corsOrigin, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }));
    res.end(JSON.stringify(data));
  }

  async function readJsonBody(req, maxBytes) {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      securityStats.invalidInputs += 1;
      throw new HttpError(415, 'Content-Type must be application/json', 'UNSUPPORTED_MEDIA_TYPE');
    }
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
      return req.body;
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) {
        securityStats.invalidInputs += 1;
        throw new HttpError(413, 'Request payload exceeds allowed size limit', 'PAYLOAD_TOO_LARGE');
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      const parsed = JSON.parse(raw || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        securityStats.invalidInputs += 1;
        throw new HttpError(400, 'JSON body must be an object', 'INVALID_JSON');
      }
      return parsed;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      securityStats.invalidInputs += 1;
      throw new HttpError(400, 'Malformed JSON request body', 'INVALID_JSON');
    }
  }

  function selectGeminiModel(requested) {
    const clean = sanitizeStr(requested || '', 64);
    if (clean && (ALLOWED_GEMINI_MODELS.has(clean) || clean === cfg.geminiModel) && /^[a-zA-Z0-9._-]{1,64}$/.test(clean)) {
      return clean;
    }
    if (/^[a-zA-Z0-9._-]{1,64}$/.test(cfg.geminiModel)) {
      return cfg.geminiModel;
    }
    return 'gemini-3.5-flash-lite';
  }

  function buildGeminiGenerationConfig({ jsonMode = false, temperature = 0.15, maxOutputTokens = 512, model = '' }) {
    const genCfg = { temperature, maxOutputTokens };
    if (jsonMode) genCfg.responseMimeType = 'application/json';
    if (model.startsWith('gemini-3')) {
      genCfg.thinkingConfig = { thinkingLevel: 'MINIMAL' };
    }
    return genCfg;
  }

  async function withTransientRetry(fn, signal) {
    const delays = [200, 600];
    let lastErr;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (signal?.aborted) throw new HttpError(499, 'Request cancelled by client.', 'CLIENT_ABORTED');
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (!(err instanceof HttpError) || !err.retryable || attempt === delays.length) {
          throw err;
        }
        const jitter = Math.floor(Math.random() * 100);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, delays[attempt] + jitter);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new HttpError(499, 'Request cancelled by client.', 'CLIENT_ABORTED'));
          }, { once: true });
        });
      }
    }
    throw lastErr;
  }

  function mapGeminiHttpError(status, model) {
    if (status === 401 || status === 403) {
      return new HttpError(502, 'Gemini API key was rejected by Google. Check server GEMINI_API_KEY.', 'PROVIDER_AUTH_ERROR', false);
    }
    if (status === 404) {
      return new HttpError(502, `Gemini model "${model}" is unavailable for this account. Try gemini-3.5-flash-lite or gemini-3.6-flash.`, 'MODEL_UNAVAILABLE', false);
    }
    if (status === 429) {
      securityStats.upstreamQuotaErrors += 1;
      securityAlert('UPSTREAM_QUOTA_429', `count=${securityStats.upstreamQuotaErrors}`);
      return new HttpError(429, 'Gemini API quota or rate limit reached. Please try again later.', 'PROVIDER_QUOTA', false);
    }
    const retryable = status === 500 || status === 502 || status === 503 || status === 504;
    return new HttpError(502, `Gemini API returned status ${status}.`, 'PROVIDER_ERROR', retryable);
  }

  async function askGemini(parts, { systemText = '', jsonMode = false, modelName = '', temperature = 0.15, maxOutputTokens = 512, signal = null, userId = null } = {}) {
    const model = selectGeminiModel(modelName);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const bodyObj = {
      contents: [{ parts }],
      generationConfig: buildGeminiGenerationConfig({ jsonMode, temperature, maxOutputTokens, model })
    };
    if (systemText) bodyObj.systemInstruction = { parts: [{ text: systemText }] };
    const bodyStr = JSON.stringify(bodyObj);

    return withTransientRetry(async () => {
      const t0 = Date.now();
      const timeoutSignal = AbortSignal.timeout(cfg.requestTimeoutMs);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

      let response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiApiKey },
          body: bodyStr,
          signal: combinedSignal
        });
      } catch (err) {
        if (signal?.aborted) throw new HttpError(499, 'Request cancelled by client.', 'CLIENT_ABORTED', false);
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          perfStats.timeouts += 1;
          throw new HttpError(504, 'AI provider request timed out.', 'PROVIDER_TIMEOUT', true);
        }
        throw new HttpError(502, 'Could not reach Gemini API.', 'PROVIDER_NETWORK_ERROR', true);
      }

      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw mapGeminiHttpError(response.status, model);

      const geminiMs = Date.now() - t0;
      const text = payload.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
      if (!text) throw new HttpError(502, 'Gemini returned an empty response.', 'EMPTY_RESPONSE', false);
      const usage = payload.usageMetadata || null;
      recordLatency({ geminiMs, usage, userId });

      return { provider: 'Gemini', model, text, geminiMs, usage };
    }, signal);
  }

  async function streamGemini(parts, { systemText = '', modelName = '', temperature = 0.25, maxOutputTokens = 512, signal = null } = {}) {
    const model = selectGeminiModel(modelName);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const bodyObj = {
      contents: [{ parts }],
      generationConfig: buildGeminiGenerationConfig({ jsonMode: false, temperature, maxOutputTokens, model })
    };
    if (systemText) bodyObj.systemInstruction = { parts: [{ text: systemText }] };

    const timeoutSignal = AbortSignal.timeout(cfg.requestTimeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const t0 = Date.now();

    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiApiKey },
        body: JSON.stringify(bodyObj),
        signal: combinedSignal
      });
    } catch (err) {
      if (signal?.aborted) throw new HttpError(499, 'Request cancelled by client.', 'CLIENT_ABORTED', false);
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        perfStats.timeouts += 1;
        throw new HttpError(504, 'AI provider stream timed out.', 'PROVIDER_TIMEOUT', false);
      }
      throw new HttpError(502, 'Could not reach Gemini API.', 'PROVIDER_NETWORK_ERROR', false);
    }

    if (!response.ok) throw mapGeminiHttpError(response.status, model);
    if (!response.body) throw new HttpError(502, 'Gemini stream returned no body.', 'EMPTY_RESPONSE', false);

    return { response, model, startedAt: t0 };
  }

  async function askClaude(prompt, maxTokens = 512) {
    const t0 = Date.now();
    let response;
    try {
      response = await fetchImpl('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': cfg.anthropicApiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: cfg.anthropicModel,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }]
        }),
        signal: AbortSignal.timeout(cfg.requestTimeoutMs)
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        perfStats.timeouts += 1;
        throw new HttpError(504, 'AI provider request timed out.', 'PROVIDER_TIMEOUT');
      }
      throw new HttpError(502, 'Could not reach Claude API.', 'PROVIDER_NETWORK_ERROR');
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new HttpError(502, 'Claude API key was rejected.', 'PROVIDER_AUTH_ERROR');
      if (response.status === 429) throw new HttpError(429, 'Claude API quota reached.', 'PROVIDER_QUOTA');
      throw new HttpError(502, `Claude API returned status ${response.status}.`, 'PROVIDER_ERROR');
    }
    const text = payload.content?.map(x => x.text || '').join('') || '';
    if (!text) throw new HttpError(502, 'Claude returned an empty response.', 'EMPTY_RESPONSE');
    return { provider: 'Claude', model: cfg.anthropicModel, text, geminiMs: Date.now() - t0, usage: null };
  }

  async function askAI(parts, opts = {}) {
    if (!cfg.geminiApiKey && !cfg.anthropicApiKey) {
      throw new HttpError(503, 'No AI provider key is configured on the server.', 'NO_PROVIDER');
    }
    let lastError = null;
    if (cfg.geminiApiKey) {
      try {
        return await askGemini(parts, opts);
      } catch (e) {
        lastError = e;
        if (!cfg.anthropicApiKey || e.code === 'CLIENT_ABORTED') throw e;
      }
    }
    if (cfg.anthropicApiKey) {
      const textPrompt = [opts.systemText, ...parts.map(p => p.text || '')].filter(Boolean).join('\n');
      try {
        return await askClaude(textPrompt, opts.maxOutputTokens || 512);
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError || new HttpError(502, 'All configured AI providers failed.', 'PROVIDER_ERROR');
  }

  function authenticateRequest(req, cors) {
    if (cfg.users.size === 0) {
      throw new HttpError(503, 'Server authentication is not configured (set PULSEDECK_ACCESS_TOKEN or PULSEDECK_USERS).', 'AUTH_NOT_CONFIGURED');
    }

    const authHeader = String(req.headers.authorization || '');
    let token = '';
    let viaCookie = false;

    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies.pulsedeck_session) {
        token = cookies.pulsedeck_session;
        viaCookie = true;
      }
    }

    const session = verifySessionToken(token);
    if (!session) {
      securityStats.authFailures += 1;
      if (securityStats.authFailures % 5 === 0) securityAlert('AUTH_FAILURES', `count=${securityStats.authFailures}`);
      throw new HttpError(401, 'Authentication required. Please sign in with your server access passcode.', 'UNAUTHORIZED');
    }

    // Strict CSRF protection for cookie-authenticated POST requests
    if (viaCookie && req.method === 'POST') {
      const originOrRef = req.headers.origin || (req.headers.referer ? (() => { try { return new URL(req.headers.referer).origin; } catch { return ''; } })() : '');
      const csrfHeader = String(req.headers['x-csrf-token'] || '');
      if (originOrRef && !cfg.allowedOrigins.has(originOrRef) && !cors.allowed) {
        securityStats.csrfBlocked += 1;
        securityAlert('CSRF_ORIGIN_BLOCKED', `count=${securityStats.csrfBlocked}`);
        throw new HttpError(403, 'Cross-site cookie request blocked.', 'CSRF_BLOCKED');
      }
      if (!csrfHeader || !timingSafeEqualStr(csrfHeader, session.csrf)) {
        securityStats.csrfBlocked += 1;
        securityAlert('CSRF_TOKEN_MISMATCH', `count=${securityStats.csrfBlocked}`);
        throw new HttpError(403, 'Missing or invalid CSRF token.', 'CSRF_BLOCKED');
      }
    }

    return session;
  }

  const CLASSIFY_SYSTEM_PROMPT =
    'Classify song into JSON: {"language":"Hindi|English|Unknown","genre":"string","moods":["string"],"primaryMood":"string","confidence":0.0,"reason":"short"}. ' +
    'Language must be Hindi, English, or Unknown (never infer from artist nationality). ' +
    'Allowed moods: Sad, Happy, Love, Calm, Energetic, Romantic, Motivational, Dark, Party, Chill, Unknown. Phonk is a genre. ' +
    'If evidence is weak, use Unknown and confidence < 0.7.';

  const CHAT_SYSTEM_PROMPT_BASE =
    'You are a concise PulseDeck music-library assistant. Allowed library languages: Hindi, English. ' +
    'Never claim to hear audio, move files, or edit app data; explain which app button to use instead. Keep replies brief and helpful.';

  function buildChatPayload(x) {
    const message = sanitizeStr(x.message, 1500);
    if (!message) {
      securityStats.invalidInputs += 1;
      throw new HttpError(400, 'Message cannot be empty.', 'VALIDATION_ERROR');
    }

    const agentName = sanitizeStr(x.agentName || 'Pulse', 32) || 'Pulse';
    const rawHistory = Array.isArray(x.history) ? x.history.slice(-6) : [];
    const historyLines = rawHistory
      .filter(h => h && typeof h.text === 'string' && (h.role === 'user' || h.role === 'bot'))
      .map(h => `${h.role === 'user' ? 'User' : agentName}: ${sanitizeStr(h.text, 240)}`);

    const rawLib = Array.isArray(x.library) ? x.library.slice(0, 20) : [];
    const library = rawLib.map(item => ({
      t: sanitizeStr(item?.title, 80),
      a: sanitizeStr(item?.artist, 60),
      l: sanitizeStr(item?.language, 16),
      g: sanitizeStr(item?.genre, 32),
      m: sanitizeStr(item?.mood, 24)
    }));

    const stats = x.stats && typeof x.stats === 'object' ? {
      total: Math.max(0, Number(x.stats.total) || 0),
      classified: Math.max(0, Number(x.stats.classified) || 0),
      hindi: Math.max(0, Number(x.stats.hindi) || 0),
      english: Math.max(0, Number(x.stats.english) || 0)
    } : null;

    const contextParts = [];
    if (stats) contextParts.push(`Library stats: ${JSON.stringify(stats)}`);
    if (library.length) contextParts.push(`Relevant tracks (${library.length}): ${JSON.stringify(library)}`);
    if (historyLines.length) contextParts.push(`Recent chat:\n${historyLines.join('\n')}`);
    contextParts.push(`User: ${message}`);

    return {
      systemText: `Your name is ${agentName}. ${CHAT_SYSTEM_PROMPT_BASE}`,
      userPrompt: contextParts.join('\n')
    };
  }

  return async function handleRequest(req, res) {
    const reqStartMs = Date.now();
    const urlPath = (req.url || '/').split('?')[0];
    const cors = resolveCorsOrigin(req);
    const ip = getClientIP(req);

    if (urlPath.startsWith('/api/') && cfg.enforceHttps && !isLocalHostHeader(req)) {
      const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
      if (proto === 'http') {
        return sendJSON(res, 426, { error: 'HTTPS is required in production.', code: 'HTTPS_REQUIRED' });
      }
    }

    if (urlPath.startsWith('/api/') && cors.hasOrigin && !cors.allowed) {
      securityStats.corsBlocked += 1;
      return sendJSON(res, 403, { error: 'Origin not allowed' });
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, baseHeaders(cors.allowed ? cors.origin : ''));
      res.end();
      return;
    }

    try {
      if (req.method === 'GET' && urlPath === '/health') {
        return sendJSON(res, 200, { ok: true, service: 'PulseDeck AI' }, cors.origin);
      }

      if (cfg.serveStatic && req.method === 'GET' && STATIC_FILES.has(urlPath)) {
        const entry = STATIC_FILES.get(urlPath);
        const filePath = path.join(ROOT_DIR, entry.file);
        const content = await fs.readFile(filePath);
        res.writeHead(200, baseHeaders('', {
          'Content-Type': entry.type,
          'Cache-Control': urlPath === '/sw.js' ? 'no-cache' : 'public, max-age=300',
          'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' https://generativelanguage.googleapis.com https://lrclib.net http://localhost:* http://127.0.0.1:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
        }));
        res.end(content);
        return;
      }

      if (urlPath === '/api/auth/session') {
        if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
        if (cfg.users.size === 0) {
          throw new HttpError(503, 'Server authentication is not configured.', 'AUTH_NOT_CONFIGURED');
        }
        const rl = checkRateLimit(`auth:${ip}`, 5, 5 * 60 * 1000);
        if (!rl.allowed) {
          return sendJSON(res, 429, { error: 'Too many authentication attempts. Try again later.' }, cors.origin, { 'Retry-After': String(rl.retryAfter) });
        }
        const x = await readJsonBody(req, 8 * 1024);
        const supplied = typeof x.token === 'string' ? x.token.trim() : '';
        const requestedUser = sanitizeStr(x.username || 'owner', 64) || 'owner';
        const expectedPass = cfg.users.get(requestedUser);

        if (!supplied || !expectedPass || !timingSafeEqualStr(supplied, expectedPass)) {
          securityStats.authFailures += 1;
          if (securityStats.authFailures % 5 === 0) securityAlert('AUTH_FAILURES', `count=${securityStats.authFailures}`);
          throw new HttpError(401, 'Invalid credentials.', 'INVALID_CREDENTIALS');
        }

        const { token, payload } = signSession(requestedUser);
        const isSecure = cfg.httpsCookies || req.headers['x-forwarded-proto'] === 'https';
        const cookieParts = [
          `pulsedeck_session=${encodeURIComponent(token)}`,
          'HttpOnly', 'SameSite=Strict', 'Path=/api',
          `Max-Age=${Math.floor(cfg.sessionTtlMs / 1000)}`
        ];
        const csrfCookieParts = [
          `pulsedeck_csrf=${encodeURIComponent(payload.csrf)}`,
          'SameSite=Strict', 'Path=/',
          `Max-Age=${Math.floor(cfg.sessionTtlMs / 1000)}`
        ];
        if (isSecure) {
          cookieParts.push('Secure');
          csrfCookieParts.push('Secure');
        }
        return sendJSON(res, 200, {
          ok: true,
          userId: requestedUser,
          sessionToken: token,
          csrfToken: payload.csrf,
          expiresAt: payload.exp
        }, cors.origin, { 'Set-Cookie': [cookieParts.join('; '), csrfCookieParts.join('; ')] });
      }

      if (urlPath === '/api/auth/logout') {
        if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
        const authHeader = String(req.headers.authorization || '');
        const cookies = parseCookies(req.headers.cookie);
        const tok = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : (cookies.pulsedeck_session || '');
        const sess = verifySessionToken(tok);
        if (sess) revokedSessions.set(sess.jti, sess.exp);
        return sendJSON(res, 200, { ok: true }, cors.origin, {
          'Set-Cookie': [
            'pulsedeck_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0',
            'pulsedeck_csrf=; SameSite=Strict; Path=/; Max-Age=0'
          ]
        });
      }

      if (urlPath.startsWith('/api/')) {
        const session = authenticateRequest(req, cors);

        if (urlPath === '/api/metrics') {
          if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
          return sendJSON(res, 200, {
            ok: true,
            userId: session.sub,
            providers: { gemini: Boolean(cfg.geminiApiKey), claude: Boolean(cfg.anthropicApiKey) },
            model: cfg.geminiModel,
            metrics: {
              aiRequests: perfStats.aiRequests,
              streamRequests: perfStats.streamRequests,
              cacheHits: perfStats.cacheHits,
              dedupHits: perfStats.dedupHits,
              errors: perfStats.errors,
              timeouts: perfStats.timeouts,
              avgTtftMs: perfStats.ttftSamples ? Math.round(perfStats.totalTtftMs / perfStats.ttftSamples) : 0,
              avgGeminiLatencyMs: perfStats.geminiSamples ? Math.round(perfStats.totalGeminiMs / perfStats.geminiSamples) : 0,
              totalPromptTokens: perfStats.totalPromptTokens,
              totalOutputTokens: perfStats.totalOutputTokens
            },
            security: securityStats
          }, cors.origin);
        }

        if (urlPath === '/api/test') {
          if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
          const rl = enforceRateLimits('test', ip, session.sub);
          if (!rl.allowed) return sendJSON(res, 429, { error: 'Rate limit exceeded' }, cors.origin, { 'Retry-After': String(rl.retryAfter) });
          const x = await readJsonBody(req, 4 * 1024);
          perfStats.aiRequests += 1;
          const result = await askAI([{ text: 'Return JSON: {"ok":true}' }], {
            jsonMode: true, modelName: x.model, temperature: 0, maxOutputTokens: 32, userId: session.sub
          });
          let parsed = {};
          try { parsed = parseJSONResponse(result.text); } catch { parsed = { ok: true }; }
          return sendJSON(res, 200, {
            ok: Boolean(parsed.ok ?? true),
            provider: result.provider,
            model: result.model,
            metrics: { totalMs: Date.now() - reqStartMs, geminiMs: result.geminiMs }
          }, cors.origin);
        }

        if (urlPath === '/api/classify') {
          if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
          const rl = enforceRateLimits('classify', ip, session.sub);
          if (!rl.allowed) return sendJSON(res, 429, { error: 'Rate limit exceeded' }, cors.origin, { 'Retry-After': String(rl.retryAfter) });
          const quota = checkQuotas(session.sub);
          if (!quota.ok) throw new HttpError(429, quota.reason, 'QUOTA_EXCEEDED');

          const x = await readJsonBody(req, 26 * 1024 * 1024);
          const metadata = {
            title: sanitizeStr(x.title, 200),
            artist: sanitizeStr(x.artist, 200),
            album: sanitizeStr(x.album, 200),
            filename: sanitizeStr(x.filename, 240),
            duration: Number.isFinite(Number(x.duration)) ? Math.max(0, Math.min(86400, Number(x.duration))) : 0
          };
          if (!metadata.title && !metadata.filename) {
            securityStats.invalidInputs += 1;
            throw new HttpError(400, 'Song title or filename is required.', 'VALIDATION_ERROR');
          }

          const hasAudio = typeof x.audioBase64 === 'string' && x.audioBase64.length > 0;
          const selectedModel = selectGeminiModel(x.model);
          const cacheKey = !hasAudio ? sha256Hex(`${selectedModel}|${metadata.title}|${metadata.artist}|${metadata.album}|${metadata.filename}|${Math.round(metadata.duration)}`) : '';

          if (cacheKey) {
            const cached = getCachedClassify(cacheKey);
            if (cached) {
              perfStats.cacheHits += 1;
              return sendJSON(res, 200, {
                ...cached,
                metrics: { totalMs: Date.now() - reqStartMs, geminiMs: 0, cached: true, deduped: false }
              }, cors.origin);
            }
          }

          const parts = [{ text: `Metadata: ${JSON.stringify(metadata)}` }];
          if (hasAudio) {
            const mime = sanitizeStr(x.audioMime || 'audio/mpeg', 64).toLowerCase();
            if (!ALLOWED_AUDIO_MIMES.has(mime)) {
              securityStats.invalidInputs += 1;
              throw new HttpError(400, 'Unsupported audio MIME type.', 'VALIDATION_ERROR');
            }
            if (!/^[A-Za-z0-9+/=]+$/.test(x.audioBase64)) {
              securityStats.invalidInputs += 1;
              throw new HttpError(400, 'Invalid base64 audio payload.', 'VALIDATION_ERROR');
            }
            if (Math.floor(x.audioBase64.length * 0.75) > 18 * 1024 * 1024) {
              securityStats.invalidInputs += 1;
              throw new HttpError(413, 'Audio exceeds 18 MB limit.', 'PAYLOAD_TOO_LARGE');
            }
            parts.push({ inline_data: { mime_type: mime, data: x.audioBase64 } });
          }

          const runClassify = async () => {
            perfStats.aiRequests += 1;
            const result = await askAI(parts, {
              systemText: CLASSIFY_SYSTEM_PROMPT,
              jsonMode: true,
              modelName: selectedModel,
              temperature: 0.1,
              maxOutputTokens: 256,
              userId: session.sub
            });
            const data = parseJSONResponse(result.text);
            const language = ['Hindi', 'English'].includes(data.language) ? data.language : 'Unknown';
            const genre = sanitizeStr(data.genre || 'Unknown', 48) || 'Unknown';
            const moods = Array.isArray(data.moods) ? data.moods.filter(m => typeof m === 'string').map(m => sanitizeStr(m, 32)).filter(Boolean).slice(0, 5) : [];
            const primaryMood = sanitizeStr(data.primaryMood || moods[0] || 'Unknown', 32) || 'Unknown';
            const confidence = Math.max(0, Math.min(1, Number(data.confidence) || 0));
            const reason = sanitizeStr(data.reason || 'Insufficient explanation supplied.', 300);
            const status = language !== 'Unknown' && genre !== 'Unknown' && confidence >= 0.8 ? 'classified' : 'unsorted';

            const out = {
              language, genre, moods, primaryMood, confidence, reason, status,
              provider: result.provider, model: result.model,
              evidence: hasAudio ? 'audio_and_metadata' : 'metadata_only',
              confidenceIsModelEstimate: true
            };
            if (cacheKey) setCachedClassify(cacheKey, out);
            return { out, geminiMs: result.geminiMs, usage: result.usage };
          };

          let deduped = false;
          let promise = cacheKey ? inflightClassify.get(cacheKey) : null;
          if (promise) {
            deduped = true;
            perfStats.dedupHits += 1;
          } else {
            promise = runClassify();
            if (cacheKey) {
              inflightClassify.set(cacheKey, promise);
              promise.finally(() => inflightClassify.delete(cacheKey));
            }
          }

          const { out, geminiMs, usage } = await promise;
          return sendJSON(res, 200, {
            ...out,
            metrics: {
              totalMs: Date.now() - reqStartMs,
              geminiMs,
              cached: false,
              deduped,
              promptTokens: usage?.promptTokenCount || 0,
              outputTokens: usage?.candidatesTokenCount || 0
            }
          }, cors.origin);
        }

        if (urlPath === '/api/chat/stream') {
          if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
          const rl = enforceRateLimits('chat', ip, session.sub);
          if (!rl.allowed) return sendJSON(res, 429, { error: 'Rate limit exceeded' }, cors.origin, { 'Retry-After': String(rl.retryAfter) });
          const quota = checkQuotas(session.sub);
          if (!quota.ok) throw new HttpError(429, quota.reason, 'QUOTA_EXCEEDED');
          if (!cfg.geminiApiKey) throw new HttpError(503, 'Gemini API key is not configured for streaming.', 'NO_PROVIDER');

          const x = await readJsonBody(req, 64 * 1024);
          const { systemText, userPrompt } = buildChatPayload(x);
          const abortController = new AbortController();
          req.on('close', () => {
            if (!res.writableEnded) abortController.abort();
          });

          perfStats.aiRequests += 1;
          perfStats.streamRequests += 1;

          const { response: upstream, model, startedAt } = await streamGemini([{ text: userPrompt }], {
            systemText, modelName: x.model, temperature: 0.25, maxOutputTokens: 512, signal: abortController.signal
          });

          res.writeHead(200, baseHeaders(cors.origin, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-store',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
          }));
          res.flushHeaders?.();

          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let ttftMs = null;
          let usage = null;

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split(/\r?\n/);
              buffer = lines.pop() || '';
              for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                const jsonStr = line.slice(5).trim();
                if (!jsonStr || jsonStr === '[DONE]') continue;
                try {
                  const chunk = JSON.parse(jsonStr);
                  if (chunk.usageMetadata) usage = chunk.usageMetadata;
                  const delta = chunk.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
                  if (delta) {
                    if (ttftMs === null) ttftMs = Date.now() - startedAt;
                    res.write(`event: chunk\ndata: ${JSON.stringify({ text: delta, ttftMs })}\n\n`);
                  }
                } catch {
                  // Ignore partial SSE lines
                }
              }
            }

            const geminiMs = Date.now() - startedAt;
            const totalMs = Date.now() - reqStartMs;
            recordLatency({ ttftMs: ttftMs ?? geminiMs, geminiMs, usage, userId: session.sub });

            res.write(`event: done\ndata: ${JSON.stringify({
              provider: 'Gemini',
              model,
              metrics: {
                ttftMs: ttftMs ?? geminiMs,
                geminiMs,
                totalMs,
                backendOverheadMs: Math.max(0, totalMs - geminiMs),
                promptTokens: usage?.promptTokenCount || 0,
                outputTokens: usage?.candidatesTokenCount || 0,
                totalTokens: usage?.totalTokenCount || 0
              }
            })}\n\n`);
          } catch {
            if (!abortController.signal.aborted && !res.writableEnded) {
              perfStats.errors += 1;
              res.write(`event: error\ndata: ${JSON.stringify({ error: 'Stream interrupted.', code: 'STREAM_ERROR' })}\n\n`);
            }
          } finally {
            if (!res.writableEnded) res.end();
          }
          return;
        }

        if (urlPath === '/api/chat') {
          if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed', 'METHOD_NOT_ALLOWED');
          const rl = enforceRateLimits('chat', ip, session.sub);
          if (!rl.allowed) return sendJSON(res, 429, { error: 'Rate limit exceeded' }, cors.origin, { 'Retry-After': String(rl.retryAfter) });
          const quota = checkQuotas(session.sub);
          if (!quota.ok) throw new HttpError(429, quota.reason, 'QUOTA_EXCEEDED');

          const x = await readJsonBody(req, 64 * 1024);
          const { systemText, userPrompt } = buildChatPayload(x);

          perfStats.aiRequests += 1;
          const result = await askAI([{ text: userPrompt }], {
            systemText, jsonMode: false, modelName: x.model, temperature: 0.25, maxOutputTokens: 512, userId: session.sub
          });
          const totalMs = Date.now() - reqStartMs;
          return sendJSON(res, 200, {
            reply: result.text,
            provider: result.provider,
            model: result.model,
            metrics: {
              totalMs,
              geminiMs: result.geminiMs,
              backendOverheadMs: Math.max(0, totalMs - result.geminiMs),
              promptTokens: result.usage?.promptTokenCount || 0,
              outputTokens: result.usage?.candidatesTokenCount || 0,
              totalTokens: result.usage?.totalTokenCount || 0
            }
          }, cors.origin);
        }

        return sendJSON(res, 404, { error: 'Not found' }, cors.origin);
      }

      return sendJSON(res, 404, { error: 'Not found' }, cors.origin);
    } catch (e) {
      if (e?.code !== 'CLIENT_ABORTED') perfStats.errors += 1;
      const status = e instanceof HttpError ? e.status : 500;
      const code = e instanceof HttpError ? e.code : 'INTERNAL_ERROR';
      const message = e instanceof HttpError ? e.message : 'Internal server error';
      if (status >= 500) {
        console.error(`[${new Date().toISOString()}] ${req.method} ${urlPath} -> ${status} (${code})`);
      }
      if (!res.headersSent) {
        return sendJSON(res, status, { error: message, code }, cors.allowed ? cors.origin : '');
      }
      if (!res.writableEnded) res.end();
    } finally {
      if (cfg.nodeEnv !== 'test') {
        const ms = Date.now() - reqStartMs;
        res.on('finish', () => {
          console.log(`[${new Date().toISOString()}] ${req.method} ${urlPath} ${res.statusCode} ${ms}ms`);
        });
      }
    }
  };
}

export function createPulseDeckServer(customConfig = null, fetchImpl = globalThis.fetch) {
  const cfg = customConfig || createConfig();
  const handler = createPulseDeckHandler(cfg, fetchImpl);
  const server = http.createServer(handler);
  server.requestTimeout = cfg.requestTimeoutMs + 5000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 60000;
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = createConfig();
  if (cfg.nodeEnv === 'production' && cfg.users.size === 0) {
    console.error('FATAL: PULSEDECK_ACCESS_TOKEN or PULSEDECK_USERS (min 16 chars) must be set in production.');
    process.exit(1);
  }
  const server = createPulseDeckServer(cfg);
  server.listen(cfg.port, cfg.host, () => {
    console.log(`PulseDeck AI server listening on http://${cfg.host}:${cfg.port}`);
  });
}
