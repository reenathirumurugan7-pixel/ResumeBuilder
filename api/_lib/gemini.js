import { randomUUID } from 'node:crypto'

const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta/models'
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite'

const DEFAULT_TOTAL_TIMEOUT_MS = 36000
const DEFAULT_ATTEMPT_TIMEOUT_MS = 14000
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_RETRY_DELAY_MS = 350
const DEFAULT_MAX_RETRY_DELAY_MS = 2500
const MAX_RETRY_AFTER_MS = 10000

const RETRYABLE_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504])
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])
const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
])

const HTTP_ERRORS = {
  MISSING_API_KEY: {
    status: 500,
    code: 'ai_not_configured',
    message: 'AI is not configured on the server. Add GEMINI_API_KEY and redeploy.',
  },
  INVALID_REQUEST: {
    status: 500,
    code: 'ai_configuration_error',
    message: 'The AI request configuration is invalid. Check the configured Gemini model and try again.',
  },
  AUTH: {
    status: 500,
    code: 'ai_configuration_error',
    message: 'The AI service credentials are invalid. Check the server configuration.',
  },
  MODEL_NOT_FOUND: {
    status: 500,
    code: 'ai_model_unavailable',
    message: 'The configured AI model is not available. Update GEMINI_MODEL and redeploy.',
  },
  RATE_LIMITED: {
    status: 429,
    code: 'ai_rate_limited',
    message: 'AI is handling too many requests. Please wait a moment and try again.',
  },
  UNAVAILABLE: {
    status: 503,
    code: 'ai_busy',
    message: 'The AI service is busy right now. Please try again in a minute.',
  },
  TIMEOUT: {
    status: 504,
    code: 'ai_timeout',
    message: 'The AI request timed out. Please try again.',
  },
  EMPTY_RESPONSE: {
    status: 502,
    code: 'ai_empty_response',
    message: 'AI returned an empty response. Please try again.',
  },
  MAX_TOKENS: {
    status: 502,
    code: 'ai_truncated_response',
    message: 'The AI response was cut off before it finished. Please try again.',
  },
  INVALID_JSON: {
    status: 502,
    code: 'ai_invalid_json',
    message: 'AI returned an unreadable response. Please try again.',
  },
  INVALID_RESPONSE: {
    status: 502,
    code: 'ai_invalid_response',
    message: 'The AI service returned an unexpected response. Please try again.',
  },
  BLOCKED: {
    status: 502,
    code: 'ai_content_blocked',
    message: 'AI could not complete this request because the content was blocked.',
  },
  NETWORK: {
    status: 502,
    code: 'ai_network_error',
    message: 'Could not reach the AI service. Please try again.',
  },
  INTERNAL: {
    status: 500,
    code: 'ai_internal_error',
    message: 'The AI service could not complete this request. Please try again.',
  },
}

export class GeminiError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined)
    this.name = 'GeminiError'
    this.code = options.code || 'INTERNAL'
    this.status = options.status || 500
    this.upstreamStatus = Number.isFinite(options.upstreamStatus) ? options.upstreamStatus : null
    this.retryable = options.retryable === true
    this.retryAfterMs = Number.isFinite(options.retryAfterMs) ? options.retryAfterMs : 0
    this.finishReason = options.finishReason || null
    this.attempts = Number.isFinite(options.attempts) ? options.attempts : 1
    this.model = options.model || null
  }
}

export function getGeminiConfig() {
  const apiKey = typeof process.env.GEMINI_API_KEY === 'string'
    ? process.env.GEMINI_API_KEY.trim()
    : ''
  const model = (process.env.GEMINI_MODEL || '').trim() || DEFAULT_GEMINI_MODEL
  return {
    apiKey,
    model,
    url: `${GEMINI_API_URL}/${encodeURIComponent(model)}:generateContent`,
  }
}

// Gemini 3.6+, Gemini 4 and 3.5 Flash-Lite ignore custom sampling values and
// Google has said supplying them will be a hard 400 in later generations, so
// they are dropped for those models instead of being sent and silently ignored.
// thinkingConfig/thinkingBudget is always dropped: flash-lite rejects the numeric
// budget outright, and the default thinking level is the right one for these
// short extraction/rewrite prompts.
const SAMPLING_IGNORED_MODEL = /^gemini-(?:3\.(?:[6-9])|4)(?:-|$)/i
const FLASH_LITE_MODEL = /^gemini-3\.5-flash-lite(?:-|$)/i

