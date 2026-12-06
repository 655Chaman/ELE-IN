import { describe, expect, it } from 'bun:test'
import {
  isEnterpriseWorkspaceTier,
  isPaidWorkspaceTier,
  normalizeWorkspaceTier,
} from './tierUtils'

describe('tierUtils', () => {
  it('recognizes all paid tier synonyms without excluding GROWTH or AGENCY', () => {
    expect(isPaidWorkspaceTier('FREE')).toBe(false)
    expect(isPaidWorkspaceTier(undefined)).toBe(false)
    expect(isPaidWorkspaceTier(null)).toBe(false)
    expect(isPaidWorkspaceTier('PRO')).toBe(true)
    expect(isPaidWorkspaceTier('GROWTH')).toBe(true)
    expect(isPaidWorkspaceTier('growth')).toBe(true)
    expect(isPaidWorkspaceTier('Growth Pro')).toBe(true)
    expect(isPaidWorkspaceTier('AGENCY')).toBe(true)
    expect(isPaidWorkspaceTier('ENTERPRISE')).toBe(true)
  })

  it('normalizes Growth synonyms to PRO while preserving ENTERPRISE and AGENCY', () => {
    expect(normalizeWorkspaceTier('growth')).toBe('PRO')
    expect(normalizeWorkspaceTier('GROWTH_PRO')).toBe('PRO')
    expect(normalizeWorkspaceTier('agency')).toBe('AGENCY')
    expect(normalizeWorkspaceTier('enterprise')).toBe('ENTERPRISE')
    expect(normalizeWorkspaceTier(undefined)).toBe('FREE')
  })

  it('identifies Enterprise tier strictly', () => {
    expect(isEnterpriseWorkspaceTier('ENTERPRISE')).toBe(true)
    expect(isEnterpriseWorkspaceTier('enterprise')).toBe(true)
    expect(isEnterpriseWorkspaceTier('PRO')).toBe(false)
    expect(isEnterpriseWorkspaceTier('GROWTH')).toBe(false)
  })
})
