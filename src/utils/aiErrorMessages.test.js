import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultHttpErrorMessage, describeAiError } from './aiErrorMessages.js'

test('maps sign-in failures to the sign-in action', () => {
  const result = describeAiError({ code: 'auth-required', message: 'Sign in again.' })
  assert.equal(result.title, 'Sign-in required')
  assert.equal(result.action, 'sign-in')
  assert.equal(result.mode, 'info')
})

test('maps rate limiting by HTTP status', () => {
  const result = describeAiError({ status: 429, message: 'Wait a moment.' })
  assert.equal(result.title, 'Rate limit reached')
  assert.equal(result.action, 'retry')
})

test('maps busy and timeout failures by HTTP status', () => {
  assert.equal(describeAiError({ status: 503, message: 'Busy.' }).title, 'AI is busy')
  assert.equal(describeAiError({ status: 504, message: 'Timed out.' }).title, 'AI request timed out')
})

test('maps unusable and blocked responses', () => {
  assert.equal(
    describeAiError({ status: 502, message: 'Empty.' }).title,
    'Unusable AI response',
  )
  assert.equal(
    describeAiError({ code: 'ai_content_blocked', message: 'Blocked.' }).title,
    'AI response blocked',
  )
})

test('maps configuration failures without exposing a generic outage message', () => {
  assert.equal(
    describeAiError({ code: 'ai_not_configured', status: 500, message: 'Missing key.' }).title,
    'AI not configured',
  )
  assert.equal(
    describeAiError({ code: 'ai_model_unavailable', status: 500, message: 'Missing model.' }).title,
    'AI model unavailable',
  )
})

test('keeps a caller-specific fallback title', () => {
  const result = describeAiError({}, 'AI analysis is temporarily unavailable')
  assert.equal(result.title, 'AI analysis is temporarily unavailable')
  assert.equal(result.action, 'retry')
})

test('supplies an actionable message for a bodyless platform 502', () => {
  const message = defaultHttpErrorMessage(502)
  assert.match(message, /incomplete response/i)
  assert.equal(message.includes('AI request failed (502)'), false)

  const described = describeAiError({ status: 502, message })
  assert.equal(described.title, 'Unusable AI response')
  assert.equal(described.action, 'retry')
})

test('supplies status-specific messages for rate limits, outages and timeouts', () => {
  assert.match(defaultHttpErrorMessage(429), /too many/i)
  assert.match(defaultHttpErrorMessage(503), /busy/i)
  assert.match(defaultHttpErrorMessage(504), /timed out/i)
  assert.match(defaultHttpErrorMessage(500), /failed \(500\)/i)
})
