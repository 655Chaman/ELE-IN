import { describe, expect, it } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import {
  MOTION_REELS,
  MotionVideoFrame,
  MotionShowcaseDeck,
  MotionShowcaseModal,
} from "./MotionShowcasePlayer"

describe("MotionShowcasePlayer", () => {
  it("exposes calibrated reel durations and clean copy without AI hype strings", () => {
    expect(MOTION_REELS.length).toBe(3)
    expect(MOTION_REELS.map((r) => r.duration)).toEqual(["6.5s", "10s", "10s"])

    const serialized = JSON.stringify(MOTION_REELS)
    for (const forbidden of [
      "Orbital Sender Mesh",
      "Harmonic Sender",
      "99.8%",
      "Elesium Lead Hygiene",
      "Auto-halts on positive reply",
    ]) {
      expect(serialized).not.toContain(forbidden)
    }
  })

  it("defers video attachment and uses preload=none until viewport intersection", () => {
    const html = renderToStaticMarkup(<MotionVideoFrame reel={MOTION_REELS[0]} />)
    expect(html).toContain('preload="none"')
    expect(html).toContain(`poster="${MOTION_REELS[0].darkPoster}"`)
    expect(html).not.toContain(`src="${MOTION_REELS[0].darkSrc}"`)
  })

  it("renders W3C APG tablist, tab, and tabpanel accessibility relationships", () => {
    const html = renderToStaticMarkup(<MotionShowcaseDeck defaultReel="orbital" />)
    expect(html).toContain('role="tablist"')
    expect(html).toContain('role="tab"')
    expect(html).toContain('role="tabpanel"')
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('aria-controls=')
    expect(html).toContain('aria-labelledby=')
    expect(html).toContain("Multi-Sender Rotation")
    expect(html).toContain("Per-seat daily caps")
  })

  it("renders MotionShowcaseModal only when open with dialog ARIA attributes and focusable container", () => {
    const closedHtml = renderToStaticMarkup(
      <MotionShowcaseModal isOpen={false} onClose={() => {}} />
    )
    expect(closedHtml).toBe("")

    const openHtml = renderToStaticMarkup(
      <MotionShowcaseModal isOpen onClose={() => {}} initialReel="sanitizer" />
    )
    expect(openHtml).toContain('role="dialog"')
    expect(openHtml).toContain('aria-modal="true"')
    expect(openHtml).toContain('tabindex="-1"')
    expect(openHtml).toContain("Lead List Formatting")
  })
})
