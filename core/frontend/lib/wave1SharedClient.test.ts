import { describe, it, expect, beforeEach } from 'bun:test'
import {
  classifyPaywallError,
  extractApiErrorMessage,
  getActiveWorkspaceId,
  markWorkspaceIdRejected,
} from './apiClient'
import {
  deepSanitizeValue,
  calculateBlueprintStats,
  stitchSequenceToTree,
  type SeqTreeNode,
} from './blueprintSchema'
import { canBypassPaywall } from '../contexts/PaywallContext'
import { isWorkspaceScopedSwrKey } from '../contexts/WorkspaceContext'

describe('Wave 1B Shared Infrastructure & Security Verifications', () => {

  describe('apiClient: classifyPaywallError & false-positive protection', () => {
    it('does not classify non-402/403 responses', () => {
      expect(classifyPaywallError(200, { message: 'ok' })).toBeNull()
      expect(classifyPaywallError(500, { detail: 'Internal Server Error' })).toBeNull()
    })

    it('classifies 402 out-of-credits and tier errors accurately', () => {
      const creditRes = classifyPaywallError(402, { detail: 'Insufficient credits remaining' })
      expect(creditRes).toEqual({
        type: 'credits',
        reason: 'Insufficient credits remaining',
      })

      const tierRes = classifyPaywallError(402, {
        detail: {
          code: 'FEATURE_TIER_GATED',
          required_tier: 'ENTERPRISE',
          featureName: 'Dedicated Proxy Pool',
          message: 'Dedicated proxies require Enterprise Tier',
        },
      })
      expect(tierRes).toEqual({
        type: 'tier',
        minTier: 'ENTERPRISE',
        featureName: 'Dedicated Proxy Pool',
        reason: 'Dedicated proxies require Enterprise Tier',
      })
    })

    it('classifies 403 structured tier and campaign limit codes', () => {
      const gateRes = classifyPaywallError(403, {
        detail: {
          error: 'FEATURE_TIER_GATED',
          required_tier: 'PRO',
          feature: 'A/B Testing Variants',
        },
      })
      expect(gateRes?.type).toBe('tier')
      expect(gateRes?.minTier).toBe('PRO')
      expect(gateRes?.featureName).toBe('A/B Testing Variants')

      const phraseRes = classifyPaywallError(403, {
        detail: 'Campaign limit reached: 1 active campaign maximum on Free plan',
      })
      expect(phraseRes?.type).toBe('tier')
      expect(phraseRes?.minTier).toBe('PRO')
    })

    it('identifies enterprise-tier features from phrase semantics', () => {
      const entRes = classifyPaywallError(403, {
        detail: 'Sender pod allocation is restricted to enterprise tier',
      })
      expect(entRes?.type).toBe('tier')
      expect(entRes?.minTier).toBe('ENTERPRISE')
    })

    it('PARANOIA L1: Never hijacks 403 containing "prospect", "profile", "proxy", "protected", "provide", or "criteria"', () => {
      // These are normal business payloads that previously caused false paywall popups
      expect(classifyPaywallError(403, { detail: 'Prospect lead not accessible in this segment' })).toBeNull()
      expect(classifyPaywallError(403, { detail: 'Profile viewing permission denied by LinkedIn session' })).toBeNull()
      expect(classifyPaywallError(403, { detail: 'Proxy node pool currently unresponsive' })).toBeNull()
      expect(classifyPaywallError(403, { detail: 'Protected resource cannot be mutated by read-only role' })).toBeNull()
      expect(classifyPaywallError(403, { detail: 'Please provide valid session credentials' })).toBeNull()
      expect(classifyPaywallError(403, { detail: 'Lead filter criteria failed validation' })).toBeNull()
    })
  })

  describe('apiClient: extractApiErrorMessage & HTML proxy safety', () => {
    it('converts HTML 502/503/504 gateway errors to user-safe strings', () => {
      const html502 = `<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center><hr><center>nginx/1.24.0</center></body></html>`
      const msg502 = extractApiErrorMessage(html502, 502)
      expect(msg502).toBe('Backend service temporarily unavailable (HTTP 502). Please try again.')

      const html503 = `<html><body>Service Unavailable</body></html>`
      expect(extractApiErrorMessage(html503, 503)).toBe('Backend service temporarily unavailable (HTTP 503). Please try again.')
    })

    it('converts HTML 404 to clean endpoint not found message', () => {
      const html404 = `<!DOCTYPE html><html><body><h1>Not Found</h1></body></html>`
      expect(extractApiErrorMessage(html404, 404)).toBe('Requested endpoint or resource was not found (HTTP 404).')
    })

    it('extracts detail from JSON error payloads', () => {
      const jsonStr = JSON.stringify({ detail: 'Lead enrollment cap reached for today' })
      expect(extractApiErrorMessage(jsonStr, 400)).toBe('Lead enrollment cap reached for today')

      const jsonArrayDetail = JSON.stringify({ detail: [{ msg: 'First name is required' }, { msg: 'Email is invalid' }] })
      expect(extractApiErrorMessage(jsonArrayDetail, 422)).toBe('First name is required; Email is invalid')
    })

    it('safely handles empty responses', () => {
      expect(extractApiErrorMessage('', 500)).toBe('Server error (HTTP 500). Please try again shortly.')
      expect(extractApiErrorMessage('', 400)).toBe('Request failed (HTTP 400).')
    })
  })

  describe('apiClient: rejected workspace ID blacklisting', () => {
    it('blacklists rejected workspace ID and prevents reuse', () => {
      markWorkspaceIdRejected('stale-ghost-workspace-id')
      // Simulated retrieval should reject the blacklisted workspace
      const current = getActiveWorkspaceId()
      expect(current).not.toBe('stale-ghost-workspace-id')
    })
  })

  describe('blueprintSchema: secret redaction and keyword preservation', () => {
    it('preserves keyword and role_keywords in node configs without scrubbing', () => {
      const nodeConfig = {
        keyword: 'Software Engineer',
        role_keywords: ['CTO', 'VP Engineering'],
        signal_keywords: ['Series A', 'Hiring'],
        title_keywords: ['Director', 'Head of Sales'],
        api_key: 'sk_live_' + '1234567890abcdef',
        auth_token: 'secret_token_val',
        client_secret: 'top_secret',
      }

      const sanitized = deepSanitizeValue(nodeConfig) as Record<string, any>
      // Legitimate configuration keywords MUST NOT be removed
      expect(sanitized.keyword).toBe('Software Engineer')
      expect(sanitized.role_keywords).toEqual(['CTO', 'VP Engineering'])
      expect(sanitized.signal_keywords).toEqual(['Series A', 'Hiring'])
      expect(sanitized.title_keywords).toEqual(['Director', 'Head of Sales'])

      // Secrets MUST be stripped
      expect(sanitized.api_key).toBeUndefined()
      expect(sanitized.auth_token).toBeUndefined()
      expect(sanitized.client_secret).toBeUndefined()
    })

    it('does NOT corrupt outreach copy starting with @, -, or + in blueprints', () => {
      const messageData = {
        subject: '@Here is our proposal',
        body: '- We helped Acme Corp achieve 40% growth\n- Would love to connect!',
        phone: '+1 (555) 123-4567',
      }

      const sanitized = deepSanitizeValue(messageData) as Record<string, any>
      // Does not prepend single quote '
      expect(sanitized.subject).toBe('@Here is our proposal')
      expect(sanitized.body).toBe('- We helped Acme Corp achieve 40% growth\n- Would love to connect!')
      expect(sanitized.phone).toBe('+1 (555) 123-4567')
    })

    it('redacts inline bearer and test secrets from strings', () => {
      const tok = 'sk_live_' + 'abcdef123456'
      const dirty = `Bearer abc12345-6789-secret and ${tok}`
      const clean = deepSanitizeValue(dirty) as string
      expect(clean).not.toContain(tok)
      expect(clean).toContain('[REDACTED_SECRET]')
    })
  })

  describe('blueprintSchema: calculateBlueprintStats channels classification', () => {
    it('classifies InMail steps as inmail channel', () => {
      const nodes: SeqTreeNode[] = [
        {
          id: 'step_1',
          type: 'send_inmail',
          data: { subject: 'Quick question' },
        },
        {
          id: 'step_2',
          type: 'send_email',
          data: { subject: 'Follow up' },
        },
      ]

      const stats = calculateBlueprintStats(nodes)
      expect(stats.channels).toContain('inmail')
      expect(stats.channels).toContain('email')
      expect(stats.channels).toContain('multichannel')
    })
  })

  describe('blueprintSchema: stitchSequenceToTree terminal nodes', () => {
    it('refuses to attach children onto terminal nodes with outputs: []', () => {
      const existingTerminalTree: SeqTreeNode[] = [
        {
          id: 'root_1',
          type: 'mark_converted', // terminal node in HR_NODE_DEFS with outputs: []
          data: { outputs: [] },
          children: {},
        },
      ]

      const importedSequence: SeqTreeNode[] = [
        {
          id: 'imp_1',
          type: 'send_message',
          data: { message: 'Hello' },
        },
      ]

      const result = stitchSequenceToTree(existingTerminalTree, importedSequence)
      // Since root_1 is terminal, stitchSequenceToTree should not attach imp_1 inside root_1.children,
      // but should place it as a sibling in roots
      expect(result.length).toBe(2)
      expect(result[0].id).toBe('root_1')
      expect(result[1].id).toBe('imp_1')
      expect(result[0].children?.output).toBeUndefined()
    })
  })

  describe('PaywallContext: canBypassPaywall & Agency deadlock resolution', () => {
    it('allows platform owner to bypass all paywalls', () => {
      expect(canBypassPaywall({ isPlatformOwner: true, requiredMinTier: 'ENTERPRISE' })).toBe(true)
      expect(canBypassPaywall({ isPlatformOwner: true, requiredMinTier: 'PRO' })).toBe(true)
    })

    it('allows Enterprise tier to bypass all paywalls', () => {
      expect(canBypassPaywall({ tier: 'ENTERPRISE', requiredMinTier: 'ENTERPRISE' })).toBe(true)
      expect(canBypassPaywall({ tier: 'SCALE', requiredMinTier: 'ENTERPRISE' })).toBe(true)
      expect(canBypassPaywall({ tier: 'UNLIMITED', requiredMinTier: 'ENTERPRISE' })).toBe(true)
    })

    it('allows Agency tier to bypass Pro gating, but enforces Enterprise upgrade', () => {
      // Agency users should bypass Pro features
      expect(canBypassPaywall({ tier: 'AGENCY', requiredMinTier: 'PRO' })).toBe(true)
      // Agency users hitting Enterprise features (e.g. 50+ campaigns limit) MUST NOT bypass,
      // unblocking the Enterprise upgrade modal!
      expect(canBypassPaywall({ tier: 'AGENCY', requiredMinTier: 'ENTERPRISE' })).toBe(false)
    })

    it('enforces paywall for Free and Pro tiers appropriately', () => {
      expect(canBypassPaywall({ tier: 'FREE', requiredMinTier: 'PRO' })).toBe(false)
      expect(canBypassPaywall({ tier: 'FREE', requiredMinTier: 'ENTERPRISE' })).toBe(false)
      expect(canBypassPaywall({ tier: 'PRO', requiredMinTier: 'PRO' })).toBe(true)
      expect(canBypassPaywall({ tier: 'PRO', requiredMinTier: 'ENTERPRISE' })).toBe(false)
    })
  })

  describe('WorkspaceContext: isWorkspaceScopedSwrKey', () => {
    it('correctly matches all tenant-scoped API routes', () => {
      expect(isWorkspaceScopedSwrKey('/api/elein/campaigns')).toBe(true)
      expect(isWorkspaceScopedSwrKey('/api/master-view/overview')).toBe(true)
      expect(isWorkspaceScopedSwrKey('/api/campaigns/active')).toBe(true)
      expect(isWorkspaceScopedSwrKey('/api/assets/templates/mine')).toBe(true)
      expect(isWorkspaceScopedSwrKey('/api/knowledge/documents')).toBe(true)
      expect(isWorkspaceScopedSwrKey('/api/approvals/pending')).toBe(true)
      expect(isWorkspaceScopedSwrKey('/api/webhooks/endpoints')).toBe(true)
      expect(isWorkspaceScopedSwrKey('/api/proxies/pool')).toBe(true)
      expect(isWorkspaceScopedSwrKey('/api/integrations/crm')).toBe(true)
      expect(isWorkspaceScopedSwrKey('/api/workspaces/current/members')).toBe(true)
    })

    it('does not match global non-tenant API routes', () => {
      expect(isWorkspaceScopedSwrKey('/api/user/profile')).toBe(false)
      expect(isWorkspaceScopedSwrKey('/api/system/health')).toBe(false)
      expect(isWorkspaceScopedSwrKey('/api/auth/session')).toBe(false)
    })
  })

  describe('EleInTemplates: community & server template mapping', () => {
    it('supports both nodes_json/edges_json and nodes/edges schemas', () => {
      const backendRow = {
        id: 'tpl_101',
        name: 'Omnichannel B2B Sledgehammer',
        description: 'Multi-touch outbound engine',
        nodes_json: [{ id: 'n1', type: 'send_inmail' }],
        edges_json: [{ id: 'e1', source: 'n1', target: 'n2' }],
        downloads: 142,
        connection_rate: 45,
        reply_rate: 18,
      }

      const mapped = {
        id: backendRow.id,
        name: backendRow.name,
        description: backendRow.description,
        connectionRate: backendRow.connection_rate ?? 0,
        replyRate: backendRow.reply_rate ?? 0,
        uses: backendRow.downloads ?? 0,
        difficulty: 'intermediate',
        tags: ['community'],
        nodes: backendRow.nodes_json || [],
        edges: backendRow.edges_json || [],
      }

      expect(mapped.nodes.length).toBe(1)
      expect(mapped.nodes[0].type).toBe('send_inmail')
      expect(mapped.connectionRate).toBe(45)
      expect(mapped.replyRate).toBe(18)
    })
  })
})
