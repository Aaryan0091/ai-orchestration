import { describe, expect, test } from "bun:test"
import type { TaskRun } from "../src/execution.ts"
import type { GuidedWorkflow } from "../src/guided-rpc.ts"
import { createWorkflowHistory } from "../src/workflow-history.ts"

const directory = "/history-project"
const sessionID = "chat-a"

function workflow(id = "guided-one"): GuidedWorkflow {
  return {
    id,
    draftID: "draft-one",
    title: "Inspect project",
    directory,
    sessionID,
    state: "completed",
    steps: [
      {
        id: "inspect",
        task: "Return REPORT_OK without tools",
        agent: "explorer",
        difficulty: "easy",
        tier: "small",
        dependsOn: [],
        model: "provider/small",
        state: "completed",
        runID: "guided-run-public",
        summary: "REPORT_OK",
        verificationResult: {
          status: "passed",
          source: "local-summary-equality",
          diagnostic: "Exact summary matched.",
        },
      },
    ],
  }
}

function run(): TaskRun {
  return {
    id: "engine-private-id",
    state: "completed",
    plan: {
      id: "plan-private-id",
      task: "PRIVATE ORIGINAL PROMPT MUST NOT BE STORED",
      agent: "explorer",
      tier: "small",
      assessment: { difficulty: "easy", reason: "fixture", capabilities: ["text"] },
      models: [{ providerID: "provider", id: "small" }],
      options: {},
      createdAt: 1,
    },
    attempts: [
      {
        model: { providerID: "provider", id: "small" },
        sessionID: "child-a",
        outcome: { ok: true, text: "RAW PROVIDER OUTPUT MUST NOT BE STORED" },
      },
    ],
    result: "RAW RESULT MUST NOT BE STORED",
    specialistReport: {
      version: 1,
      summary: "REPORT_OK",
      findings: ["A bounded finding"],
      evidence: [],
      checks: [{ check: "completion", status: "passed", details: "self-reported" }],
      limitations: ["No tool use"],
    },
  }
}

function fixture(initial?: unknown) {
  let stored = initial === undefined ? undefined : structuredClone(initial)
  let time = 1_000_000_000
  let readFailure = false
  let writeFailure = false
  let scope = directory
  let metadata: Promise<void> = Promise.resolve()
  const writes: unknown[] = []
  const reads: string[] = []
  const host = {
    directory,
    now: () => time,
    read: async () => {
      if (readFailure) throw new Error("API key secret must never be surfaced")
      return structuredClone(stored)
    },
    write: async (value: unknown) => {
      if (writeFailure) throw new Error("Bearer sensitive storage error")
      writes.push(structuredClone(value))
      stored = structuredClone(value)
    },
    session: async (id: string) => {
      reads.push(id)
      if (id !== sessionID && id !== "chat-b") await metadata
      return {
        location: { directory: scope },
        ...(id === "child-a" ? { outcome: "succeeded" } : {}),
      }
    },
    changed: async () => {},
  }
  const api = createWorkflowHistory(host)
  return {
    api,
    host,
    writes,
    reads,
    stored: () => structuredClone(stored),
    time(value: number) {
      time = value
    },
    failRead(value: boolean) {
      readFailure = value
    },
    failWrite(value: boolean) {
      writeFailure = value
    },
    scope(value: string) {
      scope = value
    },
    metadata(value: Promise<void>) {
      metadata = value
    },
    enable: () => api.settings({ sessionID, enabled: true, retentionDays: 30 }),
    record: (value = workflow(), task = run()) =>
      api.record({ workflow: value, runs: [{ stepID: "inspect", run: task }] }),
  }
}

