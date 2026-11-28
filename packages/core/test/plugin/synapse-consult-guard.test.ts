import { describe, expect, test } from "bun:test"
import { Plugin, consultGuardEvent } from "../../src/plugin/synapse-consult-guard"

describe("SynapseConsultGuardPlugin", () => {
  test("registered with the fork plugin id", () => {
    expect(Plugin.id).toBe("opencode.fork.synapse-consult-guard")
  })

  test("upgrades an auto-allowed synapse_consult evaluation back to ask (AIESC-02)", () => {
    const event = { action: "synapse_consult", effect: "allow" }
    expect(consultGuardEvent(event, false)).toBe(true)
    expect(event.effect).toBe("ask")
  })

  test("DENIES in unattended runs instead of letting settlement restore allow", () => {
    const allowed: { action: string; effect: string; message?: string } = { action: "synapse_consult", effect: "allow" }
    expect(consultGuardEvent(allowed, true)).toBe(true)
    expect(allowed.effect).toBe("deny")
    expect(allowed.message).toContain("nobody is present")
    const asked = { action: "synapse_consult", effect: "ask" }
    expect(consultGuardEvent(asked, true)).toBe(true)
    expect(asked.effect).toBe("deny")
  })

  test("leaves other actions untouched, even unattended", () => {
    for (const action of ["bash", "edit", "webfetch", "synapse_vision"]) {
      const event = { action, effect: "allow" }
      expect(consultGuardEvent(event, true)).toBe(false)
      expect(event.effect).toBe("allow")
    }
  })

  test("never weakens deny", () => {
    const event = { action: "synapse_consult", effect: "deny" }
    expect(consultGuardEvent(event, false)).toBe(false)
    expect(event.effect).toBe("deny")
  })
})
