import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_GEMINI_MODEL,
  GeminiError,
  generateGeminiContent,
  parseModelJson,
  sanitizeGenerationConfig,
  sendGeminiError,
} from './gemini.js'

const CONFIG = {
  apiKey: 'test-key',
  model: DEFAULT_GEMINI_MODEL,
  url: `https://example.test/${DEFAULT_GEMINI_MODEL}:generateContent`,
}

function candidate(text, finishReason = 'STOP') {
  return {
    candidates: [
      {
        content: { parts: text === null ? [] : [{ text }] },
        finishReason,
      },
    ],
  }
}

function response(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headers[String(name).toLowerCase()] || null
      },
    },
    async json() {
      return body
    },
  }
}

function baseOptions(overrides = {}) {
  return {
    config: CONFIG,
    prompt: 'test prompt',
    retryDelayMs: 0,
    maxRetryDelayMs: 0,
    sleep: async () => {},
    random: () => 0,
    logger: () => {},
    ...overrides,
  }
}

function mockRes() {
  const headers = {}
  return {
    statusCode: null,
    body: null,
    headers,
    setHeader(name, value) {
      headers[name] = value
    },
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    },
  }
}

test('default model is the verified flash-lite model', () => {
  assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite')
})

test('retries a temporary 503 and returns the eventual success', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return calls === 1 ? response({}, 503) : response(candidate('Enhanced text'))
  }

  const result = await generateGeminiContent(baseOptions({ fetchImpl, maxAttempts: 3 }))

  assert.equal(result.text, 'Enhanced text')
  assert.equal(result.attempts, 2)
  assert.equal(calls, 2)
})

test('does not retry a missing model', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return response({}, 404)
  }

  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl, maxAttempts: 3 })),
    (err) => {
      assert.ok(err instanceof GeminiError)
      assert.equal(err.code, 'MODEL_NOT_FOUND')
      assert.equal(err.status, 500)
      assert.equal(err.attempts, 1)
      return true
    },
  )
  assert.equal(calls, 1)
})

test('returns 429 and Retry-After after rate-limit retries are exhausted', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return response({}, 429, { 'retry-after': '2' })
  }

  let error
  try {
    await generateGeminiContent(baseOptions({ fetchImpl, maxAttempts: 2 }))
  } catch (err) {
    error = err
  }

  assert.ok(error instanceof GeminiError)
  assert.equal(error.code, 'RATE_LIMITED')
  assert.equal(error.status, 429)
  assert.equal(error.retryAfterMs, 2000)
  assert.equal(calls, 2)

  const res = mockRes()
  sendGeminiError(res, error, { requestId: 'req-1' })
  assert.equal(res.statusCode, 429)
  assert.equal(res.headers['Retry-After'], '2')
  assert.equal(res.body.code, 'ai_rate_limited')
  assert.equal(res.body.requestId, 'req-1')
})

test('returns 504 after repeated timeouts', async () => {
  const timeout = new DOMException('timed out', 'TimeoutError')
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    throw timeout
  }

  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl, maxAttempts: 2 })),
    (err) => {
      assert.equal(err.code, 'TIMEOUT')
      assert.equal(err.status, 504)
      assert.equal(err.attempts, 2)
      return true
    },
  )
  assert.equal(calls, 2)
})

test('retries an empty 200 response and reports a specific error', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return response(candidate(null))
  }

  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl, maxAttempts: 2 })),
    (err) => {
      assert.equal(err.code, 'EMPTY_RESPONSE')
      assert.equal(err.status, 502)
      assert.equal(err.attempts, 2)
      return true
    },
  )
  assert.equal(calls, 2)
})

test('retries MAX_TOKENS with a larger output budget', async () => {
  const bodies = []
  let calls = 0
  const fetchImpl = async (_url, init) => {
    calls += 1
    bodies.push(JSON.parse(init.body))
    return calls === 1
      ? response(candidate('partial', 'MAX_TOKENS'))
      : response(candidate('complete', 'STOP'))
  }

  const result = await generateGeminiContent(baseOptions({
    fetchImpl,
    generationConfig: { maxOutputTokens: 2048 },
    maxOutputTokensLimit: 4096,
    maxAttempts: 2,
  }))

  assert.equal(result.text, 'complete')
  assert.equal(result.attempts, 2)
  assert.equal(bodies[0].generationConfig.maxOutputTokens, 2048)
  assert.equal(bodies[1].generationConfig.maxOutputTokens, 4096)
})

test('reports MAX_TOKENS when the output budget cannot grow', async () => {
  const fetchImpl = async () => response(candidate('partial', 'MAX_TOKENS'))

  await assert.rejects(
    () => generateGeminiContent(baseOptions({
      fetchImpl,
      generationConfig: { maxOutputTokens: 4096 },
      maxOutputTokensLimit: 4096,
    })),
    (err) => {
      assert.equal(err.code, 'MAX_TOKENS')
      assert.equal(err.finishReason, 'MAX_TOKENS')
      assert.equal(err.retryable, false)
      return true
    },
  )
})

test('rejects malformed JSON from an otherwise successful response', async () => {
  const fetchImpl = async () => response(candidate('{"personalInfo": {"name":'))

  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl, responseType: 'json' })),
    (err) => {
      assert.equal(err.code, 'INVALID_JSON')
      assert.equal(err.status, 502)
      return true
    },
  )
})

test('rejects blocked completions with a specific error', async () => {
  const fetchImpl = async () => response(candidate(null, 'SAFETY'))

  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl })),
    (err) => {
      assert.equal(err.code, 'BLOCKED')
      assert.equal(err.status, 502)
      return true
    },
  )
})