export function sanitizeGenerationConfig(model, generationConfig = {}) {
  const config = { ...generationConfig }
  delete config.thinkingConfig
  const name = String(model || '').trim()
  if (SAMPLING_IGNORED_MODEL.test(name) || FLASH_LITE_MODEL.test(name)) {
    delete config.temperature
    delete config.topP
    delete config.topK
  }
  return config
}

export function createRequestId() {
  return randomUUID()
}

export function parseModelJson(raw) {
  const trimmed = String(raw || '').trim()
  const withoutFence = trimmed.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const start = withoutFence.indexOf('{')
  const end = withoutFence.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  try {
    return JSON.parse(withoutFence.slice(start, end + 1))
  } catch {
    return null
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function logEvent(event) {
  const line = `[ai] ${JSON.stringify(event)}`
  if (event.level === 'error') {
    console.warn(line)
  } else {
    console.info(line)
  }
}

function readRetryAfterMs(headerValue) {
  if (!headerValue) return 0
  const seconds = Number(headerValue)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
  const date = Date.parse(headerValue)
  if (Number.isNaN(date)) return 0
  return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_AFTER_MS)
}

// Reads Gemini's error envelope without ever trusting or forwarding it. The
// `error.status` string distinguishes an invalid key (INVALID_ARGUMENT /
// PERMISSION_DENIED) from a genuine server fault at the same HTTP status, which
// is what lets the client return an actionable code instead of a generic 502.
async function readUpstreamErrorDetails(response) {
  try {
    if (!response || typeof response.json !== 'function') return null
    const body = await response.json()
    const apiError = body && typeof body === 'object' ? body.error : null
    if (!apiError || typeof apiError !== 'object') return null
    return {
      status: typeof apiError.status === 'string' ? apiError.status : '',
      message: typeof apiError.message === 'string' ? apiError.message : '',
    }
  } catch {
    return null
  }
}

function upstreamError(status, model, retryAfterMs = 0, details = null) {
  const upstreamStatus = (details && details.status) || ''
  const upstreamMessage = (details && details.message) || ''

  // A rejected key is a configuration problem, not a client error, and must never
  // be reported as a transient 502. Gemini signals this either as 403
  // PERMISSION_DENIED or as 400 INVALID_ARGUMENT with "API key not valid".
  if (
    status === 401 ||
    status === 403 ||
    upstreamStatus === 'PERMISSION_DENIED' ||
    upstreamStatus === 'UNAUTHENTICATED' ||
    (status === 400 && /api key|api_key|credential/i.test(upstreamMessage))
  ) {
    return new GeminiError('AI credentials were rejected', {
      code: 'AUTH',
      status: 500,
      upstreamStatus: status,
      model,
    })
  }

  // The error envelope is more precise than the HTTP status (quota errors can be
  // reported as 400 rather than 429), so its status string takes precedence.
  if (upstreamStatus === 'RESOURCE_EXHAUSTED') {
    return new GeminiError('The AI service rate limited the request', {
      code: 'RATE_LIMITED',
      status: 429,
      upstreamStatus: status,
      retryable: true,
      retryAfterMs,
      model,
    })
  }
  if (upstreamStatus === 'UNAVAILABLE') {
    return new GeminiError('The AI service is unavailable', {
      code: 'UNAVAILABLE',
      status: 503,
      upstreamStatus: status,
      retryable: true,
      retryAfterMs,
      model,
    })
  }
  if (status === 404 || upstreamStatus === 'NOT_FOUND') {
    return new GeminiError('The configured AI model was not found', {
      code: 'MODEL_NOT_FOUND',
      status: 500,
      upstreamStatus: status,
      model,
    })
  }
  if (status === 400) {
    return new GeminiError('AI rejected the request configuration', {
      code: 'INVALID_REQUEST',
      status: 500,
      upstreamStatus: status,
      model,
    })
  }
  if (status === 408 || status === 504) {
    return new GeminiError('The AI service timed out', {
      code: 'TIMEOUT',
      status: 504,
      upstreamStatus: status,
      retryable: true,
      model,
    })
  }
  if (status === 429) {
    return new GeminiError('The AI service rate limited the request', {
      code: 'RATE_LIMITED',
      status: 429,
      upstreamStatus: status,
      retryable: true,
      retryAfterMs,
      model,
    })
  }
  if (status === 503) {
    return new GeminiError('The AI service is unavailable', {
      code: 'UNAVAILABLE',
      status: 503,
      upstreamStatus: status,
      retryable: true,
      retryAfterMs,
      model,
    })
  }
  if (RETRYABLE_STATUSES.has(status)) {
    return new GeminiError('The AI service returned a temporary error', {
      code: 'INVALID_RESPONSE',
      status: 502,
      upstreamStatus: status,
      retryable: true,
      retryAfterMs,
      model,
    })
  }
  return new GeminiError('The AI service returned an error', {
    code: 'INVALID_RESPONSE',
    status: 502,
    upstreamStatus: status,
    model,
  })
}

function normalizeFetchError(err, model) {
  if (err instanceof GeminiError) return err
  const name = err && err.name
  const code = err && (err.cause?.code || err.code)
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return new GeminiError('The AI request timed out', {
      code: 'TIMEOUT',
      status: 504,
      retryable: true,
      model,
      cause: err,
    })
  }
  if (RETRYABLE_NETWORK_CODES.has(code)) {
    return new GeminiError('Could not reach the AI service', {
      code: 'NETWORK',
      status: 502,
      retryable: true,
      model,
      cause: err,
    })
  }
  return new GeminiError('The AI request failed unexpectedly', {
    code: 'INTERNAL',
    status: 500,
    model,
    cause: err,
  })
}

