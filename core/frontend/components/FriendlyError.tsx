import { AlertCircle } from 'lucide-react'
import { toast } from 'sonner'
import React from 'react'

function extractActionableError(error: unknown): string | null {
  if (!error) return null
  const raw = typeof error === 'string'
    ? error
    : (error instanceof Error ? error.message : String(error))
  const trimmed = raw.trim()
  if (!trimmed) return null

  let candidate = trimmed
  // Unwrap JSON payloads like {"detail": "..."} or {"detail": {"message": "..."}}
  const jsonStart = trimmed.indexOf('{')
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart))
      const detail = parsed?.detail
      if (typeof detail === 'string' && detail.trim()) {
        candidate = detail.trim()
      } else if (detail && typeof detail.message === 'string' && detail.message.trim()) {
        candidate = detail.message.trim()
      } else if (typeof parsed?.message === 'string' && parsed.message.trim()) {
        candidate = parsed.message.trim()
      }
    } catch {
      // Not valid JSON; keep raw message check below
    }
  }

  // Never expose raw stack traces, HTML pages, SQL/Postgres internals, or generic network blobs
  if (
    candidate.length > 240 ||
    candidate.startsWith('{') ||
    candidate.startsWith('<') ||
    /traceback|pgrst|postgres|syntax error|unexpected token|failed to fetch|typeerror|referenceerror/i.test(candidate)
  ) {
    return null
  }
  return candidate
}

export function friendlyToast(fallback: string, error: unknown) {
  if (import.meta.env.DEV) {
    console.error('FriendlyError caught raw error:', error)
  } else {
    console.error(error)
  }
  const detail = extractActionableError(error)
  toast.error(detail || fallback)
}

export function InlineError({ message }: { message: string }) {
  if (!message) return null
  return (
    <div className="flex items-center gap-2 text-destructive text-sm mt-1">
      <AlertCircle className="h-4 w-4" />
      <span>{message}</span>
    </div>
  )
}
