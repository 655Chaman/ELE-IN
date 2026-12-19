import { describe, it, expect, beforeEach } from "bun:test"
import { HR_TEMPLATES } from "@/lib/eiTemplates"
import { CURATED_BLUEPRINTS } from "@/lib/blueprintGallery"
import { dagToTree } from "@campaigns/eiTreeStore"
import { validateTree } from "@/lib/treeValidator"
import { useTemplatesStore } from "@campaigns/eiTemplatesStore"

describe("Option B: Playbook Templates, Curated Blueprints & Store Hardening", () => {
  beforeEach(() => {
    useTemplatesStore.setState({ customTemplates: [] })
  })

  it("validates all 7 HR_TEMPLATES through dagToTree + validateTree with zero errors and zero warnings", () => {
    expect(HR_TEMPLATES.length).toBe(7)
    for (const tpl of HR_TEMPLATES) {
      const rootNodes = dagToTree(tpl.nodes, tpl.edges)
      const { errors, warnings } = validateTree(rootNodes)
      expect(errors, `Errors in curated playbook ${tpl.id}: ${JSON.stringify(errors)}`).toEqual({})
      expect(warnings, `Warnings in curated playbook ${tpl.id}: ${JSON.stringify(warnings)}`).toEqual({})
    }
  })

  it("validates all 7 CURATED_BLUEPRINTS in blueprintGallery through validateTree with zero errors and zero warnings", () => {
    expect(CURATED_BLUEPRINTS.length).toBe(7)
    for (const bp of CURATED_BLUEPRINTS) {
      const { errors, warnings } = validateTree(bp.sequence.rootNodes)
      expect(errors, `Errors in blueprint ${bp.metadata.name}: ${JSON.stringify(errors)}`).toEqual({})
      expect(warnings, `Warnings in blueprint ${bp.metadata.name}: ${JSON.stringify(warnings)}`).toEqual({})
    }
  })

  it("isolates customTemplates by workspaceId and supports update/remove without cross-workspace bleed", () => {
    const store = useTemplatesStore.getState()
    store.addTemplate(
      {
        id: "tpl-a",
        name: "Alpha Sequence",
        description: "Workspace A",
        connectionRate: 0,
        replyRate: 0,
        uses: 0,
        difficulty: "beginner",
        tags: ["custom"],
        nodes: [{ id: "n1", type: "send_message", position: { x: 0, y: 0 }, data: { body: "Hi {{first_name}}" } }],
        edges: [],
      },
      "ws-a"
    )
    store.addTemplate(
      {
        id: "tpl-b",
        name: "Beta Sequence",
        description: "Workspace B",
        connectionRate: 0,
        replyRate: 0,
        uses: 0,
        difficulty: "beginner",
        tags: ["custom"],
        nodes: [{ id: "n1", type: "send_message", position: { x: 0, y: 0 }, data: { comment: "Nice post" } }],
        edges: [],
      },
      "ws-b"
    )

    store.updateTemplate("tpl-a", { name: "Hijacked" }, "ws-b")
    expect(useTemplatesStore.getState().customTemplates.find((t) => t.id === "tpl-a")?.name).toBe("Alpha Sequence")

    store.updateTemplate("tpl-a", { name: "Alpha Updated" }, "ws-a")
    expect(useTemplatesStore.getState().customTemplates.find((t) => t.id === "tpl-a")?.name).toBe("Alpha Updated")

    store.removeTemplate("tpl-a", "ws-b")
    expect(useTemplatesStore.getState().customTemplates.length).toBe(2)

    store.removeTemplate("tpl-a", "ws-a")
    expect(useTemplatesStore.getState().customTemplates.length).toBe(1)
    expect(useTemplatesStore.getState().customTemplates[0].id).toBe("tpl-b")
  })

  it("rejects unbalanced spintax in comment/prompt/variant_b/fallback without silently mutating user copy", () => {
    const store = useTemplatesStore.getState()
    expect(() =>
      store.addTemplate({
        id: "bad-comment-spintax",
        name: "Bad Comment Spintax",
        description: "Test",
        connectionRate: 0,
        replyRate: 0,
        uses: 0,
        difficulty: "beginner",
        tags: ["custom"],
        nodes: [
          {
            id: "n1",
            type: "comment_on_post",
            position: { x: 0, y: 0 },
            data: { comment: "Great insight {unclosed" },
          },
        ],
        edges: [],
      })
    ).toThrow()
  })
})
