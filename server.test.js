import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createConfig, createPulseDeckServer } from './server.js';

function startTestServer(envOverrides = {}, fetchMock = null) {
  const cfg = createConfig({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    ALLOWED_ORIGIN: 'http://localhost:8080',
    PULSEDECK_ACCESS_TOKEN: 'test-access-token-123456',
    SESSION_SECRET: 'test-session-secret-1234567890abcdef',
    GEMINI_API_KEY: 'AIzaTestPlaceholderKeyDoNotUse',
    GEMINI_MODEL: 'gemini-3.5-flash-lite',
    DAILY_QUOTA_PER_SESSION: '50',
    ...envOverrides
  });
  const server = createPulseDeckServer(cfg, fetchMock || globalThis.fetch);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}`, cfg });
    });
  });
}

async function getSessionToken(baseUrl, token = 'test-access-token-123456') {
  const res = await fetch(`${baseUrl}/api/auth/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8080' },
    body: JSON.stringify({ token })
  });
  const data = await res.json();
  return { res, data };
}

test('health endpoint is minimal and authenticated /api/metrics reports stats without leaking secrets', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.metrics, undefined);

    const unauthMetrics = await fetch(`${baseUrl}/api/metrics`);
    assert.equal(unauthMetrics.status, 401);

    const { data: auth } = await getSessionToken(baseUrl);
    const mRes = await fetch(`${baseUrl}/api/metrics`, { headers: { Authorization: `Bearer ${auth.sessionToken}` } });
    assert.equal(mRes.status, 200);
    const mBody = await mRes.json();
    assert.equal(mBody.model, 'gemini-3.5-flash-lite');
    assert.equal(mBody.providers.gemini, true);
    assert.ok(mBody.metrics && mBody.security);
    assert.equal(JSON.stringify(mBody).includes('AIzaTestPlaceholderKeyDoNotUse'), false);
  } finally {
    server.close();
  }
});

test('fail-closed when PULSEDECK_ACCESS_TOKEN is missing or too short', async () => {
  const { server, baseUrl } = await startTestServer({ PULSEDECK_ACCESS_TOKEN: 'short' });
  try {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' })
    });
    assert.equal(res.status, 503);
  } finally {
    server.close();
  }
});

test('rejects unauthorized requests and tampered tokens', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const r1 = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' })
    });
    assert.equal(r1.status, 401);

    const r2 = await fetch(`${baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer forged.token' },
      body: JSON.stringify({ message: 'hi' })
    });
    assert.equal(r2.status, 401);

    const badLogin = await getSessionToken(baseUrl, 'wrong-passcode');
    assert.equal(badLogin.res.status, 401);
  } finally {
    server.close();
  }
});

test('enforces CORS allowlist', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const bad = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ message: 'hi' })
    });
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get('access-control-allow-origin'), null);

    const good = await getSessionToken(baseUrl);
    assert.equal(good.res.status, 200);
    assert.equal(good.res.headers.get('access-control-allow-origin'), 'http://localhost:8080');
    assert.ok(good.res.headers.get('set-cookie')?.includes('HttpOnly'));
    assert.ok(good.res.headers.get('set-cookie')?.includes('SameSite=Strict'));
  } finally {
    server.close();
  }
});

test('validates content-type, method, and input fields', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const { data: auth } = await getSessionToken(baseUrl);

    const wrongMethod = await fetch(`${baseUrl}/api/chat`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${auth.sessionToken}` }
    });
    assert.equal(wrongMethod.status, 405);

    const wrongCt = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${auth.sessionToken}` },
      body: 'hello'
    });
    assert.equal(wrongCt.status, 415);

    const emptyMsg = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.sessionToken}` },
      body: JSON.stringify({ message: '   ' })
    });
    assert.equal(emptyMsg.status, 400);

    const badMime = await fetch(`${baseUrl}/api/classify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.sessionToken}` },
      body: JSON.stringify({ title: 'Test', audioBase64: 'AAAA', audioMime: 'text/html' })
    });
    assert.equal(badMime.status, 400);
  } finally {
    server.close();
  }
});

