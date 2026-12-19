import { HR_NODE_DEFS, type EINodeType } from "@/lib/eiNodeDefs";
import { create } from "zustand"
import { v4 as uuidv4 } from "uuid"

export interface StickyNote {
  id: string;
  x: number;
  y: number;
  text: string;
  title?: string;
  color?: string;
  category?: "note" | "todo" | "warning" | "strategy" | "handover";
  isPinned?: boolean;
  isCollapsed?: boolean;
  width?: number;
  height?: number;
  updatedAt?: string;
}

export interface SeqTreeNode {
  id: string
  type: EINodeType | "sequence_end"
  data: Record<string, any>
  children: Record<string, SeqTreeNode[]>
  branchEnded?: boolean
}

export interface CanvasSnapshotRecord {
  rootNodes: SeqTreeNode[]
  stickyNotes: StickyNote[]
}

export type HistoryItem = SeqTreeNode[] | CanvasSnapshotRecord

export interface EITreeStore {
  rootNodes: SeqTreeNode[]
  stickyNotes: StickyNote[]
  selectedNodeId: string | null
  history: HistoryItem[]
  future: HistoryItem[]
  formState: Record<string, any>
  campaignStep: number
  setFormState: (state: Record<string, any>) => void
  setCampaignStep: (step: number) => void
  
  addStickyNote: (x: number, y: number, color?: string, category?: string) => string
  updateStickyNote: (id: string, text: string) => void
  updateStickyNoteFull: (id: string, patch: Partial<StickyNote>) => void
  removeStickyNote: (id: string) => void
  moveStickyNote: (id: string, x: number, y: number) => void
  changeStickyNoteColor: (id: string, color: string) => void
  toggleStickyNoteCollapse: (id: string) => void
  toggleStickyNotePin: (id: string) => void
  
  addRoot: (type: EINodeType | "sequence_end", data?: Record<string, any>) => void
  addChild: (parentId: string, branchLabel: string, type: EINodeType | "sequence_end", data?: Record<string, any>) => void
  endBranch: (parentId: string, branchLabel: string) => void
  removeNode: (nodeId: string) => void
  duplicateNode: (nodeId: string) => void

  updateNodeData: (nodeId: string, patch: Record<string, any>) => void
  replaceNodeData: (nodeId: string, nextData: Record<string, any>, options?: { recordHistory?: boolean }) => void
  restoreNodeEditCancel: (nodeId: string, originalData: Record<string, any>, originalHistory: HistoryItem[], originalFuture: HistoryItem[]) => void
  moveNodeInBranch: (parentId: string | null, branchLabel: string, dragIndex: number, dropIndex: number) => void
  selectNode: (id: string | null) => void
  reset: () => void
  loadTree: (rootNodes: SeqTreeNode[], stickyNotes?: StickyNote[], options?: { preserveHistory?: boolean }) => void
  undo: () => void
  redo: () => void
}

function makeNode(type: EINodeType | "sequence_end", data?: Record<string, any>): SeqTreeNode {
  const def = (HR_NODE_DEFS as any)?.[type]
  const outputs = (data?.outputs as string[] | undefined) || (def?.outputs as string[] | undefined)
  const labels = outputs && outputs.length > 0 ? outputs : (type === "sequence_end" ? [] : ["then"])
  const branches: Record<string, SeqTreeNode[]> = {}
  for (const label of labels) branches[label] = []
  return { id: uuidv4(), type, data: data || {}, children: branches }
}

function updateInTree(
  nodes: SeqTreeNode[],
  nodeId: string,
  updater: (n: SeqTreeNode) => SeqTreeNode
): SeqTreeNode[] {
  return nodes.map(n => {
    if (n.id === nodeId) return updater(n)
    const newChildren: Record<string, SeqTreeNode[]> = {}
    for (const [k, v] of Object.entries(n.children || {}))
      newChildren[k] = updateInTree(v, nodeId, updater)
    return { ...n, children: newChildren }
  })
}

function removeFromTree(nodes: SeqTreeNode[], nodeId: string): SeqTreeNode[] {
  return nodes
    .filter(n => n.id !== nodeId)
    .map(n => {
      const newChildren: Record<string, SeqTreeNode[]> = {}
      for (const [k, v] of Object.entries(n.children || {}))
        newChildren[k] = removeFromTree(v, nodeId)
      return { ...n, children: newChildren }
    })
}

