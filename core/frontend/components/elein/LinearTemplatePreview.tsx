import type { EINode } from "@/lib/eiTypes"

import { type EITemplate } from "@/lib/eiTemplates"
import { HR_NODE_DEFS } from "@/lib/eiNodeDefs"
import {
  Eye, UserPlus, MessageSquare, CheckCircle2, XCircle,
  Mail, ThumbsUp, UserCheck, Flag, Clock, StickyNote,
  ArrowDown, AtSign, Zap, ShieldCheck, GitBranch, Webhook,
  Tag, Sliders, Layers
} from "lucide-react"
import { cn } from "@/lib/utils"
import { ElesiumLogo } from "@/components/ElesiumLogo"

const NODE_TYPE_CONFIG: Record<string, { label: string; icon: React.ComponentType<{ size?: number; className?: string }>; color: string; bg: string }> = {
  start:                      { label: "Sequence Start",             icon: Flag,          color: "text-primary",                          bg: "bg-primary/10 border-primary/30" },
  view_profile:               { label: "View Profile",               icon: Eye,           color: "text-blue-600 dark:text-blue-400",      bg: "bg-blue-500/10 border-blue-500/30" },
  follow_profile:             { label: "Follow Profile",             icon: UserCheck,     color: "text-cyan-600 dark:text-cyan-400",      bg: "bg-cyan-500/10 border-cyan-500/30" },
  like_post:                  { label: "Like Post",                  icon: ThumbsUp,      color: "text-pink-600 dark:text-pink-400",      bg: "bg-pink-500/10 border-pink-500/30" },
  comment_on_post:            { label: "Comment on Post",            icon: MessageSquare, color: "text-pink-600 dark:text-pink-400",      bg: "bg-pink-500/10 border-pink-500/30" },
  connection_request:         { label: "Connection Request",         icon: UserPlus,      color: "text-primary",                          bg: "bg-primary/10 border-primary/30" },
  if_connected:               { label: "If Connected",               icon: CheckCircle2,  color: "text-emerald-700 dark:text-emerald-400",bg: "bg-emerald-500/10 border-emerald-500/30" },
  seamless_identity_matching: { label: "Seamless Identity Match",    icon: ShieldCheck,   color: "text-emerald-700 dark:text-emerald-400",bg: "bg-emerald-500/10 border-emerald-500/30" },
  send_message:               { label: "Send Message",               icon: MessageSquare, color: "text-blue-600 dark:text-blue-400",      bg: "bg-blue-500/10 border-blue-500/30" },
  send_inmail:                { label: "Send InMail",                icon: Mail,          color: "text-sky-600 dark:text-sky-400",        bg: "bg-sky-500/10 border-sky-500/30" },
  send_email:                 { label: "Send Work Email",            icon: AtSign,        color: "text-amber-700 dark:text-amber-400",    bg: "bg-amber-500/10 border-amber-500/30" },
  zero_cost_discovery:        { label: "Zero-Cost Email Discovery",  icon: Zap,           color: "text-amber-700 dark:text-amber-400",    bg: "bg-amber-500/10 border-amber-500/30" },
  find_email:                 { label: "Find Work Email",            icon: AtSign,        color: "text-amber-700 dark:text-amber-400",    bg: "bg-amber-500/10 border-amber-500/30" },
  icp_score_gate:             { label: "ICP Score Gate",             icon: CheckCircle2,  color: "text-emerald-700 dark:text-emerald-400",bg: "bg-emerald-500/10 border-emerald-500/30" },
  ai_personalize:             { label: "AI Personalize",             icon: ElesiumLogo as any, color: "text-orange-600 dark:text-orange-400", bg: "bg-orange-500/10 border-orange-500/30" },
  end:                        { label: "Sequence End",               icon: XCircle,       color: "text-muted-foreground",                 bg: "bg-muted border-border" },
  sequence_end:               { label: "Sequence End",               icon: XCircle,       color: "text-muted-foreground",                 bg: "bg-muted border-border" },
}

// Paranoia Layer 0 & 2 (FLAW-FE-17): Resolves node definitions via HR_NODE_DEFS instead of falsely mapping to send_message
function getNodeConfig(typeKey: string) {
  if (NODE_TYPE_CONFIG[typeKey]) {
    return NODE_TYPE_CONFIG[typeKey]
  }

  const def = (HR_NODE_DEFS as any)?.[typeKey]
  if (def) {
    const category = def.category || "action"
    let Icon: React.ComponentType<{ size?: number; className?: string }> = Zap
    let color = "text-sky-500"
    let bg = "bg-sky-500/10 border-sky-500/30"

    if (category === "condition" || category === "logic") {
      Icon = GitBranch
      color = "text-amber-400"
      bg = "bg-amber-500/10 border-amber-500/30"
    } else if (category === "warmup") {
      Icon = Eye
      color = "text-cyan-400"
      bg = "bg-cyan-500/10 border-cyan-500/30"
    } else if (category === "integration" || typeKey.includes("webhook")) {
      Icon = Webhook
      color = "text-emerald-400"
      bg = "bg-emerald-500/10 border-emerald-500/30"
    } else if (category === "tag") {
      Icon = Tag
      color = "text-blue-400"
      bg = "bg-blue-500/10 border-blue-500/30"
    } else if (category === "delay" || category === "wait") {
      Icon = Clock
      color = "text-zinc-400"
      bg = "bg-zinc-500/10 border-zinc-500/30"
    }

    return {
      label: def.label || typeKey.replace(/_/g, " ").replace(/\b\w/g, (c: string) => c.toUpperCase()),
      icon: Icon,
      color,
      bg,
    }
  }

  const formattedLabel = (typeKey || "Step")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c: string) => c.toUpperCase())

  return {
    label: formattedLabel,
    icon: Layers,
    color: "text-zinc-400",
    bg: "bg-zinc-800/40 border-zinc-700/40",
  }
}

