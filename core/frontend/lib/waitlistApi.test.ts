import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { extractCompanyFromEmail, isBusinessEmail, submitWaitlistSignup } from "./waitlistApi"

describe("waitlistApi regression guards", () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    globalThis.fetch = originalFetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it("extractCompanyFromEmail handles standard and multi-part TLDs accurately", () => {
    expect(extractCompanyFromEmail("alice@acme.com")).toBe("Acme")
    expect(extractCompanyFromEmail("alice@acme.co.uk")).toBe("Acme")
    expect(extractCompanyFromEmail("alice@growth.com.au")).toBe("Growth")
    expect(extractCompanyFromEmail("alice@builder.co.in")).toBe("Builder")
    expect(extractCompanyFromEmail("bob@gmail.com")).toBeNull()
    expect(isBusinessEmail("alice@acme.co.uk")).toBe(true)
    expect(isBusinessEmail("bob@gmail.com")).toBe(false)
  })

  it("surfaces real backend 400 validation errors instead of swallowing them", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ detail: "Disposable email domain blocked" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch

    await expect(
      submitWaitlistSignup({
        email: "spam@tempmail.test",
        full_name: "Test User",
      })
    ).rejects.toThrow("Disposable email domain blocked")
  })

  it("fails closed instead of silently pretending to succeed in localStorage when backend & Supabase fail", async () => {
    globalThis.fetch = (async () =>
      new Response("Not Found", {
        status: 404,
        headers: { "Content-Type": "text/plain" },
      })) as unknown as typeof fetch

    await expect(
      submitWaitlistSignup({
        email: "real@acme.io",
        full_name: "Real User",
      })
    ).rejects.toThrow()
  })
})