export const useHRTreeStore = create<EITreeStore>()((set) => ({
  rootNodes: [],
  stickyNotes: [],
  selectedNodeId: null,
  history: [],
  future: [],
  formState: {
    campaignName: '',
    senders: [],
    senderIds: [],
    leads: [],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    schedule: {},
    limit: 50,
    provider: 'any',
    leadListId: '',
    excludeListId: ''
  },
  campaignStep: 0,
  
  setFormState: (formState) => set({ formState }),
  setCampaignStep: (campaignStep) => set({ campaignStep }),

  addStickyNote: (x, y, color = "amber", category = "note") => {
    const id = uuidv4()
    let initialTitle = ""
    let initialText = ""
    let resolvedColor = color

    if (category === "todo") {
      initialTitle = "Launch Checklist"
      resolvedColor = color === "amber" ? "emerald" : color
      initialText = `- [ ] Connect 3+ sender accounts\n- [ ] Set daily limit to 25/day per sender\n- [ ] Verify recipient curfew (9 AM - 5 PM)\n- [ ] Test spintax variation in message copy`
    } else if (category === "strategy") {
      initialTitle = "A/B Copy Hypothesis"
      resolvedColor = color === "amber" ? "slate" : color
      initialText = `**Hypothesis:** Pain-point opener will outperform compliment lead.\n\n- **Variant A:** Mutual connection intro\n- **Variant B:** Specific workflow bottleneck question\n- **Target Goal:** > 28% reply rate`
    } else if (category === "warning") {
      initialTitle = "Account Safety Rule"
      resolvedColor = color === "amber" ? "rose" : color
      initialText = `**Compliance Gate:**\n- Max 20 connection requests/day\n- Auto-withdraw pending requests after 14 days\n- Never send messages on weekends`
    } else if (category === "handover") {
      initialTitle = "Lead Triage Rule"
      resolvedColor = color === "amber" ? "sky" : color
      initialText = `**When lead replies:**\n- If Positive -> Assign to AE in CRM\n- If Question -> Respond within 15 mins\n- If Objection -> Apply price-anchor battlecard`
    }

    const newNote: StickyNote = {
      id,
      x: Math.round(x),
      y: Math.round(y),
      text: initialText,
      title: initialTitle,
      color: resolvedColor,
      category: category as any,
      isPinned: false,
      isCollapsed: false,
      updatedAt: new Date().toISOString()
    }
    set(state => ({
      history: [...state.history.slice(-29), { rootNodes: state.rootNodes, stickyNotes: state.stickyNotes }],
      future: [],
      stickyNotes: [...state.stickyNotes, newNote]
    }))
    return id
  },
  
  updateStickyNote: (id, text) => set(state => ({
    stickyNotes: state.stickyNotes.map(sn => sn.id === id ? { ...sn, text, updatedAt: new Date().toISOString() } : sn)
  })),

  updateStickyNoteFull: (id, patch) => set(state => ({
    stickyNotes: state.stickyNotes.map(sn => sn.id === id ? { ...sn, ...patch, updatedAt: new Date().toISOString() } : sn)
  })),
  
  removeStickyNote: (id) => set(state => ({
    history: [...state.history.slice(-29), { rootNodes: state.rootNodes, stickyNotes: state.stickyNotes }],
    future: [],
    stickyNotes: state.stickyNotes.filter(sn => sn.id !== id)
  })),
  
  moveStickyNote: (id, x, y) => set(state => ({
    stickyNotes: state.stickyNotes.map(sn => sn.id === id ? { ...sn, x: Math.round(x), y: Math.round(y) } : sn)
  })),
  
  changeStickyNoteColor: (id, color) => set(state => ({
    stickyNotes: state.stickyNotes.map(sn => sn.id === id ? { ...sn, color } : sn)
  })),

  toggleStickyNoteCollapse: (id) => set(state => ({
    stickyNotes: state.stickyNotes.map(sn => sn.id === id ? { ...sn, isCollapsed: !sn.isCollapsed } : sn)
  })),

  toggleStickyNotePin: (id) => set(state => ({
    stickyNotes: state.stickyNotes.map(sn => sn.id === id ? { ...sn, isPinned: !sn.isPinned } : sn)
  })),

  addRoot: (type, data) =>
    set(s => ({
      history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
      future: [],
      rootNodes: [...s.rootNodes, makeNode(type, data)]
    })),

  addChild: (parentId, branchLabel, type, data) =>
    set(s => ({
      history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
      future: [],
      rootNodes: updateInTree(s.rootNodes, parentId, n => ({
        ...n,
        children: {
          ...n.children,
          [branchLabel]: [...(n.children[branchLabel] || []), makeNode(type, data)],
        },
      })),
    })),

  endBranch: (parentId, branchLabel) =>
    set(s => ({
      history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
      future: [],
      rootNodes: updateInTree(s.rootNodes, parentId, n => ({
        ...n,
        children: {
          ...n.children,
          [branchLabel]: [
            ...(n.children[branchLabel] || []),
            makeNode("sequence_end", { label: "End sequence", outputs: [] }),
          ],
        },
      })),
    })),


  duplicateNode: (nodeId) =>
    set(s => {
      // Find the node and its path
      let targetNode: any = null;
      let targetParentId: string | null = null;
      let targetBranchLabel: string | null = null;
      let targetIndex: number = -1;

      const searchArray = (nodes: any[], parentId: string | null, branchLabel: string | null) => {
        for (let i = 0; i < nodes.length; i++) {
          if (nodes[i].id === nodeId) {
            targetNode = nodes[i];
            targetParentId = parentId;
            targetBranchLabel = branchLabel;
            targetIndex = i;
            return true;
          }
          for (const [bl, children] of Object.entries(nodes[i].children || {})) {
            if (searchArray(children as any[], nodes[i].id, bl)) return true;
          }
        }
        return false;
      };

      searchArray(s.rootNodes, null, null);

      if (!targetNode) return {};

      const duplicateDeep = (node: any): any => {
        const newNode = {
          id: uuidv4(),
          type: node.type,
          data: JSON.parse(JSON.stringify(node.data)),
          children: {} as Record<string, any[]>
        };
        for (const [branch, children] of Object.entries(node.children || {})) {
          newNode.children[branch] = (children as any[]).map(duplicateDeep);
        }
        return newNode;
      };

      const newNode = duplicateDeep(targetNode);

      if (targetParentId === null || targetBranchLabel === null) {
        const newRootNodes = [...s.rootNodes];
        newRootNodes.splice(targetIndex + 1, 0, newNode);
        return {
          history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
          future: [],
          rootNodes: newRootNodes
        };
      }

      return {
        history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
        future: [],
        rootNodes: updateInTree(s.rootNodes, targetParentId, n => {
          const arr = [...(n.children[targetBranchLabel as string] || [])];
          arr.splice(targetIndex + 1, 0, newNode);
          return {
            ...n,
            children: {
              ...n.children,
              [targetBranchLabel as string]: arr
            }
          };
        })
      };
    }),

  removeNode: (nodeId) =>
    set(s => ({
      history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
      future: [],
      rootNodes: removeFromTree(s.rootNodes, nodeId),
      selectedNodeId: s.selectedNodeId === nodeId ? null : s.selectedNodeId,
    })),

  updateNodeData: (nodeId, patch) =>
    set(s => ({
      history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
      future: [],
      rootNodes: updateInTree(s.rootNodes, nodeId, n => ({
        ...n, data: { ...n.data, ...patch },
      })),
    })),

  replaceNodeData: (nodeId, nextData, options) =>
    set(s => {
      const recordHistory = options?.recordHistory ?? true
      return {
        ...(recordHistory
          ? {
              history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
              future: [],
            }
          : {}),
        rootNodes: updateInTree(s.rootNodes, nodeId, n => ({
          ...n,
          data: { ...nextData },
        })),
      }
    }),

  restoreNodeEditCancel: (nodeId, originalData, originalHistory, originalFuture) =>
    set(s => ({
      history: originalHistory,
      future: originalFuture,
      rootNodes: updateInTree(s.rootNodes, nodeId, n => ({
        ...n,
        data: { ...originalData },
      })),
    })),

  moveNodeInBranch: (parentId, branchLabel, dragIndex, dropIndex) =>
    set(s => {
      if (!Number.isInteger(dragIndex) || !Number.isInteger(dropIndex) || dragIndex === dropIndex) return {}

      const canReorder = (nodes: SeqTreeNode[]): boolean =>
        Array.isArray(nodes) &&
        dragIndex >= 0 &&
        dragIndex < nodes.length &&
        dropIndex >= 0 &&
        dropIndex < nodes.length

      const doReorder = (nodes: SeqTreeNode[]): SeqTreeNode[] => {
        const result = Array.from(nodes)
        const [removed] = result.splice(dragIndex, 1)
        result.splice(dropIndex, 0, removed)
        return result
      }

      if (!parentId) {
        if (!canReorder(s.rootNodes)) return {}
        return {
          history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
          future: [],
          rootNodes: doReorder(s.rootNodes)
        }
      }

      let didReorder = false
      const nextRoots = updateInTree(s.rootNodes, parentId, n => {
        const branchArr = n.children?.[branchLabel] || []
        if (!canReorder(branchArr)) return n
        didReorder = true
        return {
          ...n,
          children: {
            ...n.children,
            [branchLabel]: doReorder(branchArr)
          }
        }
      })

      if (!didReorder) return {}
      return {
        history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
        future: [],
        rootNodes: nextRoots
      }
    }),

  selectNode: (id) => set({ selectedNodeId: id }),
  
  reset: () => set({ rootNodes: [], stickyNotes: [], selectedNodeId: null, history: [], future: [], formState: { campaignName: '', senders: [], senderIds: [], leads: [], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', schedule: {}, limit: 50, provider: 'any', leadListId: '', excludeListId: '' }, campaignStep: 0 }),
  
  // Paranoia Layer 0 & 2 (FLAW-FE-19): Preserve existing canvas in history when importing/loading a tree
  loadTree: (rootNodes, stickyNotes, options) => set(s => {
    const shouldPreserve = options?.preserveHistory ?? ((s.rootNodes && s.rootNodes.length > 0) || (s.stickyNotes && s.stickyNotes.length > 0));
    return {
      rootNodes,
      stickyNotes: stickyNotes || [],
      selectedNodeId: null,
      history: shouldPreserve ? [...s.history.slice(-19), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }] : [],
      future: [],
    };
  }),

  undo: () => set(s => {
    if (s.history.length === 0) return {}
    const previous = s.history[s.history.length - 1]
    const newHistory = s.history.slice(0, -1)
    const prevNodes = Array.isArray(previous) ? previous : previous.rootNodes
    const prevNotes = Array.isArray(previous) ? s.stickyNotes : previous.stickyNotes
    return {
      history: newHistory,
      future: [{ rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }, ...s.future].slice(0, 30),
      rootNodes: prevNodes,
      stickyNotes: prevNotes
    }
  }),

  redo: () => set(s => {
    if (s.future.length === 0) return {}
    const next = s.future[0]
    const newFuture = s.future.slice(1)
    const nextNodes = Array.isArray(next) ? next : next.rootNodes
    const nextNotes = Array.isArray(next) ? s.stickyNotes : next.stickyNotes
    return {
      history: [...s.history.slice(-29), { rootNodes: s.rootNodes, stickyNotes: s.stickyNotes }],
      future: newFuture,
      rootNodes: nextNodes,
      stickyNotes: nextNotes
    }
  })
}))



export interface DagToTreeOptions {
  onCycleDetected?: (cycleNodes: string[]) => void
}

function flattenTreeNodes(rawNodes: any[]): any[] {
  const result: any[] = []
  const seenObj = new Set<any>()
  const safeList = Array.isArray(rawNodes)
    ? rawNodes
    : (rawNodes && typeof rawNodes === "object" && Array.isArray((rawNodes as any).nodes))
      ? (rawNodes as any).nodes
      : (rawNodes && typeof rawNodes === "object" && Array.isArray((rawNodes as any).rootNodes))
        ? (rawNodes as any).rootNodes
        : []
  const stack = [...safeList]
  while (stack.length > 0) {
    const curr = stack.shift()
    if (!curr || typeof curr !== "object") continue
    if (seenObj.has(curr)) continue
    seenObj.add(curr)
    if (curr.id !== undefined && curr.id !== null) {
      result.push(curr)
    }
    const children = curr.children || curr.data?.children || curr.config?.children
    if (children) {
      if (Array.isArray(children)) {
        children.forEach(c => { if (c && typeof c === "object") stack.push(c) })
      } else if (typeof children === "object") {
        Object.values(children).forEach(val => {
          if (Array.isArray(val)) {
            val.forEach(c => { if (c && typeof c === "object") stack.push(c) })
          } else if (val && typeof val === "object") {
            stack.push(val)
          }
        })
      }
    }
    const branches = curr.branches || curr.data?.branches || curr.config?.branches
    if (branches) {
      if (Array.isArray(branches)) {
        branches.forEach(b => {
          if (b && typeof b === "object") {
            const nestedNode = b.node || b.target_node
            if (nestedNode && typeof nestedNode === "object") stack.push(nestedNode)
          }
        })
      }
    }
  }
  return result
}

function extractAllDagEdges(safeNodes: any[], safeEdges: any[]): Array<{ source: string; target: string; handle: string }> {
  const result: Array<{ source: string; target: string; handle: string }> = []
  const seen = new Set<string>()

  function add(srcRaw: any, tgtRaw: any, handle?: string) {
    if (srcRaw === undefined || srcRaw === null || tgtRaw === undefined || tgtRaw === null) return
    const src = String(srcRaw).trim()
    const tgt = String(tgtRaw).trim()
    if (!src || !tgt) return
    const h = handle ? String(handle).trim() : ""
    const key = `${src}->${tgt}#${h}`
    if (seen.has(key)) return
    seen.add(key)
    result.push({ source: src, target: tgt, handle: h })
  }

  // 1. Explicit edges
  for (const e of safeEdges) {
    if (!e || typeof e !== "object") continue
    const rawSrc = e.source !== undefined && e.source !== null ? e.source : e.source_node_id
    const rawTgt = e.target !== undefined && e.target !== null ? e.target : e.target_node_id
    const h = e.sourceHandle || e.source_handle || e.handle || ""
    add(rawSrc, rawTgt, h)
  }

  // 2. Implicit edges from node branching structures
  for (const n of safeNodes) {
    if (!n || typeof n !== "object" || n.id === undefined || n.id === null) continue
    const srcId = String(n.id).trim()
    const nData = (n.data && typeof n.data === "object") ? n.data : {}
    const nConfig = (n.config && typeof n.config === "object") ? n.config : {}

    // a. children (array or object)
    const children = n.children || nData.children || nConfig.children
    if (children) {
      if (Array.isArray(children)) {
        for (const c of children) {
          const tgt = typeof c === "object" && c !== null ? (c.id ?? c.target ?? c.node_id) : c
          add(srcId, tgt)
        }
      } else if (typeof children === "object") {
        for (const [handle, val] of Object.entries(children)) {
          const list = Array.isArray(val) ? val : [val]
          for (const c of list) {
            const tgt = typeof c === "object" && c !== null ? (c.id ?? c.target ?? c.node_id) : c
            add(srcId, tgt, handle)
          }
        }
      }
    }

    // b. branches (array or object)
    const branches = n.branches || nData.branches || nConfig.branches
    if (branches) {
      if (Array.isArray(branches)) {
        for (const b of branches) {
          if (typeof b === "object" && b !== null) {
            const tgt = b.target ?? b.target_node_id ?? b.target_id ?? b.node_id ?? b.id
            const h = b.handle ?? b.label ?? b.branch
            add(srcId, tgt, h)
          } else if (typeof b === "string" || typeof b === "number") {
            add(srcId, b)
          }
        }
      } else if (typeof branches === "object") {
        for (const [handle, val] of Object.entries(branches)) {
          if (typeof val === "object" && val !== null) {
            const tgt = (val as any).target ?? (val as any).target_node_id ?? (val as any).id ?? (val as any).node_id
            add(srcId, tgt, handle)
          } else if (typeof val === "string" || typeof val === "number") {
            add(srcId, val, handle)
          }
        }
      }
    }

    // c. conditional_paths
    const condPaths = n.conditional_paths || nData.conditional_paths || nConfig.conditional_paths
    if (condPaths) {
      if (Array.isArray(condPaths)) {
        for (const cp of condPaths) {
          if (typeof cp === "object" && cp !== null) {
            const tgt = cp.target ?? cp.target_node_id ?? cp.node_id
            const h = cp.condition ?? cp.handle
            add(srcId, tgt, h)
          }
        }
      } else if (typeof condPaths === "object") {
        for (const [handle, val] of Object.entries(condPaths)) {
          add(srcId, val, handle)
        }
      }
    }

    // d. direct pointers
    for (const key of [
      "next_node_id", "on_success", "on_failure", "fallback_node_id",
      "displacement_node_id", "next_node", "target_node_id", "target_id"
    ]) {
      const val = n[key] ?? nData[key] ?? nConfig[key]
      if (val !== undefined && val !== null && (typeof val === "string" || typeof val === "number")) {
        add(srcId, val, key)
      }
    }
  }

  return result
}

export function hasDagCycles(nodes: any[], edges: any[]): boolean {
  if (!nodes) return false
  const safeNodes = flattenTreeNodes(nodes)
  const nodeSet = new Set(safeNodes.map(n => String(n.id)))
  if (nodeSet.size === 0) return false

  const inDegree = new Map<string, number>()
  safeNodes.forEach(n => inDegree.set(String(n.id), 0))

  const adj = new Map<string, string[]>()
  nodeSet.forEach(id => adj.set(id, []))

  const resolvedEdges = Array.isArray(edges) && edges.length > 0
    ? edges
    : (nodes && typeof nodes === "object" && Array.isArray((nodes as any).edges))
      ? (nodes as any).edges
      : []

  const allEdges = extractAllDagEdges(safeNodes, resolvedEdges)
  const seenEdges = new Set<string>()

  for (const e of allEdges) {
    const src = e.source
    const tgt = e.target

    // Layer 2: Immediate self-loop detection
    if (src === tgt && nodeSet.has(src)) return true

    // Layer 1: Ignore dangling edges referencing non-existent nodes
    if (!nodeSet.has(src) || !nodeSet.has(tgt)) continue

    const edgeKey = `${src}->${tgt}`
    if (seenEdges.has(edgeKey)) continue
    seenEdges.add(edgeKey)

    inDegree.set(tgt, (inDegree.get(tgt) || 0) + 1)
    const list = adj.get(src) || []
    list.push(tgt)
    adj.set(src, list)
  }

  const queue: string[] = []
  safeNodes.forEach(n => {
    const id = String(n.id)
    if ((inDegree.get(id) || 0) === 0) queue.push(id)
  })

  let count = 0
  while (queue.length > 0) {
    const u = queue.shift()!
    count++
    for (const v of adj.get(u) || []) {
      const newDeg = (inDegree.get(v) || 0) - 1
      inDegree.set(v, newDeg)
      if (newDeg === 0) queue.push(v)
    }
  }

  return count !== nodeSet.size
}

export function findDagCyclePath(nodes: any[], edges: any[]): { hasCycle: boolean; cyclePath: string[]; cyclePathStr: string } {
  if (!nodes) {
    return { hasCycle: false, cyclePath: [], cyclePathStr: "" }
  }
  const safeNodes = flattenTreeNodes(nodes)
  const nodeMap = new Map<string, any>()
  safeNodes.forEach(n => nodeMap.set(String(n.id), n))
  const nodeIds = Array.from(nodeMap.keys())
  if (nodeIds.length === 0) {
    return { hasCycle: false, cyclePath: [], cyclePathStr: "" }
  }

  const adj = new Map<string, string[]>()
  nodeIds.forEach(id => adj.set(id, []))
  const seenEdges = new Set<string>()

  function formatNode(id: string): string {
    const node = nodeMap.get(id)
    const label = node?.data?.label || node?.label || id
    return String(label).startsWith("Node ") ? String(label) : `Node ${label}`
  }

  function addEdge(src: string, tgt: string): boolean {
    if (src === tgt && nodeMap.has(src)) {
      return true
    }
    if (!nodeMap.has(src) || !nodeMap.has(tgt)) return false
    const key = `${src}->${tgt}`
    if (seenEdges.has(key)) return false
    seenEdges.add(key)
    const list = adj.get(src) || []
    list.push(tgt)
    adj.set(src, list)
    return false
  }

  const resolvedEdges = Array.isArray(edges) && edges.length > 0
    ? edges
    : (nodes && typeof nodes === "object" && Array.isArray((nodes as any).edges))
      ? (nodes as any).edges
      : []

  const allEdges = extractAllDagEdges(safeNodes, resolvedEdges)
  for (const e of allEdges) {
    if (addEdge(e.source, e.target)) {
      const displayLabel = formatNode(e.source)
      return {
        hasCycle: true,
        cyclePath: [e.source, e.source],
        cyclePathStr: `${displayLabel} -> ${displayLabel}`
      }
    }
  }

  const WHITE = 0, GRAY = 1, BLACK = 2
  const color = new Map<string, number>()
  nodeIds.forEach(id => color.set(id, WHITE))

  for (const startNode of nodeIds) {
    if (color.get(startNode) !== WHITE) continue

    const callStack: Array<[string, number]> = [[startNode, 0]]
    const path: string[] = [startNode]
    color.set(startNode, GRAY)

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]
      const curr = frame[0]
      const nbrIdx = frame[1]
      const neighbors = adj.get(curr) || []

      if (nbrIdx < neighbors.length) {
        const nxt = neighbors[nbrIdx]
        frame[1] += 1

        const nxtColor = color.get(nxt)
        if (nxtColor === GRAY) {
          const startIdx = path.indexOf(nxt)
          const cycle = startIdx >= 0 ? path.slice(startIdx).concat([nxt]) : [curr, nxt]
          const formatted = cycle.map(id => formatNode(id))
          return {
            hasCycle: true,
            cyclePath: cycle,
            cyclePathStr: formatted.join(" -> ")
          }
        } else if (nxtColor === WHITE) {
          color.set(nxt, GRAY)
          path.push(nxt)
          callStack.push([nxt, 0])
        }
      } else {
        color.set(curr, BLACK)
        path.pop()
        callStack.pop()
      }
    }
  }

  return { hasCycle: false, cyclePath: [], cyclePathStr: "" }
}