function extractCandidateText(candidate) {
  const parts = candidate && candidate.content && candidate.content.parts
  if (!Array.isArray(parts)) return ''
  return parts
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim()
}

function computeRetryDelay(attempt, retryAfterMs, baseDelayMs, maxDelayMs, random) {
  const exponential = baseDelayMs * (2 ** (attempt - 1))
  const jitter = Math.floor(exponential * 0.25 * random())
  return Math.min(Math.max(exponential + jitter, retryAfterMs || 0), maxDelayMs)
}

export async function generateGeminiContent({
  config = getGeminiConfig(),
  prompt,
  generationConfig = {},
  responseType = 'text',
  operation = 'ai',
  requestId = createRequestId(),
  timeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
  attemptTimeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  maxRetryDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
  maxOutputTokensLimit = null,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  random = Math.random,
  logger = logEvent,
} = {}) {
  if (!config || !config.apiKey) {
    throw new GeminiError('AI is not configured', {
      code: 'MISSING_API_KEY',
      status: 500,
      model: config?.model || null,
    })
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new GeminiError('The AI prompt is empty', {
      code: 'INVALID_REQUEST',
      status: 500,
      model: config.model,
    })
  }
  if (typeof fetchImpl !== 'function') {
    throw new GeminiError('No fetch implementation is available', {
      code: 'INTERNAL',
      status: 500,
      model: config.model,
    })
  }

  const attempts = Math.max(1, Math.floor(maxAttempts))
  const deadline = Date.now() + Math.max(1, timeoutMs)
  let currentGenerationConfig = sanitizeGenerationConfig(config.model, generationConfig)
  let lastError = null

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      lastError = new GeminiError('The AI request timed out', {
        code: 'TIMEOUT',
        status: 504,
        attempts: attempt - 1,
        model: config.model,
      })
      break
    }

    const attemptStartedAt = Date.now()
    let error

    try {
      const response = await fetchImpl(config.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // The key MUST travel with every call. It is sent as a header rather
          // than a query parameter so it never lands in access logs or traces.
          'x-goog-api-key': config.apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: currentGenerationConfig,
        }),
        signal: AbortSignal.timeout(Math.min(attemptTimeoutMs, remaining)),
      })

      if (!response.ok) {
        const retryAfterMs = response.headers && typeof response.headers.get === 'function'
          ? readRetryAfterMs(response.headers.get('retry-after'))
          : 0
        const details = await readUpstreamErrorDetails(response)
        error = upstreamError(response.status, config.model, retryAfterMs, details)
      } else {
        let data = null
        try {
          data = await response.json()
        } catch {
          data = null
        }

        if (!data || typeof data !== 'object') {
          error = new GeminiError('The AI service returned an unreadable response', {
            code: 'INVALID_RESPONSE',
            status: 502,
            retryable: true,
            model: config.model,
          })
        } else {
          const candidate = Array.isArray(data.candidates) ? data.candidates[0] : null
          const finishReason = (candidate && candidate.finishReason) || null

          if (finishReason === 'MAX_TOKENS') {
            const currentMax = Number(currentGenerationConfig.maxOutputTokens)
            const limit = Number.isFinite(maxOutputTokensLimit) ? maxOutputTokensLimit : null
            const canGrow = Number.isFinite(currentMax) && currentMax > 0 && (limit === null || currentMax < limit)
            if (canGrow) {
              currentGenerationConfig = {
                ...currentGenerationConfig,
                maxOutputTokens: limit === null ? currentMax * 2 : Math.min(currentMax * 2, limit),
              }
            }
            error = new GeminiError('The AI response was cut off', {
              code: 'MAX_TOKENS',
              status: 502,
              retryable: canGrow,
              finishReason,
              model: config.model,
            })
          } else if (BLOCKED_FINISH_REASONS.has(finishReason)) {
            error = new GeminiError('The AI response was blocked', {
              code: 'BLOCKED',
              status: 502,
              finishReason,
              model: config.model,
            })
          } else {
            const text = extractCandidateText(candidate)
            if (!text) {
              error = new GeminiError('The AI returned an empty response', {
                code: 'EMPTY_RESPONSE',
                status: 502,
                retryable: true,
                finishReason,
                model: config.model,
              })
            } else if (responseType === 'json') {
              const parsed = parseModelJson(text)
              if (!parsed) {
                error = new GeminiError('The AI returned unusable JSON', {
                  code: 'INVALID_JSON',
                  status: 502,
                  finishReason,
                  model: config.model,
                })
              } else {
                const durationMs = Date.now() - attemptStartedAt
                logger({
                  event: 'gemini_success',
                  level: 'info',
                  requestId,
                  operation,
                  model: config.model,
                  attempt,
                  status: 200,
                  finishReason,
                  durationMs,
                })
                return {
                  data: parsed,
                  text,
                  finishReason,
                  attempts: attempt,
                  model: config.model,
                  usage: data.usageMetadata || null,
                  requestId,
                }
              }
            } else {
              const durationMs = Date.now() - attemptStartedAt
              logger({
                event: 'gemini_success',
                level: 'info',
                requestId,
                operation,
                model: config.model,
                attempt,
                status: 200,
                finishReason,
                durationMs,
              })
              return {
                text,
                finishReason,
                attempts: attempt,
                model: config.model,
                usage: data.usageMetadata || null,
                requestId,
              }
            }
          }
        }
      }
    } catch (err) {
      error = normalizeFetchError(err, config.model)
    }

    lastError = error
    lastError.attempts = attempt

    const canRetry = lastError.retryable && attempt < attempts
    const delayMs = canRetry
      ? computeRetryDelay(attempt, lastError.retryAfterMs, retryDelayMs, maxRetryDelayMs, random)
      : 0
    const hasTimeToRetry = canRetry && Date.now() + delayMs < deadline

    logger({
      event: hasTimeToRetry ? 'gemini_retry' : 'gemini_failure',
      level: hasTimeToRetry ? 'warn' : 'error',
      requestId,
      operation,
      model: config.model,
      attempt,
      status: lastError.status,
      upstreamStatus: lastError.upstreamStatus,
      code: lastError.code,
      finishReason: lastError.finishReason,
      durationMs: Date.now() - attemptStartedAt,
      retryDelayMs: hasTimeToRetry ? delayMs : undefined,
    })

    if (!hasTimeToRetry) break
    await sleep(delayMs)
  }

  throw lastError || new GeminiError('The AI request failed', {
    code: 'INTERNAL',
    status: 500,
    model: config.model,
  })
}

export function sendGeminiError(res, err, { requestId } = {}) {
  const error = err instanceof GeminiError
    ? err
    : new GeminiError('The AI request failed unexpectedly', {
      code: 'INTERNAL',
      status: 500,
      cause: err,
    })
  const mapping = HTTP_ERRORS[error.code] || HTTP_ERRORS.INTERNAL
  let message = mapping.message

  if (error.code === 'MODEL_NOT_FOUND' && error.model) {
    message = `The configured AI model "${error.model}" is not available. Update GEMINI_MODEL and redeploy.`
  }

  if (mapping.status === 429) {
    const retryAfterSeconds = error.retryAfterMs > 0
      ? Math.max(1, Math.ceil(error.retryAfterMs / 1000))
      : 60
    res.setHeader('Retry-After', String(retryAfterSeconds))
  }

  return res.status(mapping.status).json({
    success: false,
    error: message,
    code: mapping.code,
    requestId: requestId || undefined,
  })
}
