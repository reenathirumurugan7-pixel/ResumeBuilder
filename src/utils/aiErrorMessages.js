// Used when an endpoint returns a failing status without a usable JSON body -
// for example a platform-level 502/504 from the host rather than one of our own
// error envelopes. These strings are the only safe content in that case: the
// raw platform page is never shown to the user.
export function defaultHttpErrorMessage(status) {
  switch (status) {
    case 429:
      return 'AI is handling too many requests. Please wait a moment and try again.'
    case 503:
      return 'The AI service is busy right now. Please try again in a minute.'
    case 504:
      return 'The AI request timed out. Please try again.'
    case 502:
      return 'The AI service returned an incomplete response. Please try again.'
    case 401:
      return 'Your session expired. Please sign in again.'
    default:
      return `The AI request failed (${status}). Please try again.`
  }
}

export function describeAiError(err, fallbackTitle = 'AI unavailable') {
  const code = (err && err.code) || ''
  const status = err && err.status
  const message = (err && err.message) || 'Please try again.'

  if (code === 'auth-required' || status === 401) {
    return { title: 'Sign-in required', message, mode: 'info', action: 'sign-in' }
  }
  if (code === 'timeout' || code === 'ai_timeout' || status === 504) {
    return { title: 'AI request timed out', message, mode: 'error', action: 'retry' }
  }
  if (code === 'network' || code === 'ai_network_error') {
    return { title: 'Connection problem', message, mode: 'error', action: 'retry' }
  }
  if (code === 'rate-limited' || code === 'ai_rate_limited' || status === 429) {
    return { title: 'Rate limit reached', message, mode: 'error', action: 'retry' }
  }
  if (code === 'ai-busy' || code === 'ai_busy' || status === 503) {
    return { title: 'AI is busy', message, mode: 'error', action: 'retry' }
  }
  if (code === 'ai_content_blocked') {
    return { title: 'AI response blocked', message, mode: 'error', action: 'retry' }
  }
  if (code === 'ai_invalid_json' || code === 'ai_invalid_response') {
    return { title: 'Unusable AI response', message, mode: 'error', action: 'retry' }
  }
  if (code === 'bad-response' || code === 'ai_empty_response' || code === 'ai_truncated_response' || status === 502) {
    return { title: 'Unusable AI response', message, mode: 'error', action: 'retry' }
  }
  if (code === 'ai_model_unavailable') {
    return { title: 'AI model unavailable', message, mode: 'error', action: 'support' }
  }
  if (code === 'ai_not_configured' || code === 'not-configured' || status === 500) {
    return { title: 'AI not configured', message, mode: 'error', action: 'support' }
  }
  return { title: fallbackTitle, message, mode: 'error', action: 'retry' }
}