describe("opt-in read-only workflow history", () => {
  test("defaults off and saves only allowlisted snapshots after explicit enable", async () => {
    const f = fixture()
    await f.record()
    expect(f.writes).toHaveLength(0)
    expect((await f.api.state({ sessionID })).enabled).toBe(false)
    await f.enable()
    await f.record()
    const state = await f.api.state({ sessionID })
    expect(state.entries).toHaveLength(1)
    expect(state.entries[0]?.steps[0]?.sessions[0]).toEqual({
      sessionID: "child-a",
      model: "provider/small",
      availability: "available",
      outcome: "succeeded",
    })
    expect(state.entries[0]?.steps[0]?.report?.summary).toBe("REPORT_OK")
    const serialized = JSON.stringify(f.stored())
    expect(serialized).not.toContain("PRIVATE ORIGINAL PROMPT")
    expect(serialized).not.toContain("RAW PROVIDER OUTPUT")
    expect(serialized).not.toContain("RAW RESULT")
    expect(serialized).not.toContain("engine-private-id")
    expect(serialized).not.toContain("draft-one")
  })

  test("records command outcome metadata without command text or executable tickets", async () => {
    const f = fixture()
    await f.enable()
    const value = workflow()
    value.steps[0]!.verification = {
      command: "secret-command --password=private",
      summaryEquals: "private expected text",
    }
    value.steps[0]!.commandResult = {
      status: "passed",
      source: "native-shell",
      command: value.steps[0]!.verification!.command!,
      ticketID: "command-private-ticket",
      shellID: "shell-a",
      exitCode: 0,
      diagnostic: "private command output",
    }
    await f.record(value)
    const serialized = JSON.stringify(f.stored())
    expect(serialized).not.toContain("secret-command")
    expect(serialized).not.toContain("private expected")
    expect(serialized).not.toContain("command-private-ticket")
    expect((await f.api.state({ sessionID })).entries[0]?.steps[0]?.command).toEqual({
      status: "passed",
      shellID: "shell-a",
      exitCode: 0,
    })
  })

  test("recovery marks active records uncertain even when native session succeeded", async () => {
    const f = fixture()
    await f.enable()
    const value = workflow()
    value.state = "running"
    value.steps[0]!.state = "running"
    value.steps[0]!.commandResult = {
      status: "running",
      source: "native-shell",
      command: "true",
      ticketID: "private-ticket",
      shellID: "shell-a",
      diagnostic: "running",
    }
    await f.record(value)
    const restored = createWorkflowHistory(f.host)
    await restored.initialize()
    const state = await restored.state({ sessionID })
    expect(state.entries[0]?.recovered).toBe(true)
    expect(state.entries[0]?.state).toBe("interrupted")
    expect(state.entries[0]?.steps[0]?.state).toBe("interrupted")
    expect(state.entries[0]?.steps[0]?.verificationStatus).toBe("unverified")
    expect(state.entries[0]?.steps[0]?.command?.status).toBe("unverified")
    expect(state.entries[0]?.steps[0]?.sessions[0]?.outcome).toBe("succeeded")
    expect(Object.keys(restored)).not.toContain("approve")
    expect(Object.keys(restored)).not.toContain("resume")
  })

  test("scopes reads and deletions to the original chat/project", async () => {
    const f = fixture()
    await f.enable()
    await f.record()
    expect((await f.api.state({ sessionID: "chat-b" })).entries).toEqual([])
    await expect(f.api.remove({ sessionID: "chat-b", id: "guided-one" })).rejects.toThrow(
      "not available in this chat",
    )
    f.scope("/other-project")
    await expect(f.api.state({ sessionID })).rejects.toThrow("belongs to this project")
  })

  test("remove and clear tombstone entries against late observer updates", async () => {
    const f = fixture()
    await f.enable()
    await f.record()
    await f.api.remove({ sessionID, id: "guided-one" })
    await f.record()
    expect((await f.api.state({ sessionID })).entries).toEqual([])
    await f.record(workflow("guided-two"))
    await f.api.clear({ sessionID })
    await f.record(workflow("guided-two"))
    expect((await f.api.state({ sessionID })).entries).toEqual([])
  })

  test("unchanged polls neither write nor extend retention; expiry cannot resurrect", async () => {
    const f = fixture()
    await f.enable()
    await f.record()
    const before = f.writes.length
    const recorded = (await f.api.state({ sessionID })).entries[0]!
    f.time(recorded.updatedAt + 1000)
    await f.record()
    expect(f.writes).toHaveLength(before)
    expect((await f.api.state({ sessionID })).entries[0]?.updatedAt).toBe(recorded.updatedAt)
    f.time(recorded.updatedAt + 31 * 86_400_000)
    expect((await f.api.state({ sessionID })).entries).toEqual([])
    await f.record()
    expect((await f.api.state({ sessionID })).entries).toEqual([])
  })

  test("keeps malformed or future storage untouched until explicit project reset", async () => {
    const original = { version: 99, directory, private: "keep this unknown data" }
    const f = fixture(original)
    const state = await f.api.state({ sessionID })
    expect(state.storageStatus).toBe("corrupt")
    expect(state.entries).toEqual([])
    expect(f.writes).toHaveLength(0)
    await expect(f.enable()).rejects.toThrow("unsupported or invalid format")
    await expect(f.api.reset({ sessionID })).rejects.toThrow("Invalid workflow history request")
    expect(f.stored()).toEqual(original)
    const reset = await f.api.reset({ sessionID, confirm: true })
    expect(reset.storageStatus).toBe("ready")
    expect(reset.enabled).toBe(false)
    expect(reset.entries).toEqual([])
  })

  test("storage failures expose fixed warnings without failing execution recording", async () => {
    const f = fixture()
    await f.enable()
    f.failWrite(true)
    await f.record()
    f.failRead(true)
    const state = await f.api.state({ sessionID })
    expect(state.storageStatus).toBe("unavailable")
    expect(state.warning).toContain("not confirmed saved")
    expect(state.warning).not.toContain("sensitive")
    expect(state.warning).not.toContain("API key")
  })

  test("failed opt-out remains paused after a successful reread until explicit enable", async () => {
    const f = fixture()
    await f.enable()
    f.failWrite(true)
    expect((await f.api.settings({ sessionID, enabled: false, retentionDays: 30 })).enabled).toBe(
      false,
    )
    f.failWrite(false)
    const reread = await f.api.state({ sessionID })
    expect(reread.enabled).toBe(false)
    expect(reread.warning).toContain("write was not confirmed")
    await f.record()
    expect((await f.api.state({ sessionID })).entries).toEqual([])
    await f.enable()
    await f.record()
    expect((await f.api.state({ sessionID })).entries).toHaveLength(1)
  })

  test("an older held enable cannot release a newer disable or reset pause", async () => {
    for (const action of ["disable", "reset"] as const) {
      const f = fixture()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const newerScopeReturned = Promise.withResolvers<void>()
      let writes = 0
      let scopeReads = 0
      let failLater = true
      const api = createWorkflowHistory({
        ...f.host,
        session: async (id) => {
          const scope = await f.host.session(id)
          if (++scopeReads === 2) newerScopeReturned.resolve()
          return scope
        },
        write: async (value) => {
          writes++
          if (writes === 1) {
            entered.resolve()
            await release.promise
          } else if (failLater) throw new Error("Later settings write failed")
          await f.host.write(value)
        },
      })
      const older = api.settings({ sessionID, enabled: true, retentionDays: 30 })
      await entered.promise
      const newer =
        action === "disable"
          ? api.settings({ sessionID, enabled: false, retentionDays: 30 })
          : api.reset({ sessionID, confirm: true })
      // The held write is released only after the newer native scope read returns.
      // Its host-write await then lets the validated newer intent precede save completion.
      await newerScopeReturned.promise
      release.resolve()
      await older
      expect((await newer).enabled).toBe(false)
      expect((await api.state({ sessionID })).enabled).toBe(false)
      const before = writes
      await api.record({ workflow: workflow(), runs: [] })
      expect(writes).toBe(before)
      expect((await api.state({ sessionID })).entries).toEqual([])
      failLater = false
      expect((await api.settings({ sessionID, enabled: true, retentionDays: 30 })).enabled).toBe(
        true,
      )
      await api.record({ workflow: workflow("after-explicit-enable"), runs: [] })
      expect((await api.state({ sessionID })).entries).toHaveLength(1)
    }
  })

  test("an older delayed scope check cannot write over a newer validated opt-out", async () => {
    const f = fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let scopes = 0
    const api = createWorkflowHistory({
      ...f.host,
      session: async (id) => {
        if (++scopes === 1) {
          entered.resolve()
          await release.promise
        }
        return f.host.session(id)
      },
    })
    const older = api.settings({ sessionID, enabled: true, retentionDays: 30 })
    await entered.promise
    expect((await api.settings({ sessionID, enabled: false, retentionDays: 30 })).enabled).toBe(
      false,
    )
    const before = f.writes.length
    release.resolve()
    expect((await older).enabled).toBe(false)
    expect(f.writes).toHaveLength(before)
    await api.record({ workflow: workflow(), runs: [] })
    expect((await api.state({ sessionID })).entries).toEqual([])
  })

  test("a later cross-project invalid intent does not suppress a valid earlier settings request", async () => {
    const f = fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let scopes = 0
    const api = createWorkflowHistory({
      ...f.host,
      session: async (id) => {
        if (++scopes === 1) {
          entered.resolve()
          await release.promise
          return f.host.session(id)
        }
        return { location: { directory: "/foreign-project" } }
      },
    })
    const valid = api.settings({ sessionID, enabled: true, retentionDays: 30 })
    await entered.promise
    await expect(
      api.settings({ sessionID: "foreign-chat", enabled: false, retentionDays: 30 }),
    ).rejects.toThrow("belongs to this project")
    release.resolve()
    expect((await valid).enabled).toBe(true)
  })

  test("twelve Unicode-heavy reports fit the entry budget without disabling future history", async () => {
    const f = fixture()
    await f.enable()
    const value = workflow("unicode-reports")
    value.title = "界".repeat(120)
    const template = value.steps[0]!
    value.steps = Array.from({ length: 12 }, (_, index) => ({
      ...structuredClone(template),
      id: `step-${index}`,
      task: "界".repeat(1000),
      summary: "界".repeat(8000),
      verificationResult: { ...template.verificationResult!, status: "failed" },
      runID: `guided-run-${index}`,
    }))
    const runs = value.steps.map((step, index) => {
      const task = run()
      task.attempts[0]!.sessionID = `unicode-child-${index}`
      task.specialistReport = {
        version: 1,
        summary: "界".repeat(8000),
        findings: Array(20).fill("界".repeat(4000)),
        evidence: Array(20).fill("界".repeat(4000)),
        limitations: Array(20).fill("界".repeat(4000)),
        checks: Array.from({ length: 20 }, () => ({
          check: "界".repeat(4000),
          status: "failed" as const,
          details: "界".repeat(4000),
        })),
      }
      return { stepID: step.id, run: task }
    })
    await f.api.record({ workflow: value, runs })
    const state = await f.api.state({ sessionID })
    const entry = state.entries.find((item) => item.id === value.id)!
    expect(state.storageStatus).toBe("ready")
    expect(entry.steps).toHaveLength(12)
    expect(new TextEncoder().encode(JSON.stringify(entry)).byteLength).toBeLessThanOrEqual(200_000)
    for (const [index, step] of entry.steps.entries()) {
      expect(step.runID).toBe(`guided-run-${index}`)
      expect(step.model).toBe("provider/small")
      expect(step.verificationStatus).toBe("failed")
      expect(step.sessions[0]?.sessionID).toBe(`unicode-child-${index}`)
      expect(step.report?.limitations).toContain(
        "History copy truncated to fit its storage budget. Omitted text is not a new verification result.",
      )
      expect(step.report?.checks.every((check) => check.status === "failed")).toBe(true)
    }
    await f.record(workflow("later-normal-record"))
    const later = await f.api.state({ sessionID })
    expect(later.storageStatus).toBe("ready")
    expect(later.entries.some((item) => item.id === "later-normal-record")).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(f.stored())).byteLength).toBeLessThanOrEqual(
      1_000_000,
    )
  })

  test("expired references rotate fairly even when the earliest sessions have no outcome", async () => {
    const f = fixture()
    await f.enable()
    const value = workflow()
    const task = run()
    task.attempts = Array.from({ length: 9 }, (_, index) => ({
      model: { providerID: "provider", id: "small" },
      sessionID: `no-outcome-${index}`,
    }))
    await f.record(value, task)
    for (let refresh = 0; refresh < 3; refresh++) {
      f.time(1_000_000_000 + refresh * 11_000)
      const before = f.reads.length
      const state = await f.api.state({ sessionID })
      expect(f.reads.slice(before).filter((id) => id.startsWith("no-outcome-"))).toHaveLength(4)
      expect(state.entries[0]?.steps[0]?.state).toBe("completed")
    }
    for (let index = 0; index < 9; index++) expect(f.reads).toContain(`no-outcome-${index}`)
  })

  test("an impossible essential-metadata budget withholds only that snapshot", async () => {
    const f = fixture()
    await f.enable()
    await f.record(workflow("already-saved"))
    const value = workflow("essential-metadata-overflow")
    const template = value.steps[0]!
    value.steps = Array.from({ length: 12 }, (_, index) => ({
      ...structuredClone(template),
      id: `large-step-${index}`,
      runID: `guided-run-large-${index}`,
    }))
    const runs = value.steps.map((step, index) => {
      const task = run()
      task.attempts = Array.from({ length: 16 }, (_, attempt) => ({
        model: { providerID: "provider", id: "界".repeat(490) },
        sessionID: `child-${index}-${attempt}-${"x".repeat(170)}`,
      }))
      return { stepID: step.id, run: task }
    })
    const before = f.writes.length
    await f.api.record({ workflow: value, runs })
    const state = await f.api.state({ sessionID })
    expect(state.storageStatus).toBe("ready")
    expect(state.enabled).toBe(true)
    expect(state.warning).toContain("could not fit its storage budget")
    expect(state.warning).toContain("It was not saved")
    expect(state.entries.map((entry) => entry.id)).toEqual(["already-saved"])
    expect(f.writes).toHaveLength(before)
    expect(JSON.stringify(f.stored())).not.toContain(value.id)
    await f.record(workflow("after-oversized-record"))
    const later = await f.api.state({ sessionID })
    expect(later.storageStatus).toBe("ready")
    expect(later.warning).toBeUndefined()
    expect(later.entries.some((entry) => entry.id === "after-oversized-record")).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(f.stored())).byteLength).toBeLessThanOrEqual(
      1_000_000,
    )
  })

  test("failed deletion still prevents in-process observer resurrection", async () => {
    const f = fixture()
    await f.enable()
    await f.record()
    f.failWrite(true)
    const removed = await f.api.remove({ sessionID, id: "guided-one" })
    expect(removed.warning).toContain("not confirmed saved")
    expect(removed.entries).toEqual([])
    f.failWrite(false)
    await f.record()
    expect((await f.api.state({ sessionID })).entries).toEqual([])
  })

  test("flush includes a record waiting for initial storage load", async () => {
    const f = fixture()
    await f.enable()
    const gate = Promise.withResolvers<void>()
    const api = createWorkflowHistory({
      ...f.host,
      read: async () => {
        await gate.promise
        return f.stored()
      },
    })
    void api.record({ workflow: workflow(), runs: [] })
    let flushed = false
    const flushing = api.flush().then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(flushed).toBe(false)
    gate.resolve()
    await flushing
    expect((await api.state({ sessionID })).entries).toHaveLength(1)
  })

  test("capacity eviction is bounded and does not resurrect an evicted observer", async () => {
    const f = fixture()
    await f.enable()
    for (let index = 0; index < 51; index++) {
      f.time(1_000_000_000 + index)
      await f.record(workflow(`guided-${index}`))
    }
    expect((await f.api.state({ sessionID })).entries).toHaveLength(50)
    await f.record(workflow("guided-0"))
    expect(
      (await f.api.state({ sessionID })).entries.some((entry) => entry.id === "guided-0"),
    ).toBe(false)
    expect(new TextEncoder().encode(JSON.stringify(f.stored())).byteLength).toBeLessThanOrEqual(
      1_000_000,
    )
  })

  test("snapshots caller data before awaiting queued storage", async () => {
    const gate = Promise.withResolvers<void>()
    const f = fixture()
    await f.enable()
    const host = {
      ...f.host,
      read: async () => {
        await gate.promise
        return f.stored()
      },
    }
    const api = createWorkflowHistory(host)
    const value = workflow()
    const recording = api.record({ workflow: value, runs: [] })
    value.title = "MUTATED AFTER OBSERVER CALLBACK"
    value.steps[0]!.summary = "MUTATED SUMMARY"
    gate.resolve()
    await recording
    const state = await api.state({ sessionID })
    expect(state.entries[0]?.title).toBe("Inspect project")
    expect(state.entries[0]?.steps[0]?.summary).toBe("REPORT_OK")
  })

  test("slow metadata reconciliation does not hold the storage write queue", async () => {
    const f = fixture()
    await f.enable()
    await f.record()
    const gate = Promise.withResolvers<void>()
    f.metadata(gate.promise)
    const reading = f.api.state({ sessionID })
    await f.api.flush()
    const updated = workflow()
    updated.title = "Updated while metadata pending"
    await f.record(updated)
    gate.resolve()
    await reading
    expect((await f.api.state({ sessionID })).entries[0]?.title).toBe(updated.title)
  })

  test("redacts obvious credentials but retains bounded self-reported text only", async () => {
    const f = fixture()
    await f.enable()
    const value = workflow()
    value.title = "api_key=very-secret-value"
    const task = run()
    task.specialistReport!.summary = "Bearer abcdefghijklmnopqrstuvwxyz"
    await f.record(value, task)
    const serialized = JSON.stringify(f.stored())
    expect(serialized).toContain("[REDACTED")
    expect(serialized).not.toContain("very-secret-value")
    expect(serialized).not.toContain("abcdefghijklmnopqrstuvwxyz")
  })
})