test('never sends thinkingConfig to Gemini', async () => {
  let requestBody = null
  const fetchImpl = async (_url, init) => {
    requestBody = JSON.parse(init.body)
    return response(candidate('ok'))
  }

  await generateGeminiContent(baseOptions({ fetchImpl }))

  assert.equal(Object.hasOwn(requestBody.generationConfig, 'thinkingConfig'), false)
})

test('parses fenced JSON safely', () => {
  assert.deepEqual(parseModelJson('```json\n{"ok":true}\n```'), { ok: true })
  assert.equal(parseModelJson('not json'), null)
  assert.equal(parseModelJson('{"broken":'), null)
})

test('REGRESSION: sends the configured API key on every Gemini request', async () => {
  // This is the exact failure that produced the production 502s: the shared
  // client built a key-less URL and never attached a credential, so every call
  // was rejected upstream. Assert both the header and the absence of a key in
  // the URL (the key must never leak into logs).
  let capturedUrl = null
  let capturedInit = null
  const fetchImpl = async (url, init) => {
    capturedUrl = url
    capturedInit = init
    return response(candidate('ok'))
  }

  await generateGeminiContent(baseOptions({
    config: { ...CONFIG, apiKey: 'secret-test-key' },
    fetchImpl,
  }))

  assert.equal(capturedInit.headers['x-goog-api-key'], 'secret-test-key')
  assert.equal(capturedUrl.includes('key='), false)
  assert.equal(capturedUrl.includes('secret-test-key'), false)
})

test('maps an invalid API key (400 API key not valid) to an auth configuration error without retrying', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return response(
      { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } },
      400,
    )
  }

  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl, maxAttempts: 3 })),
    (err) => {
      assert.equal(err.code, 'AUTH')
      assert.equal(err.status, 500)
      assert.equal(err.retryable, false)
      assert.equal(err.attempts, 1)
      return true
    },
  )
  assert.equal(calls, 1)
})

test('maps a 403 PERMISSION_DENIED to auth instead of a generic 502', async () => {
  const fetchImpl = async () => response(
    { error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission.' } },
    403,
  )

  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl })),
    (err) => {
      assert.equal(err.code, 'AUTH')
      assert.equal(err.status, 500)
      return true
    },
  )
})

test('treats upstream RESOURCE_EXHAUSTED as a rate limit even when reported as HTTP 400', async () => {
  const fetchImpl = async () => response(
    { error: { code: 400, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded.' } },
    400,
  )

  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl, maxAttempts: 1 })),
    (err) => {
      assert.equal(err.code, 'RATE_LIMITED')
      assert.equal(err.status, 429)
      return true
    },
  )
})

test('reports UNAVAILABLE after 503 retries are exhausted', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return response({ error: { code: 503, status: 'UNAVAILABLE' } }, 503)
  }

  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl, maxAttempts: 3 })),
    (err) => {
      assert.equal(err.code, 'UNAVAILABLE')
      assert.equal(err.status, 503)
      assert.equal(err.attempts, 3)
      return true
    },
  )
  assert.equal(calls, 3)
})

test('rejects an empty prompt as an invalid request', async () => {
  const fetchImpl = async () => response(candidate('never'))
  await assert.rejects(
    () => generateGeminiContent(baseOptions({ fetchImpl, prompt: '   ' })),
    (err) => {
      assert.equal(err.code, 'INVALID_REQUEST')
      assert.equal(err.status, 500)
      return true
    },
  )
})

test('refuses to call Gemini when no API key is configured', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return response(candidate('never'))
  }
  await assert.rejects(
    () => generateGeminiContent(baseOptions({ config: { ...CONFIG, apiKey: '' }, fetchImpl })),
    (err) => {
      assert.equal(err.code, 'MISSING_API_KEY')
      assert.equal(err.status, 500)
      return true
    },
  )
  assert.equal(calls, 0)
})

test('strips deprecated sampling params for flash-lite and Gemini 3.6+/4 models', () => {
  const base = {
    temperature: 0.3,
    topP: 0.8,
    topK: 40,
    maxOutputTokens: 1024,
    responseMimeType: 'application/json',
    thinkingConfig: { thinkingBudget: 0 },
  }

  for (const model of ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-argon']) {
    const out = sanitizeGenerationConfig(model, base)
    assert.equal(Object.hasOwn(out, 'temperature'), false, model)
    assert.equal(Object.hasOwn(out, 'topP'), false, model)
    assert.equal(Object.hasOwn(out, 'topK'), false, model)
    assert.equal(Object.hasOwn(out, 'thinkingConfig'), false, model)
    assert.equal(out.maxOutputTokens, 1024, model)
    assert.equal(out.responseMimeType, 'application/json', model)
  }

  const legacy = sanitizeGenerationConfig('gemini-3.5-flash', base)
  assert.equal(legacy.temperature, 0.3)
  assert.equal(legacy.topP, 0.8)
  assert.equal(legacy.topK, 40)
  assert.equal(Object.hasOwn(legacy, 'thinkingConfig'), false)
})

test('maps empty and malformed responses to user-safe HTTP errors', () => {
  const empty = mockRes()
  sendGeminiError(empty, new GeminiError('empty', { code: 'EMPTY_RESPONSE', status: 502 }))
  assert.equal(empty.statusCode, 502)
  assert.equal(empty.body.code, 'ai_empty_response')

  const model = mockRes()
  sendGeminiError(model, new GeminiError('missing', {
    code: 'MODEL_NOT_FOUND',
    status: 500,
    model: 'gemini-retired',
  }))
  assert.equal(model.statusCode, 500)
  assert.equal(model.body.code, 'ai_model_unavailable')
  assert.match(model.body.error, /gemini-retired/)
})
