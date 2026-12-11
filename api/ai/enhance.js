import { extractBearerToken, verifyFirebaseIdToken } from '../_lib/firebaseToken.js'
import { applyCors } from '../_lib/cors.js'
import { consumeRateLimit } from '../_lib/rateLimit.js'
import { readJsonBody } from '../_lib/body.js'
import {
  createRequestId,
  generateGeminiContent,
  getGeminiConfig,
  sendGeminiError,
} from '../_lib/gemini.js'

const MAX_TEXT_LENGTH = 5000
const REQUEST_TIMEOUT_MS = 24000
const ATTEMPT_TIMEOUT_MS = 9000
const MAX_OUTPUT_TOKENS = 2048
const MAX_OUTPUT_TOKENS_LIMIT = 4096
const RATE_LIMIT = 20
const RATE_WINDOW_MS = 60 * 1000

const SYSTEM_PROMPTS = {
  objective:
    'You are a professional resume writer. Enhance the following career objective or professional summary for a resume. Make it concise, impactful, professional, and tailored for ATS systems. Do not use first-person pronouns. Return ONLY the enhanced text, nothing else.',
  skills:
    'You are a professional resume writer. Improve the following skills list for a resume. Format as a clean comma-separated list, remove duplicates, and suggest better phrasing. Return ONLY the improved skills list.',
  projects:
    'You are a professional resume writer. Enhance the following project description for a resume. Use strong action verbs, quantifiable results where possible, and keep it concise. Do not use first-person pronouns. Return ONLY the enhanced project description.',
  experience:
    'You are a professional resume writer. Enhance the following work experience or internship description for a resume. Use strong action verbs, quantify achievements, remove passive voice. Do not use first-person pronouns. Return ONLY the enhanced description.',
};

const TYPE_LABELS = {
  objective: 'career objective or professional summary',
  skills: 'skills list',
  projects: 'project description',
  experience: 'experience description',
};

export default async function handler(req, res) {
  applyCors(req, res);
  const requestId = createRequestId();
  res.setHeader('X-Request-Id', requestId);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  // -------------------------------------------------------------------------
  // Authentication. The endpoint spends the owner's Gemini budget, so an
  // anonymous caller is rejected before any key is read or any quota is spent.
  // The Gemini key itself never leaves this file.
  // -------------------------------------------------------------------------
  const token = extractBearerToken(req);
  let identity;
  try {
    identity = await verifyFirebaseIdToken(token);
  } catch (err) {
    const unauthenticated = !token || /Missing ID token|Malformed ID token/.test(err.message || '');
    return res.status(401).json({
      success: false,
      error: unauthenticated
        ? 'You must be signed in to use AI enhancements.'
        : 'Your session expired. Please sign in again to use AI enhancements.',
    });
  }

  // consumeRateLimit reports { allowed, remaining, retryAfterSeconds }. Reading a
  // non-existent `limit` field left it undefined, so `!limit` was always true and
  // every authenticated request was rejected with 429 before Gemini was called.
  const { allowed, retryAfterSeconds } = consumeRateLimit(`ai:${identity.uid}`, {
    limit: RATE_LIMIT,
    windowMs: RATE_WINDOW_MS,
  });
  if (!allowed) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return res.status(429).json({
      success: false,
      error: 'Too many AI requests. Please wait a moment and try again.',
    });
  }

  const config = getGeminiConfig();

  if (!config.apiKey) {
    return res.status(500).json({
      success: false,
      error: 'AI service is not configured. GEMINI_API_KEY is missing.',
      code: 'ai_not_configured',
      requestId,
    });
  }

  // Read after authentication and the rate limiter, so an anonymous or abusive
  // caller never reaches the parser, and a malformed body is a 400 rather than
  // the 500 Vercel's body parser would otherwise raise here.
  const parsedBody = readJsonBody(req);
  if (!parsedBody.ok) {
    return res.status(400).json({ success: false, error: parsedBody.error });
  }

  const { text, type = 'objective' } = parsedBody.body;

  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({
      success: false,
      error: 'Missing or empty "text" field.',
    });
  }

  if (text.length > MAX_TEXT_LENGTH) {
    return res.status(400).json({
      success: false,
      error: `Text is too long. Please keep it under ${MAX_TEXT_LENGTH} characters.`,
    });
  }

  const systemPrompt = SYSTEM_PROMPTS[type] || SYSTEM_PROMPTS.objective;
  const typeLabel = TYPE_LABELS[type] || 'text';

  const prompt = `${systemPrompt}\n\nOriginal ${typeLabel}:\n${text.trim()}\n\nEnhanced ${typeLabel}:`;

  try {
    const { text: result } = await generateGeminiContent({
      config,
      prompt,
      operation: 'enhance',
      requestId,
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        topP: 0.8,
        topK: 40,
      },
      timeoutMs: REQUEST_TIMEOUT_MS,
      attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
      maxAttempts: 3,
      maxOutputTokensLimit: MAX_OUTPUT_TOKENS_LIMIT,
    });

    return res.status(200).json({ success: true, result, requestId });
  } catch (err) {
    return sendGeminiError(res, err, { requestId });
  }
}