export function dagToTree(nodes: any[], edges: any[], options?: DagToTreeOptions): SeqTreeNode[] {
  const safeNodes = Array.isArray(nodes) ? nodes.filter(n => n && typeof n === "object" && n.id !== undefined && n.id !== null) : []
  const safeEdges = Array.isArray(edges)
    ? edges
        .filter(e => e && typeof e === "object")
        .map(e => ({
          ...e,
          source: String(e.source !== undefined && e.source !== null ? e.source : (e.source_node_id ?? "")).trim(),
          target: String(e.target !== undefined && e.target !== null ? e.target : (e.target_node_id ?? "")).trim(),
          sourceHandle: e.sourceHandle || e.source_handle || e.handle || "output"
        }))
        .filter(e => e.source && e.target)
    : []

  const nodeMap = new Map<string, any>()
  safeNodes.forEach(n => nodeMap.set(String(n.id), n))

  const childrenMap = new Map<string, Array<{target: string, handle: string}>>()
  safeEdges.forEach(e => {
    const list = childrenMap.get(e.source) || []
    list.push({ target: e.target, handle: e.sourceHandle || "output" })
    childrenMap.set(e.source, list)
  })

  const inDegree = new Map<string, number>()
  safeNodes.forEach(n => inDegree.set(String(n.id), 0))
  safeEdges.forEach(e => {
    if (inDegree.has(e.target)) {
      inDegree.set(e.target, (inDegree.get(e.target) || 0) + 1)
    }
  })

  let detectedCycles = false
  const cycleNodes = new Set<string>()
  const mountedPrimaryNodeIds = new Set<string>()
  let convergentRefCounter = 0

  const HANDLE_ALIAS_CANDIDATES: Record<string, string[]> = {
    accepted: ["accepted", "connected"],
    connected: ["connected", "accepted"],
    yes: ["connected", "accepted"],
    ignored: ["not accepted yet", "pending", "not connected"],
    not_accepted: ["not accepted yet", "pending", "not connected"],
    not_accepted_yet: ["not accepted yet", "pending", "not connected"],
    pending: ["pending", "not accepted yet", "not connected"],
    not_connected: ["not connected", "not accepted yet", "pending"],
    no: ["not connected", "not accepted yet", "pending"],
    replied: ["replied", "positive"],
    not_replied: ["no reply", "timeout", "no reply yet"],
    no_reply: ["no reply", "timeout", "no reply yet"],
  }

  function buildTree(nodeId: string, visited: Set<string>): SeqTreeNode | null {
    if (visited.has(nodeId)) {
      detectedCycles = true
      cycleNodes.add(nodeId)
      return null; // cycle guard
    }

    const n = nodeMap.get(nodeId);
    if (!n) {
      return null;
    }

    // Convergent diamond target already mounted elsewhere in tree: emit unique-ID reference leaf
    // so UI keys/edits/deletes don't collide while treeToDag reconstructs the incoming edge losslessly.
    if (mountedPrimaryNodeIds.has(nodeId)) {
      convergentRefCounter += 1;
      return {
        id: `${n.id}__ref_${convergentRefCounter}`,
        type: n.type,
        data: {
          ...(n.data || {}),
          ...(n.position ? { _position: n.position } : {}),
          _convergentTargetId: n.id,
          _isConvergentRef: true,
        },
        children: {},
      };
    }

    mountedPrimaryNodeIds.add(nodeId);
    visited.add(nodeId);

    const def = (HR_NODE_DEFS as any)?.[n.type];
    const outputs = (n.data?.outputs as string[] | undefined) || (def?.outputs as string[] | undefined);
    const labels = outputs && outputs.length > 0 ? outputs : (n.type === "sequence_end" ? [] : ["then"]);
    const children: Record<string, SeqTreeNode[]> = {};
    labels.forEach(label => {
      children[label] = [];
    });

    const targets = childrenMap.get(nodeId) || [];
    targets.forEach(t => {
      let targetHandle = t.handle;
      // Normalization: handle mismatch between "output", "then", synonyms, and defined labels
      if (!children[targetHandle]) {
        const lowerHandle = (targetHandle || "").trim().toLowerCase();
        const matchingLabel = labels.find(l => l.toLowerCase() === lowerHandle);
        if (matchingLabel) {
          targetHandle = matchingLabel;
        } else if (labels.length === 1) {
          targetHandle = labels[0];
        } else if (targetHandle === "output" && children["then"]) {
          targetHandle = "then";
        } else if (targetHandle === "then" && children["output"]) {
          targetHandle = "output";
        } else {
          const aliasKey = lowerHandle.replace(/[\s-]+/g, "_");
          const candidates = HANDLE_ALIAS_CANDIDATES[aliasKey] || [];
          const matchedAlias = candidates
            .map(c => labels.find(l => l.toLowerCase() === c))
            .find(Boolean);
          if (matchedAlias) {
            targetHandle = matchedAlias;
          } else if (
            children[labels[0]] &&
            (!lowerHandle || lowerHandle === "then" || lowerHandle === "output" || lowerHandle === "default")
          ) {
            // Only generic/unlabeled edges default to the primary branch; never force named mismatched handles like "ignored" into "Accepted".
            targetHandle = labels[0];
          }
        }
      }
      if (!children[targetHandle]) children[targetHandle] = [];
      const childNode = buildTree(t.target, visited);
      if (childNode) {
        children[targetHandle].push(childNode);
      }
    });

    visited.delete(nodeId);

    return {
      id: n.id,
      type: n.type,
      data: {
        ...(n.data || {}),
        ...(n.position ? { _position: n.position } : {}),
      },
      children
    };
  }

  // Find nodes with inDegree 0
  let rootIds = safeNodes.filter(n => (inDegree.get(n.id) || 0) === 0).map(n => n.id);

  // Paranoia Layer 1 & 2 (UI-04): If graph has a cycle such that every node has inDegree > 0,
  // do NOT wipe out the entire sequence! Pick the most likely entry node (e.g. trigger node,
  // or node with lowest inDegree, or nodes[0]).
  if (rootIds.length === 0 && safeNodes.length > 0) {
    detectedCycles = true
    const triggerNode = safeNodes.find(n => n.type === "trigger" || n.type === "sequence_start");
    if (triggerNode) {
      rootIds = [triggerNode.id];
    } else {
      let minNode = safeNodes[0];
      let minIn = inDegree.get(minNode.id) ?? 999;
      for (const n of safeNodes) {
        const d = inDegree.get(n.id) ?? 0;
        if (d < minIn) {
          minIn = d;
          minNode = n;
        }
      }
      rootIds = [minNode.id];
    }
  }

  const roots: SeqTreeNode[] = [];
  const processedNodeIds = new Set<string>();

  rootIds.forEach(id => {
    const root = buildTree(id, new Set<string>());
    if (root) {
      roots.push(root);
      const markVisited = (node: SeqTreeNode) => {
        processedNodeIds.add(node.id);
        Object.values(node.children || {}).forEach(branch => branch.forEach(markVisited));
      };
      markVisited(root);
    }
  });

  // Layer 1 Environmental Paranoia: If any disconnected nodes or unattached island nodes remain,
  // recover them as roots instead of silently dropping them!
  safeNodes.forEach(n => {
    if (!processedNodeIds.has(n.id)) {
      const recovered = buildTree(n.id, new Set<string>());
      if (recovered) {
        roots.push(recovered);
        const markVisited = (node: SeqTreeNode) => {
          processedNodeIds.add(node.id);
          Object.values(node.children || {}).forEach(branch => branch.forEach(markVisited));
        };
        markVisited(recovered);
      }
    }
  });

  if (detectedCycles && options?.onCycleDetected) {
    options.onCycleDetected(Array.from(cycleNodes));
  }

  return roots;
}

