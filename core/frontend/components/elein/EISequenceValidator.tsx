import React, { useMemo, useState } from "react"
import { motion, AnimatePresence } from "motion/react"
import { AlertTriangle, ShieldAlert, X } from "lucide-react"
import { useHRTreeStore } from "@campaigns/eiTreeStore"
import type { SeqTreeNode } from "@campaigns/eiTreeStore"

const CONNECTION_NODE_TYPES = new Set([
  "connection_request",
  "connection_no_note",
  "connection_ai_note",
])

export function EISequenceValidator() {
  const rootNodes = useHRTreeStore(s => s.rootNodes)
  const selectNode = useHRTreeStore(s => s.selectNode)
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set())

  const warnings = useMemo(() => {
    const warns: { id: string; nodeId: string; title: string; message: string; type: "error" | "warning" }[] = []

    function traverse(
      nodes: SeqTreeNode[],
      parent: SeqTreeNode | null = null,
      ancestors: string[] = [],
      currentBranchLabel: string | null = null
    ) {
      for (const node of nodes) {
        const isMsg = node.type === "send_message" || node.type === "send_ai_message"
        const parentIsConn = parent ? CONNECTION_NODE_TYPES.has(parent.type) : false

        if (isMsg && parentIsConn) {
          const normBranch = (currentBranchLabel || "").trim().toLowerCase()
          const isAcceptedBranch = normBranch === "accepted" || normBranch === "connected"

          if (!isAcceptedBranch) {
            warns.push({
              id: `msg_after_connect_${node.id}`,
              nodeId: node.id,
              type: "error",
              title: "Message sent before they accept",
              message: "Move this message under the 'Accepted' branch, or add an 'If Connected?' check first so LinkedIn lets you message them."
            })
          }
        }

        const rawDelay = node.data?.delay ?? node.data?.delayDays ?? node.data?.delay_days
        if (node.type === "if_connected" && (!rawDelay || Number(rawDelay) === 0)) {
          warns.push({
            id: `no_delay_connect_${node.id}`,
            nodeId: node.id,
            type: "warning",
            title: "Add a wait before checking connection",
            message: "Checking immediately after sending an invite won't give them time to accept. Set a 2–3 day wait first."
          })
        }

        if (CONNECTION_NODE_TYPES.has(node.type) && ancestors.includes("withdraw_request")) {
          warns.push({
            id: `connect_after_withdraw_${node.id}`,
            nodeId: node.id,
            type: "error",
            title: "Can't re-send connection right after withdrawing",
            message: "LinkedIn blocks re-inviting someone for 3 weeks after you withdraw. Remove this step or follow up by email instead."
          })
        }

        const hasPriorConnectionStep =
          ancestors.some(t => CONNECTION_NODE_TYPES.has(t)) ||
          ancestors.includes("if_connected") ||
          ancestors.includes("if_connection_accepted")

        if (isMsg && !hasPriorConnectionStep) {
          warns.push({
            id: `msg_without_connect_${node.id}`,
            nodeId: node.id,
            type: "warning",
            title: "Message without a connection step",
            message: "LinkedIn only lets you message 1st-degree connections. Add a Connection Request before this step unless your list is already connected."
          })
        }

        if (node.children) {
          for (const [branchLabel, branch] of Object.entries(node.children || {})) {
            traverse(branch, node, [...ancestors, node.type], branchLabel)
          }
        }
      }
    }

    traverse(rootNodes)
    return warns
  }, [rootNodes])

  const visibleWarnings = warnings.filter(w => !dismissedIds.has(w.id))
  if (visibleWarnings.length === 0) return null

  return (
    <div className="absolute bottom-4 right-4 z-40 w-full max-w-[380px] flex flex-col gap-2 pointer-events-none">
      <AnimatePresence>
        {visibleWarnings.map((w) => (
          <motion.div
            key={w.id}
            initial={{ opacity: 0, y: 8, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96 }}
            className={`pointer-events-auto flex items-start gap-3 p-3.5 rounded-xl border bg-card/95 backdrop-blur-md shadow-lg ${
              w.type === "error"
                ? "border-destructive/40 text-destructive"
                : "border-amber-500/40 text-amber-700 dark:text-amber-300"
            }`}
          >
            <div className="mt-0.5 shrink-0">
              {w.type === "error" ? <ShieldAlert className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
            </div>
            <div className="flex-1 min-w-0">
              <h4 className="text-xs font-semibold text-foreground mb-0.5">{w.title}</h4>
              <p className="text-xs text-muted-foreground leading-relaxed">{w.message}</p>
              <button
                type="button"
                onClick={() => selectNode(w.nodeId)}
                className="mt-2 text-[11px] font-semibold text-primary hover:underline cursor-pointer"
              >
                Go to step
              </button>
            </div>
            <button
              type="button"
              onClick={() => setDismissedIds(prev => new Set(prev).add(w.id))}
              className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer shrink-0"
              aria-label="Dismiss notice"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  )
}
