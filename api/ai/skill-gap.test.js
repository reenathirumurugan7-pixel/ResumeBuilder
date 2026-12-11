import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeAnalysis } from './skill-gap.js'

const ALLOWED_SKILLS = ['Docker', 'Kubernetes']
const ALLOWED_KEYWORDS = ['CI/CD']

test('keeps model output that matches the deterministic gaps', () => {
  const result = sanitizeAnalysis(
    {
      summary: 'Good backend fit.',
      prioritySkills: ['Docker', 'Kubernetes'],
      missingKeywords: ['CI/CD'],
      experienceGaps: ['No production on-call evidence.'],
      suggestions: ['Add a Docker section.'],
    },
    ALLOWED_SKILLS,
    ALLOWED_KEYWORDS,
  )

  assert.deepEqual(result.prioritySkills, ['Docker', 'Kubernetes'])
  assert.deepEqual(result.missingKeywords, ['CI/CD'])
  assert.equal(result.summary, 'Good backend fit.')
  assert.equal(result.experienceGaps.length, 1)
  assert.equal(result.suggestions.length, 1)
})

test('drops hallucinated skills and keywords the analysis never found', () => {
  const result = sanitizeAnalysis(
    {
      prioritySkills: ['Docker', 'Rust', 'Quantum'],
      missingKeywords: ['CI/CD', 'Blockchain'],
      suggestions: ['Learn Rust.'],
    },
    ALLOWED_SKILLS,
    ALLOWED_KEYWORDS,
  )

  assert.deepEqual(result.prioritySkills, ['Docker'])
  assert.deepEqual(result.missingKeywords, ['CI/CD'])
})

test('accepts a bare string where a list belongs and normalises it', () => {
  const result = sanitizeAnalysis({ prioritySkills: 'Docker' }, ALLOWED_SKILLS, ALLOWED_KEYWORDS)
  assert.deepEqual(result.prioritySkills, ['Docker'])
})

test('returns null when the model produced nothing usable', () => {
  assert.equal(sanitizeAnalysis({}, ALLOWED_SKILLS, ALLOWED_KEYWORDS), null)
  assert.equal(sanitizeAnalysis(null, ALLOWED_SKILLS, ALLOWED_KEYWORDS), null)
  assert.equal(
    sanitizeAnalysis({ prioritySkills: ['Unknown'] }, ALLOWED_SKILLS, ALLOWED_KEYWORDS),
    null,
  )
})
