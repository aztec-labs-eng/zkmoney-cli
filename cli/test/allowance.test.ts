import { describe, expect, it } from "vitest"
import {
  allowanceFields,
  allowanceLeft,
  refillLine,
  type Allowance,
} from "../src/runtime/allowance.ts"

const base: Allowance = {
  state: { kind: "available", available: 97, renews: true },
  left: 97,
  subscribed: true,
  maxTx: 100,
  refillPeriod: 86_400,
  refilledAt: 1_765_000_000,
}

describe("allowance", () => {
  it("prints what is left, the most per window, the subscription and the refill", () => {
    const rows = Object.fromEntries(allowanceFields(base))
    expect(rows["Sponsored uses"]).toBe("97 sponsored transactions left in this window")
    expect(rows["Most per window"]).toBe("100")
    expect(rows["Subscribed"]).toBe("yes")
    expect(rows["Refills"]).toMatch(
      /^back to 100, every 1 day; once the uses run out, the first sponsored transaction after /,
    )
  })

  it("names an account not yet subscribed as opening the allowance on its first sponsored transaction", () => {
    const fresh: Allowance = {
      state: { kind: "not-subscribed", maxTx: 100, renews: true },
      left: 100,
      subscribed: false,
      maxTx: 100,
      refillPeriod: 86_400,
    }
    const rows = Object.fromEntries(allowanceFields(fresh))
    expect(rows["Sponsored uses"]).toBe("100, opens on the first sponsored transaction")
    expect(rows["Subscribed"]).toBe("not yet")
    expect(rows["Refills"]).toBe("back to 100, every 1 day")
  })

  it("says a rail that never refills never does", () => {
    expect(refillLine({ ...base, refillPeriod: 0 })).toMatch(/^never/)
    expect(allowanceLeft({ kind: "does-not-renew" })).toBe(0)
    expect(allowanceLeft({ kind: "renewal-unknown", maxTx: 100 })).toBeUndefined()
  })
})