export function treeToDag(roots: SeqTreeNode[]): { nodes: any[], edges: any[] } {
  const safeRoots = Array.isArray(roots) ? roots.filter(r => r && typeof r === "object" && r.id) : []
  const nodes: any[] = []
  const edges: any[] = []
  const visited = new Set<string>()
  const seenEdges = new Set<string>()

  function traverse(node: SeqTreeNode, depth = 0) {
    if (!node || !node.id || depth > 250) return
    // Convergent reference leaves point back to an already-mounted primary node via parent edge; do not duplicate node
    if (node.data?._convergentTargetId) return
    if (visited.has(node.id)) return
    visited.add(node.id)

    const { _position, _convergentTargetId, _isConvergentRef, ...cleanData } = { ...(node.data || {}) }
    const def = (HR_NODE_DEFS as any)?.[node.type]
    // Paranoia Layer 0, 1 & 2 (UI-17 & AUDIT-01): Allow valid 0-delay while guarding against null, NaN, negative, Infinity, and 24-day empty string fallback
    if ("delay_hours" in cleanData || (node.type as string) === "delay" || String(node.type).includes("delay")) {
      const raw = cleanData.delay_hours
      if (raw !== undefined && raw !== null && raw !== "") {
        const num = Number(raw)
        cleanData.delay_hours = (!isNaN(num) && isFinite(num) && num >= 0) ? Math.max(0, Math.ceil(num)) : 24
      } else if ((node.type as string) === "delay" || String(node.type).includes("delay")) {
        cleanData.delay_hours = 24
      }
    }
    if ("delay_days" in cleanData) {
      const raw = cleanData.delay_days
      if (raw !== undefined && raw !== null && raw !== "") {
        const num = Number(raw)
        cleanData.delay_days = (!isNaN(num) && isFinite(num) && num >= 0) ? Math.max(0, Math.ceil(num)) : 1
      }
    }
    if ("delay_minutes" in cleanData) {
      const raw = cleanData.delay_minutes
      if (raw !== undefined && raw !== null && raw !== "") {
        const num = Number(raw)
        cleanData.delay_minutes = (!isNaN(num) && isFinite(num) && num >= 0) ? Math.max(0, Math.ceil(num)) : 15
      }
    }
    if ("delay" in cleanData) {
      const raw = cleanData.delay
      const fallbackDelay = cleanData.delayDays ?? cleanData.delay_days ?? def?.delayDefault ?? 0
      if (raw !== undefined && raw !== null && raw !== "") {
        const num = Number(raw)
        cleanData.delay = (!isNaN(num) && isFinite(num) && num >= 0) ? Math.max(0, Math.ceil(num)) : fallbackDelay
      } else {
        cleanData.delay = fallbackDelay
      }
    }

    const preservedPos = (node as any).position && typeof (node as any).position.x === "number" && typeof (node as any).position.y === "number"
      ? (node as any).position
      : (_position && typeof _position.x === "number" && typeof _position.y === "number" ? _position : { x: 0, y: 0 })

    nodes.push({
      id: node.id,
      type: node.type,
      data: cleanData,
      position: preservedPos
    })

    for (const [handle, children] of Object.entries(node.children || {})) {
      if (!Array.isArray(children)) continue
      for (const child of children) {
        if (!child || !child.id) continue
        const targetId = child.data?._convergentTargetId || child.id
        const edgeSig = `${node.id}::${handle}::${targetId}`
        if (!seenEdges.has(edgeSig)) {
          seenEdges.add(edgeSig)
          edges.push({
            id: `e-${node.id}-${targetId}`,
            source: node.id,
            sourceHandle: handle,
            target: targetId
          })
        }
        traverse(child, depth + 1)
      }
    }
  }

  safeRoots.forEach(r => traverse(r))
  return { nodes, edges }
}


import { saveDraftFromTreeStore } from "./eiCampaignDraftUtils"

// LAYER 0 + LAYER 1: Paranoia - Draft Autosave Helper with Environmental Failure Protection (QuotaExceeded)
export function saveDraftToLocalStorage(
  state: EITreeStore,
  campaignId?: string | null,
  workspaceId?: string | null
): boolean {
  return saveDraftFromTreeStore(state, campaignId, workspaceId)
}