interface Props {
  template: EITemplate
  errors?: Record<string, string[]>
}

function StepCard({ node, stickyNote, delay, errors = [] }: {
  node: any
  stickyNote?: { title: string; body: string; why: string }
  delay?: number
  errors?: string[]
}) {
  const typeKey = (node.type || node.data?.type) as string
  const cfg = getNodeConfig(typeKey)
  const Icon = cfg.icon
  const isEnd = typeKey === "end" || typeKey === "sequence_end"
  const isStart = typeKey === "start"

  if (isEnd) {
    return (
      <div className="flex items-center gap-3 px-4 py-2 rounded-lg border border-border bg-muted/40">
        <XCircle size={13} className="text-muted-foreground shrink-0" />
        <span className="text-xs text-muted-foreground font-medium">{node.data?.label || "Sequence ends here"}</span>
      </div>
    )
  }

  const subjectText = node.data?.subject_template || node.data?.subject
  const bodyText =
    node.data?.body_template ||
    node.data?.body ||
    node.data?.message ||
    node.data?.body_a ||
    node.data?.pitch ||
    node.data?.prompt ||
    node.data?.comment ||
    node.data?.fallback

  return (
    <div className="rounded-xl border border-border bg-card overflow-hidden">
      {/* Step header */}
      <div className="flex items-start gap-3 p-4">
        <div className={cn("w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 mt-0.5", cfg.bg)}>
          <Icon size={15} className={cfg.color} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1 flex-wrap">
            <span className={cn("text-[11px] font-bold uppercase tracking-widest", cfg.color)}>{cfg.label}</span>
            {node.branchLabel && (
              <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-muted text-muted-foreground border border-border">
                {node.branchLabel}
              </span>
            )}
            {delay !== undefined && delay > 0 && (
              <span className="flex items-center gap-1 text-[11px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded border border-border/60">
                <Clock size={9} /> Wait {delay}d
              </span>
            )}
            {isStart && (
              <span className="text-[11px] text-primary bg-primary/10 px-1.5 py-0.5 rounded font-medium">Entry point</span>
            )}
          </div>

          {/* Note / message body */}
          {node.data?.note && (
            <div className="mt-2 text-xs text-foreground bg-muted/40 border border-border rounded-lg px-3 py-2.5 leading-relaxed whitespace-pre-wrap">
              <span className="text-[11px] text-muted-foreground font-semibold uppercase tracking-widest block mb-1.5">Connection note</span>
              {node.data.note}
            </div>
          )}
          {subjectText && (
            <div className="mt-2 text-xs text-foreground bg-muted/40 border border-border rounded-lg px-3 py-2">
              <span className="text-[11px] text-muted-foreground font-semibold uppercase tracking-widest block mb-1">Subject</span>
              {subjectText}
            </div>
          )}
          {bodyText && (
            <div className="mt-2 text-xs text-foreground bg-muted/40 border border-border rounded-lg px-3 py-2.5 leading-relaxed whitespace-pre-wrap">
              <span className="text-[11px] text-muted-foreground font-semibold uppercase tracking-widest block mb-1.5">Message / Prompt</span>
              {bodyText}
            </div>
          )}
        </div>
      </div>

      {/* Errors */}
      {errors.length > 0 && (
        <div className="mx-4 mb-4 rounded-lg bg-destructive/10 border border-destructive/20 px-3 py-2.5">
          <div className="flex items-center gap-1.5 mb-1.5">
            <XCircle size={12} className="text-destructive shrink-0" />
            <span className="text-xs font-bold text-destructive">Step has errors</span>
          </div>
          <ul className="list-disc pl-4 space-y-1">
            {errors.map((err, i) => (
              <li key={i} className="text-[11px] text-destructive/90 leading-relaxed">{err}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Sticky note */}
      {stickyNote && (
        <div className="mx-4 mb-4 rounded-lg bg-amber-500/10 border border-amber-500/20 px-3 py-2.5">
          <div className="flex items-center gap-1.5 mb-1.5">
            <StickyNote size={10} className="text-amber-700 dark:text-amber-400 shrink-0" />
            <span className="text-[11px] font-bold text-amber-700 dark:text-amber-300">{stickyNote.title}</span>
          </div>
          <p className="text-[11px] text-foreground/90 leading-relaxed mb-1.5">{stickyNote.body}</p>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            <span className="font-semibold text-foreground">Why it works: </span>
            {stickyNote.why}
          </p>
        </div>
      )}
    </div>
  )
}

function orderNodesByDag(template: EITemplate) {
  const nodes = template.nodes || []
  const edges = template.edges || []
  if (nodes.length === 0) return []
  const byId = new Map(nodes.map(n => [n.id, n]))
  const incoming = new Set(edges.map(e => e.target))
  const roots = nodes.filter(n => !incoming.has(n.id))
  const ordered: Array<any> = []
  const seen = new Set<string>()
  const queue: Array<{ node: any; branchLabel?: string }> = (roots.length ? roots : [nodes[0]]).map(n => ({ node: n }))
  while (queue.length > 0) {
    const item = queue.shift()!
    if (!item.node || seen.has(item.node.id)) continue
    seen.add(item.node.id)
    ordered.push({ ...item.node, branchLabel: item.branchLabel })
    const outgoing = edges.filter(e => e.source === item.node.id)
    for (const edge of outgoing) {
      const target = byId.get(edge.target)
      if (target && !seen.has(target.id)) {
        queue.push({ node: target, branchLabel: edge.sourceHandle && edge.sourceHandle !== "then" ? edge.sourceHandle : undefined })
      }
    }
  }
  for (const n of nodes) {
    if (!seen.has(n.id)) ordered.push(n)
  }
  return ordered
}

export function LinearTemplatePreview({ template, errors = {} }: Props) {
  const orderedEINodes = orderNodesByDag(template)
  const stepCount = (template.nodes || []).filter(n => {
    const t = n.type || n.data?.type
    return t !== "start" && t !== "end" && t !== "sequence_end"
  }).length

  return (
    <div className="h-full overflow-y-auto custom-scrollbar px-5 py-5 space-y-2">
      {/* Template header */}
      <div className="mb-5">
        <div className="flex items-center gap-2 flex-wrap mb-2">
          <h3 className="text-base font-bold text-foreground">{template.name}</h3>
          <span className={cn(
            "text-[11px] font-bold px-2 py-0.5 rounded uppercase tracking-widest border",
            template.difficulty === "beginner"
              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20"
              : template.difficulty === "intermediate"
              ? "bg-primary/10 text-primary border-primary/20"
              : "bg-destructive/10 text-destructive border-destructive/20"
          )}>
            {template.difficulty}
          </span>
          {(template.tags || []).map(tag => (
            <span key={tag} className="text-[11px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded border border-border">
              {tag}
            </span>
          ))}
        </div>
        <p className="text-xs text-muted-foreground leading-relaxed mb-1">{template.description}</p>
        {template.id !== "preview" && template.bestFor && (
        <p className="text-[11px] text-muted-foreground">
          <span className="text-foreground font-semibold">Best for: </span>
          {template.bestFor}
        </p>
      )}
      </div>

      {/* Stats bar */}
      {template.id !== "preview" && (
        <div className="flex items-center gap-4 p-3 rounded-lg bg-muted/30 border border-border mb-4">
          <div className="text-center">
            <p className="text-sm font-bold text-emerald-700 dark:text-emerald-400">{template.connectionRate ? `${template.connectionRate}%` : "-"}</p>
            <p className="text-[11px] text-muted-foreground uppercase tracking-wider">Accept rate</p>
          </div>
          <div className="w-px h-6 bg-border" />
          <div className="text-center">
            <p className="text-sm font-bold text-primary">{template.replyRate ? `${template.replyRate}%` : "-"}</p>
            <p className="text-[11px] text-muted-foreground uppercase tracking-wider">Reply rate</p>
          </div>
          <div className="w-px h-6 bg-border" />
          <div className="text-center">
            <p className="text-sm font-bold text-foreground">{(template.uses ?? 0).toLocaleString()}</p>
            <p className="text-[11px] text-muted-foreground uppercase tracking-wider">Uses</p>
          </div>
          <div className="ml-auto text-[11px] text-muted-foreground">
            {stepCount} steps
          </div>
        </div>
      )}

      {/* Sticky note legend */}
      {template.id !== "preview" && template.stickyNotes && Object.keys(template.stickyNotes).length > 0 && (
        <div className="flex items-center gap-1.5 mb-3">
          <StickyNote size={10} className="text-amber-700 dark:text-amber-400" />
          <span className="text-[11px] text-muted-foreground">Notes explain what each step does and why it works</span>
        </div>
      )}

      {/* Step cards */}
      {orderedEINodes.map((node, i) => {
        const isLast = i === orderedEINodes.length - 1
        const delay = (node.data?.delay ?? node.data?.delayDays) as number | undefined
        const sticky = template.stickyNotes?.[node.id]
        const nt = node.type || node.data?.type

        return (
          <div key={node.id}>
            <StepCard node={node} stickyNote={sticky} delay={delay} errors={errors[node.id]} />
            {!isLast && nt !== "end" && nt !== "sequence_end" && (
              <div className="flex justify-center py-1">
                <ArrowDown size={12} className="text-muted-foreground" />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