test('Gemini integration uses x-goog-api-key, gemini-3.5-flash-lite, MINIMAL thinking, and bounded output', async () => {
  const seenCalls = [];
  const fetchMock = async (url, init) => {
    seenCalls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    const textPrompt = init.body.includes('Metadata:')
      ? JSON.stringify({ language: 'Hindi', genre: 'Bollywood', moods: ['Love', 'Romantic'], primaryMood: 'Love', confidence: 0.92, reason: 'Hindi Bollywood romantic track.' })
      : init.body.includes('"ok":true')
        ? JSON.stringify({ ok: true })
        : 'You have 1 Hindi Bollywood track in your library.';

    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: textPrompt }] } }],
      usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 18, totalTokenCount: 60 }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const { server, baseUrl } = await startTestServer({}, fetchMock);
  try {
    const { data: auth } = await getSessionToken(baseUrl);
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.sessionToken}` };

    const testRes = await fetch(`${baseUrl}/api/test`, { method: 'POST', headers, body: '{}' });
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);
    assert.equal(testJson.model, 'gemini-3.5-flash-lite');

    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        message: 'What is in my library?',
        stats: { total: 1, classified: 1, hindi: 1, english: 0 },
        library: [{ title: 'Tum Hi Ho', artist: 'Arijit Singh', language: 'Hindi', genre: 'Bollywood', mood: 'Love' }],
        history: [{ role: 'user', text: 'Hi' }, { role: 'bot', text: 'Hello!' }]
      })
    });
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();
    assert.ok(chatJson.reply.includes('Hindi Bollywood'));
    assert.equal(chatJson.metrics.totalTokens, 60);

    const clsRes = await fetch(`${baseUrl}/api/classify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Tum Hi Ho', artist: 'Arijit Singh', filename: 'tum_hi_ho.mp3', duration: 262 })
    });
    assert.equal(clsRes.status, 200);
    const clsJson = await clsRes.json();
    assert.equal(clsJson.language, 'Hindi');
    assert.equal(clsJson.genre, 'Bollywood');
    assert.equal(clsJson.status, 'classified');
    assert.equal(clsJson.metrics.cached, false);

    // Second identical classify call should hit metadata cache with 0 upstream calls
    const clsCached = await fetch(`${baseUrl}/api/classify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Tum Hi Ho', artist: 'Arijit Singh', filename: 'tum_hi_ho.mp3', duration: 262 })
    });
    assert.equal(clsCached.status, 200);
    const clsCachedJson = await clsCached.json();
    assert.equal(clsCachedJson.metrics.cached, true);
    assert.equal(clsCachedJson.metrics.geminiMs, 0);

    assert.equal(seenCalls.length, 3);
    for (const c of seenCalls) {
      assert.equal(c.url.includes('key='), false);
      assert.equal(c.url.includes('gemini-3.5-flash-lite:generateContent'), true);
      assert.equal(c.headers['x-goog-api-key'], 'AIzaTestPlaceholderKeyDoNotUse');
      assert.deepEqual(c.body.generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
    }
    assert.equal(seenCalls[1].body.generationConfig.responseMimeType, undefined);
    assert.equal(seenCalls[1].body.generationConfig.maxOutputTokens, 512);
    assert.equal(seenCalls[2].body.generationConfig.responseMimeType, 'application/json');
    assert.equal(seenCalls[2].body.generationConfig.maxOutputTokens, 256);
  } finally {
    server.close();
  }
});

test('POST /api/chat/stream streams SSE chunks and metrics progressively', async () => {
  const fetchMock = async (url) => {
    assert.ok(String(url).includes(':streamGenerateContent?alt=sse'));
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(enc.encode('data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}\n\n'));
        await new Promise(r => setTimeout(r, 15));
        controller.enqueue(enc.encode('data: {"candidates":[{"content":{"parts":[{"text":"PulseDeck!"}]}}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":5,"totalTokenCount":25}}\n\n'));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const { server, baseUrl } = await startTestServer({}, fetchMock);
  try {
    const { data: auth } = await getSessionToken(baseUrl);
    const res = await fetch(`${baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.sessionToken}` },
      body: JSON.stringify({ message: 'Say hello' })
    });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type')?.includes('text/event-stream'));

    const text = await res.text();
    assert.ok(text.includes('event: chunk'));
    assert.ok(text.includes('"text":"Hello "'));
    assert.ok(text.includes('"text":"PulseDeck!"'));
    assert.ok(text.includes('event: done'));
    assert.ok(text.includes('"totalTokens":25'));
  } finally {
    server.close();
  }
});

test('deduplicates concurrent identical metadata classification requests', async () => {
  let upstreamCalls = 0;
  const fetchMock = async () => {
    upstreamCalls += 1;
    await new Promise(r => setTimeout(r, 30));
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ language: 'English', genre: 'Pop', moods: ['Happy'], primaryMood: 'Happy', confidence: 0.9, reason: 'Pop track.' }) }] } }]
    }), { status: 200 });
  };

  const { server, baseUrl } = await startTestServer({}, fetchMock);
  try {
    const { data: auth } = await getSessionToken(baseUrl);
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.sessionToken}` };
    const body = JSON.stringify({ title: 'Shape of You', artist: 'Ed Sheeran', duration: 233 });

    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/classify`, { method: 'POST', headers, body }).then(r => r.json()),
      fetch(`${baseUrl}/api/classify`, { method: 'POST', headers, body }).then(r => r.json())
    ]);

    assert.equal(upstreamCalls, 1);
    assert.equal(r1.language, 'English');
    assert.equal(r2.language, 'English');
    assert.equal(r1.metrics.deduped || r2.metrics.deduped, true);
  } finally {
    server.close();
  }
});

test('retries transient 503 with backoff, never retries 403 or 429', async () => {
  let calls = 0;
  let mode = 'transient';
  const fetchMock = async () => {
    calls += 1;
    if (mode === 'transient' && calls === 1) {
      return new Response(JSON.stringify({ error: { message: 'Temporary' } }), { status: 503 });
    }
    if (mode === 'transient') {
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ ok: true }) }] } }]
      }), { status: 200 });
    }
    if (mode === '403') return new Response('{}', { status: 403 });
    return new Response('{}', { status: 429 });
  };

  const { server, baseUrl } = await startTestServer({}, fetchMock);
  try {
    const { data: auth } = await getSessionToken(baseUrl);
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.sessionToken}` };

    const okRes = await fetch(`${baseUrl}/api/test`, { method: 'POST', headers, body: '{}' });
    assert.equal(okRes.status, 200);
    assert.equal(calls, 2);

    calls = 0;
    mode = '403';
    const r403 = await fetch(`${baseUrl}/api/test`, { method: 'POST', headers, body: '{}' });
    assert.equal(r403.status, 502);
    assert.equal(calls, 1);

    calls = 0;
    mode = '429';
    const r429 = await fetch(`${baseUrl}/api/test`, { method: 'POST', headers, body: '{}' });
    assert.equal(r429.status, 429);
    assert.equal(calls, 1);
  } finally {
    server.close();
  }
});

test('enforces daily quota per user across re-logins, CSRF for cookies, logout revocation, and HTTPS', async () => {
  const fetchMock = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'ok' }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
  }), { status: 200 });

  const { server, baseUrl } = await startTestServer({
    DAILY_QUOTA_PER_USER: '2',
    PULSEDECK_USERS: 'alice:alice-secret-passcode-1234',
    ENFORCE_HTTPS: 'true'
  }, fetchMock);
  try {
    // Plain HTTP rejected when ENFORCE_HTTPS=true on non-localhost host
    const httpRejectStatus = await new Promise((resolve, reject) => {
      const u = new URL(`${baseUrl}/api/chat`);
      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Host: 'pulsedeck.example.com', 'X-Forwarded-Proto': 'http' }
      }, r => resolve(r.statusCode));
      req.on('error', reject);
      req.end(JSON.stringify({ message: '1' }));
    });
    assert.equal(httpRejectStatus, 426);

    const login1 = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8080' },
      body: JSON.stringify({ username: 'alice', token: 'alice-secret-passcode-1234' })
    });
    assert.equal(login1.status, 200);
    const auth1 = await login1.json();
    const cookieHeader = `pulsedeck_session=${encodeURIComponent(auth1.sessionToken)}`;

    // Cookie-authenticated POST without X-CSRF-Token is blocked
    const noCsrf = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8080', Cookie: cookieHeader },
      body: JSON.stringify({ message: '1' })
    });
    assert.equal(noCsrf.status, 403);

    // Cookie-authenticated POST WITH matching X-CSRF-Token succeeds (1/2)
    const withCsrf = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8080', Cookie: cookieHeader, 'X-CSRF-Token': auth1.csrfToken },
      body: JSON.stringify({ message: '1' })
    });
    assert.equal(withCsrf.status, 200);

    // Re-logging in as alice does NOT reset her daily quota (2/2 succeeds, 3rd returns 429)
    const auth2 = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8080' },
      body: JSON.stringify({ username: 'alice', token: 'alice-secret-passcode-1234' })
    }).then(r => r.json());
    const h2 = { 'Content-Type': 'application/json', Authorization: `Bearer ${auth2.sessionToken}` };
    const r2 = await fetch(`${baseUrl}/api/chat`, { method: 'POST', headers: h2, body: JSON.stringify({ message: '2' }) });
    const r3 = await fetch(`${baseUrl}/api/chat`, { method: 'POST', headers: h2, body: JSON.stringify({ message: '3' }) });
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);

    // Logout revokes the session token immediately
    await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${auth2.sessionToken}` } });
    const afterLogout = await fetch(`${baseUrl}/api/metrics`, { headers: { Authorization: `Bearer ${auth2.sessionToken}` } });
    assert.equal(afterLogout.status, 401);
  } finally {
    server.close();
  }
});
