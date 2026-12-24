import { describe, expect, test } from "bun:test"
import type { ExecutionPlan, ExecutionRequest, TaskRun } from "../src/execution.ts"
import { createGuidedWorkflows } from "../src/guided-workflows.ts"
import { type SpecialistReport, validateHandoff } from "../src/handoffs.ts"
import type { WorkflowDraft } from "../src/workflow-rpc.ts"
import type { VerificationSpec } from "../src/verification.ts"
import type { GuidedWorkflow } from "../src/guided-rpc.ts"

const directory = "/guided-workflow-test"
const sessionID = "chat-a"
const draftID = "workflow-draft-a"
const check = "The approved step objective was completed."

function fixture() {
  let time = 100
  let serial = 0
  const draft: WorkflowDraft = {
    id: draftID,
    sessionID,
    directory,
    title: "Validate login",
    createdAt: time,
    expiresAt: time + 10 * 60 * 1000,
    steps: [
      {
        id: "inspect",
        task: "Inspect login",
        agent: "explorer",
        dependsOn: [],
        difficulty: "easy",
        tier: "small",
        model: "provider/one#low",
      },
      {
        id: "plan",
        task: "Plan a fix",
        agent: "planner",
        dependsOn: ["inspect"],
        difficulty: "medium",
        tier: "mid",
        model: "provider/two",
      },
      {
        id: "verify",
        task: "Verify the plan",
        agent: "verifier",
        dependsOn: ["plan"],
        difficulty: "hard",
        tier: "big",
        model: "provider/three",
      },
    ],
  }
  const plans = new Map<string, ExecutionPlan>()
  const runs = new Map<string, TaskRun>()
  const observers = new Set<(run: TaskRun) => void | Promise<void>>()
  const archived: { workflow: GuidedWorkflow; runs: { stepID: string; run: TaskRun }[] }[] = []
  let historyUnavailable = false
  const calls = {
    preview: [] as ExecutionRequest[],
    start: [] as string[],
    discard: [] as string[],
    cancel: [] as string[],
  }
  let location = directory
  let waitForPreview: Promise<void> | undefined
  let rejectPreview = false
  let uncertainCancel = false
  const enteredPreview = Promise.withResolvers<void>()
  const api = createGuidedWorkflows({
    directory,
    now: () => time,
    id: () => `test-${++serial}`,
    session: async () => ({ location: { directory: location } }),
    draft: async () => draft,
    changed: async () => {},
    history: {
      async record(snapshot) {
        if (historyUnavailable) throw new Error("Storage unavailable")
        archived.push(structuredClone(snapshot))
      },
    },
    engine: {
      subscribe(observer) {
        observers.add(observer)
        return () => {
          observers.delete(observer)
        }
      },
      async preview(request) {
        calls.preview.push(structuredClone(request))
        enteredPreview.resolve()
        if (waitForPreview) await waitForPreview
        if (rejectPreview) throw new Error("Provider returned secret-key=hidden")
        const plan: ExecutionPlan = {
          id: `private-engine-${calls.preview.length}`,
          task: request.task,
          agent: request.agent!,
          assessment: {
            difficulty: request.difficulty === "auto" ? "easy" : request.difficulty!,
            reason: "fixture",
            capabilities: ["text"],
          },
          tier: "small",
          models: [request.model!],
          options: request.options!,
          createdAt: time,
          ...(request.handoff ? { handoff: request.handoff } : {}),
        }
        plans.set(plan.id, plan)
        return structuredClone(plan)
      },
      start(planID, approval) {
        expect(approval).toEqual({ approved: true })
        const plan = plans.get(planID)
        if (!plan) throw new Error("Unknown plan")
        plans.delete(planID)
        calls.start.push(planID)
        const run: TaskRun = { id: planID, state: "running", plan, attempts: [] }
        runs.set(run.id, run)
        return structuredClone(run)
      },
      status(runID) {
        const run = runs.get(runID)
        if (!run) throw new Error("Unknown run")
        return structuredClone(run)
      },
      async cancel(runID) {
        calls.cancel.push(runID)
        if (uncertainCancel) throw new Error("Untrusted provider debug trace")
        const run = runs.get(runID)!
        run.state = "cancelled"
        return structuredClone(run)
      },
      discard(planID) {
        calls.discard.push(planID)
        plans.delete(planID)
      },
    },
  })

  async function begin(selectedDraftID = draftID) {
    return (await api.begin({ sessionID, draftID: selectedDraftID })).id
  }
  async function review(
    workflowID: string,
    stepID: string,
    includeDependencySummaries?: boolean,
    verification?: VerificationSpec,
  ) {
    return api.review({ sessionID, workflowID, stepID, includeDependencySummaries, verification })
  }
  async function approve(reviewID: string, signal?: AbortSignal) {
    return api.approve({ sessionID, reviewID }, signal)
  }
  async function state() {
    return (await api.state({ sessionID })).workflows[0]!
  }
  function finish(
    runID: string,
    summary: string,
    status: SpecialistReport["checks"][number]["status"] = "passed",
  ) {
    const run = runs.get(runID)!
    run.state = "completed"
    run.specialistReport = {
      version: 1,
      summary,
      findings: [],
      evidence: [],
      limitations: [],
      checks: [{ check, status, details: "Fixture result" }],
    }
  }
  return {
    api,
    draft,
    begin,
    review,
    approve,
    state,
    finish,
    calls,
    plans,
    runs,
    archived,
    async emitRun(runID: string) {
      await Promise.all(
        [...observers].map((observer) => observer(structuredClone(runs.get(runID)!))),
      )
    },
    failHistory: () => {
      historyUnavailable = true
    },
    move: () => {
      location = "/other-project"
    },
    advance: (ms: number) => {
      time += ms
    },
    holdPreview: (promise: Promise<void>) => {
      waitForPreview = promise
    },
    enteredPreview: enteredPreview.promise,
    rejectPreview: () => {
      rejectPreview = true
    },
    uncertainCancel: (uncertain: boolean) => {
      uncertainCancel = uncertain
    },
  }
}

describe("guided workflows", () => {
  test("history captures child provenance and completion without a state poll", async () => {
    const f = fixture()
    const workflowID = await f.begin()
    const review = await f.review(workflowID, "inspect")
    await f.approve(review.id)
    const engineID = f.calls.start[0]!
    f.runs.get(engineID)!.attempts.push({
      model: { providerID: "provider", id: "one", variant: "low" },
      sessionID: "child-history-only",
    })
    await f.emitRun(engineID)
    expect(f.archived.at(-1)?.runs[0]?.run.attempts[0]?.sessionID).toBe("child-history-only")
    f.finish(engineID, "HISTORY_COMPLETED")
    await f.emitRun(engineID)
    expect(f.archived.at(-1)?.workflow.steps[0]).toMatchObject({
      state: "completed",
      summary: "HISTORY_COMPLETED",
    })
    expect(f.calls.start).toHaveLength(1)
  })

  test("history failures cannot replay execution and disposal captures before clearing live state", async () => {
    const f = fixture()
    const workflowID = await f.begin()
    const review = await f.review(workflowID, "inspect")
    await f.approve(review.id)
    const engineID = f.calls.start[0]!
    f.finish(engineID, "FINAL_HISTORY")
    await f.api.dispose()
    expect(f.archived.at(-1)?.workflow.steps[0]?.summary).toBe("FINAL_HISTORY")
    expect(f.calls.start).toHaveLength(1)

    const unavailable = fixture()
    unavailable.failHistory()
    const id = await unavailable.begin()
    const approval = await unavailable.review(id, "inspect")
    await unavailable.approve(approval.id)
    expect(unavailable.calls.start).toHaveLength(1)
    unavailable.finish(unavailable.calls.start[0]!, "NO_REPLAY")
    await unavailable.emitRun(unavailable.calls.start[0]!)
    expect(unavailable.calls.start).toHaveLength(1)
  })

  test("trusted expected text is frozen in review; local equality passes without model evidence", async () => {
    const f = fixture()
    const id = await f.begin()
    const input = { summaryEquals: "EXPECTED ✅" }
    const review = await f.review(id, "inspect", false, input)
    input.summaryEquals = "INPUT_MUTATION"
    expect(review.verification).toEqual({ summaryEquals: "EXPECTED ✅" })
    review.verification!.summaryEquals = "REPLY_MUTATION"
    expect(f.calls.start).toHaveLength(0)
    await f.approve(review.id)
    expect(f.calls.preview[0]?.handoff?.constraints.join("\n")).toContain("EXPECTED ✅")
    expect(f.calls.preview[0]?.handoff?.constraints.join("\n")).not.toContain("MUTATION")
    f.finish(f.calls.start[0]!, "EXPECTED ✅")
    const state = await f.state()
    expect(state.steps[0]).toMatchObject({
      state: "completed",
      verification: { summaryEquals: "EXPECTED ✅" },
      verificationResult: {
        status: "passed",
        source: "local-summary-equality",
        expectedSummary: "EXPECTED ✅",
        actualSummary: "EXPECTED ✅",
      },
    })
    expect(state.steps[1]?.state).toBe("ready")
    state.steps[0]!.verification!.summaryEquals = "STATE_MUTATION"
    expect((await f.state()).steps[0]?.verification?.summaryEquals).toBe("EXPECTED ✅")
  })

  test("completed execution with failed independent verification blocks all dependents", async () => {
    const f = fixture()
    const id = await f.begin()
    await f.approve((await f.review(id, "inspect", false, { summaryEquals: "OK" })).id)
    f.finish(f.calls.start[0]!, "OK\n")
    const state = await f.state()
    expect(state.state).toBe("stopped")
    expect(state.steps.map((step) => step.state)).toEqual(["completed", "blocked", "blocked"])
    expect(state.steps[0]?.verificationResult).toMatchObject({
      status: "failed",
      source: "local-summary-equality",
      expectedSummary: "OK",
      actualSummary: "OK\n",
    })
    await expect(f.review(id, "plan")).rejects.toThrow("not ready")
    expect(f.calls.start).toHaveLength(1)
    expect((await f.state()).steps[0]?.verificationResult?.status).toBe("failed")
  })

  test("max-length escaped expected text stays within handoff transport limits", async () => {
    const f = fixture()
    const id = await f.begin()
    const summaryEquals = `X${'\n"\\'.repeat(666)}Y`
    expect(summaryEquals.length).toBe(2000)
    await f.approve((await f.review(id, "inspect", false, { summaryEquals })).id)
    const handoff = f.calls.preview[0]!.handoff!
    expect(() => validateHandoff(handoff)).not.toThrow()
    expect(handoff.constraints.at(-1)).toEndWith(summaryEquals)
    f.finish(f.calls.start[0]!, summaryEquals)
    expect((await f.state()).steps[0]?.verificationResult?.status).toBe("passed")
  })

  test("no configured verification remains unverified without changing legacy progression", async () => {
    const f = fixture()
    const id = await f.begin()
    await f.approve((await f.review(id, "inspect")).id)
    f.finish(f.calls.start[0]!, "Agent result")
    const state = await f.state()
    expect(state.steps[0]?.verificationResult).toMatchObject({
      status: "unverified",
      source: "not-configured",
    })
    expect(state.steps[1]?.state).toBe("ready")
  })

  test("malformed verification and approval-time replacement are rejected without dispatch", async () => {
    const f = fixture()
    const id = await f.begin()
    for (const verification of [
      {},
      null,
      { summaryEquals: "" },
      { summaryEquals: "OK", executable: "x" },
    ])
      await expect(
        f.api.review({ sessionID, workflowID: id, stepID: "inspect", verification }),
      ).rejects.toThrow("Verification must contain only")
    const review = await f.review(id, "inspect", false, { summaryEquals: "OK" })
    await expect(
      f.api.approve({ sessionID, reviewID: review.id, verification: { summaryEquals: "BYPASS" } }),
    ).rejects.toThrow("Invalid guided workflow")
    expect(f.calls.start).toHaveLength(0)
  })

  test("frozen command criteria wait for trusted native evidence and never reach the specialist", async () => {
    const f = fixture()
    const id = await f.begin()
    const spec = { command: "bun test", summaryEquals: "OK" }
    await f.approve((await f.review(id, "inspect", false, spec)).id)
    expect(JSON.stringify(f.calls.preview[0]?.handoff)).not.toContain("bun test")
    await expect(
      f.api.commandTarget({ sessionID, workflowID: id, stepID: "inspect" }),
    ).rejects.toThrow()
    f.finish(f.calls.start[0]!, "OK")
    const waiting = await f.state()
    expect(waiting.state).toBe("stopped")
    expect(waiting.steps.map((step) => step.state)).toEqual(["completed", "blocked", "blocked"])
    expect(waiting.steps[0]?.verificationResult?.status).toBe("unverified")
    const target = await f.api.commandTarget({ sessionID, workflowID: id, stepID: "inspect" })
    expect(target).toMatchObject({ command: "bun test", runID: waiting.steps[0]?.runID, directory })
    await expect(
      f.api.commandTarget({ sessionID: "chat-b", workflowID: id, stepID: "inspect" }),
    ).rejects.toThrow("not available")
    await f.api.recordCommandResult(target, {
      status: "running",
      source: "native-shell",
      command: "bun test",
      ticketID: "ticket-1",
      shellID: "shell-1",
      diagnostic: "Native check running",
    })
    expect((await f.state()).steps[1]?.state).toBe("blocked")
    await expect(
      f.api.recordCommandResult(target, {
        status: "passed",
        source: "native-shell",
        command: "bun test",
        ticketID: "ticket-1",
        shellID: "shell-1",
        exitCode: 1,
        diagnostic: "Wrong exit code",
      }),
    ).rejects.toThrow("does not match")
    const passed = {
      status: "passed" as const,
      source: "native-shell" as const,
      command: "bun test",
      ticketID: "ticket-1",
      shellID: "shell-1",
      exitCode: 0,
      diagnostic: "Native command exited with zero",
    }
    await f.api.recordCommandResult(target, passed)
    passed.command = "mutated"
    const state = await f.state()
    expect(state.steps[0]?.commandResult?.command).toBe("bun test")
    expect(state.steps[0]?.verificationResult).toMatchObject({
      status: "passed",
      source: "local-checks",
    })
    expect(state.steps[1]?.state).toBe("ready")
    await expect(
      f.api.recordCommandResult(target, {
        status: "running",
        source: "native-shell",
        command: "bun test",
        ticketID: "ticket-1",
        diagnostic: "Stale poll",
      }),
    ).rejects.toThrow("does not match")
    expect(f.calls.start).toHaveLength(1)
  })

  test("command failure and cancellation block; failed summary or lost report prevents command setup", async () => {
    for (const status of ["failed", "cancelled"] as const) {
      const f = fixture()
      const id = await f.begin()
      await f.approve((await f.review(id, "inspect", false, { command: "bun test" })).id)
      f.finish(f.calls.start[0]!, "Report")
      const target = await f.api.commandTarget({ sessionID, workflowID: id, stepID: "inspect" })
      await f.api.recordCommandResult(target, {
        status,
        source: "native-shell",
        command: "bun test",
        ticketID: "ticket",
        shellID: "shell",
        exitCode: 1,
        diagnostic: "Native command did not pass",
      })
      expect((await f.state()).steps[0]?.state).toBe("completed")
      expect((await f.state()).steps[0]?.verificationResult?.status).toBe("failed")
      expect((await f.state()).steps[1]?.state).toBe("blocked")
      await expect(f.review(id, "plan")).rejects.toThrow("not ready")
    }
    const f = fixture()
    const id = await f.begin()
    await f.approve(
      (await f.review(id, "inspect", false, { command: "bun test", summaryEquals: "OK" })).id,
    )
    f.finish(f.calls.start[0]!, "WRONG")
    await expect(
      f.api.commandTarget({ sessionID, workflowID: id, stepID: "inspect" }),
    ).rejects.toThrow("summary check")
    f.runs.delete(f.calls.start[0]!)
    await expect(
      f.api.commandTarget({ sessionID, workflowID: id, stepID: "inspect" }),
    ).rejects.toThrow("result is unavailable")
  })

  test("dependency equality is rechecked after async preparation, not trusted from cached success", async () => {
    const f = fixture()
    const id = await f.begin()
    await f.approve((await f.review(id, "inspect", false, { summaryEquals: "OK" })).id)
    const firstID = f.calls.start[0]!
    f.finish(firstID, "OK")
    const next = await f.review(id, "plan")
    const gate = Promise.withResolvers<void>()
    f.holdPreview(gate.promise)
    const approval = f.approve(next.id)
    expect((await f.state()).steps[1]?.state).toBe("starting")
    f.finish(firstID, "CHANGED")
    gate.resolve()
    await expect(approval).rejects.toThrow("specialist result is unavailable")
    expect(f.calls.start).toEqual([firstID])
    expect((await f.state()).steps[0]?.verificationResult?.status).toBe("failed")
    expect((await f.state()).state).toBe("stopped")
  })

  test("setup and review are inert; an exact one-time approval starts only the ordered step", async () => {
    const f = fixture()
    const id = await f.begin()
    expect(await f.begin()).toBe(id)
    expect((await f.state()).steps.map((step) => step.state)).toEqual([
      "ready",
      "waiting",
      "waiting",
    ])
    await expect(f.review(id, "plan")).rejects.toThrow("not ready")
    const first = await f.review(id, "inspect")
    expect(first.model).toBe("provider/one#low")
    expect(first.previousResults).toEqual([])
    expect(f.calls.preview).toEqual([])
    expect(f.calls.start).toEqual([])
    expect(f.plans.size).toBe(0)
    f.draft.steps[0]!.model = "provider/substitution"
    first.model = "provider/tampered"
    await f.approve(first.id)
    expect(f.calls.preview[0]).toMatchObject({
      task: "Inspect login",
      agent: "explorer",
      model: { providerID: "provider", id: "one", variant: "low" },
      handoff: {
        version: 1,
        objective: "Inspect login",
        files: [],
        findings: [],
        previousResults: [],
        acceptanceChecks: [check],
      },
      options: { maxRetries: 0, escalateFailedStep: false },
    })
    const view = await f.state()
    expect(view.steps[0]?.runID).toStartWith("guided-run-")
    expect(view.steps[0]?.runID).not.toBe(f.calls.start[0])
    expect(JSON.stringify(view)).not.toContain("private-engine-")
    await expect(f.approve(first.id)).rejects.toThrow("already used")
    await expect(f.review(id, "plan")).rejects.toThrow("not ready")
    expect(f.calls.start).toHaveLength(1)

    f.finish(f.calls.start[0]!, "A".repeat(2100))
    expect((await f.state()).steps.map((step) => step.state)).toEqual([
      "completed",
      "ready",
      "waiting",
    ])
    expect((await f.review(id, "plan")).previousResults).toEqual([])
    const next = await f.review(id, "plan", true)
    expect(next.previousResults[0]).toMatchObject({
      stepID: "inspect",
      runID: view.steps[0]?.runID,
    })
    const reviewedSummary = next.previousResults[0]!.summary
    expect(reviewedSummary.length).toBe(2000)
    next.previousResults[0]!.summary = "tampered"
    await f.approve(next.id)
    expect(f.calls.preview[1]?.handoff?.previousResults).toEqual([
      { runID: next.previousResults[0]!.runID, summary: reviewedSummary },
    ])
    f.finish(f.calls.start[1]!, "Plan result")
    const final = await f.review(id, "verify", true)
    expect(final.previousResults.map((item) => item.stepID)).toEqual(["plan"])
    await f.approve(final.id)
    f.finish(f.calls.start[2]!, "Verified")
    expect((await f.state()).state).toBe("completed")
    expect(f.calls.start).toHaveLength(3)
  })

  test("rejects blocked tiers, malformed input, wrong chat/project, expired and superseded reviews", async () => {
    const f = fixture()
    f.draft.steps[2]!.blocker = "Missing big tier"
    await expect(f.begin()).rejects.toThrow("blocked model selections")
    delete f.draft.steps[2]!.blocker
    const id = await f.begin()
    expect((await f.api.state({ sessionID: "chat-b" })).workflows).toEqual([])
    await expect(
      f.api.review({ sessionID: "chat-b", workflowID: id, stepID: "inspect" }),
    ).rejects.toThrow("not available in this chat")
    await expect(
      f.api.review({ sessionID, workflowID: id, stepID: "inspect", includeDependencySummaries: 1 }),
    ).rejects.toThrow("Invalid guided workflow")
    await expect(f.api.begin({ sessionID, draftID, model: "override" })).rejects.toThrow(
      "Invalid guided workflow",
    )
    const old = await f.review(id, "inspect")
    const current = await f.review(id, "inspect")
    await expect(f.approve(old.id)).rejects.toThrow("already used")
    await expect(f.api.approve({ sessionID: "chat-b", reviewID: current.id })).rejects.toThrow(
      "not available in this chat",
    )
    expect(await f.api.dismiss({ sessionID, reviewID: current.id })).toEqual({ id: current.id })
    await expect(f.approve(current.id)).rejects.toThrow("already used")
    const expired = await f.review(id, "inspect")
    f.advance(10 * 60 * 1000)
    await expect(f.approve(expired.id)).rejects.toThrow("expired")
    f.move()
    await expect(f.api.state({ sessionID })).rejects.toThrow("another project")
    expect(f.calls.preview).toEqual([])
  })

  test("reserves a step before async planning; moving chats discards the private plan without dispatch", async () => {
    const f = fixture()
    const id = await f.begin()
    const review = await f.review(id, "inspect")
    const gate = Promise.withResolvers<void>()
    f.holdPreview(gate.promise)
    const approval = f.approve(review.id)
    await f.enteredPreview
    expect((await f.state()).steps[0]?.state).toBe("starting")
    await expect(f.approve(review.id)).rejects.toThrow("already used")
    await expect(f.review(id, "inspect")).rejects.toThrow("not ready")
    f.move()
    gate.resolve()
    await expect(approval).rejects.toThrow("another project")
    expect(f.calls.start).toEqual([])
    expect(f.calls.discard).toEqual(["private-engine-1"])
    expect(f.plans.size).toBe(0)
  })

  test("expired or aborted in-flight approvals cannot dispatch; a fresh review is required", async () => {
    for (const cause of ["expired", "aborted"] as const) {
      const f = fixture()
      const id = await f.begin()
      const review = await f.review(id, "inspect")
      const gate = Promise.withResolvers<void>()
      f.holdPreview(gate.promise)
      const controller = new AbortController()
      const approval = f.approve(review.id, controller.signal)
      await f.enteredPreview
      if (cause === "expired") f.advance(10 * 60 * 1000)
      else controller.abort()
      gate.resolve()
      await expect(approval).rejects.toThrow()
      expect((await f.state()).steps[0]?.state).toBe("ready")
      expect(f.calls.start).toEqual([])
      expect(f.calls.discard).toEqual(["private-engine-1"])
    }
  })

  test("failed/not-run checks and evicted prerequisite results keep dependents blocked", async () => {
    for (const outcome of ["failed", "not-run", "evicted"] as const) {
      const f = fixture()
      const id = await f.begin()
      await f.approve((await f.review(id, "inspect")).id)
      const engineID = f.calls.start[0]!
      if (outcome === "evicted") {
        f.finish(engineID, "Report")
        expect((await f.state()).steps[1]?.state).toBe("ready")
        f.runs.delete(engineID)
      } else f.finish(engineID, "Report", outcome)
      const state = await f.state()
      expect(state.state).toBe("stopped")
      expect(state.steps.map((step) => step.state)).toEqual(["failed", "blocked", "blocked"])
      await expect(f.review(id, "plan", true)).rejects.toThrow("not ready")
      expect(f.calls.start).toHaveLength(1)
    }
  })

  test("model validation failure is sanitized, stops the workflow, and never substitutes a model", async () => {
    const f = fixture()
    const id = await f.begin()
    const review = await f.review(id, "inspect")
    f.rejectPreview()
    await expect(f.approve(review.id)).rejects.toThrow("Check the model connection")
    const state = await f.state()
    expect(state.state).toBe("stopped")
    expect(JSON.stringify(state)).not.toContain("secret-key")
    expect(f.calls.start).toEqual([])
  })

  test("unconfirmed cancellation remains stopping, blocks all later steps, and can be confirmed", async () => {
    const f = fixture()
    const id = await f.begin()
    await f.approve((await f.review(id, "inspect")).id)
    f.uncertainCancel(true)
    const input = { sessionID, workflowID: id, stepID: "inspect" }
    await f.api.cancel(input)
    const stopping = await f.state()
    expect(stopping.steps.map((step) => step.state)).toEqual(["stopping", "blocked", "blocked"])
    expect(stopping.steps[0]?.diagnostic).toContain("Stop not confirmed")
    expect(JSON.stringify(stopping)).not.toContain("Untrusted provider debug trace")
    f.uncertainCancel(false)
    await f.api.cancel(input)
    expect((await f.state()).steps.map((step) => step.state)).toEqual([
      "cancelled",
      "blocked",
      "blocked",
    ])
    expect(f.calls.start).toHaveLength(1)
  })

  test("dispose cancels active owned sessions and closes the approval path without replay", async () => {
    const f = fixture()
    const id = await f.begin()
    const review = await f.review(id, "inspect")
    await f.approve(review.id)
    await f.api.dispose()
    expect(f.calls.cancel).toEqual(f.calls.start)
    await expect(f.approve(review.id)).rejects.toThrow("cleared on restart")
    expect(f.calls.start).toHaveLength(1)
  })

  test("cancelling setup before engine start prevents dispatch after asynchronous planning", async () => {
    const f = fixture()
    const id = await f.begin()
    const review = await f.review(id, "inspect")
    const gate = Promise.withResolvers<void>()
    f.holdPreview(gate.promise)
    const approval = f.approve(review.id)
    await f.enteredPreview
    await f.api.cancel({ sessionID, workflowID: id, stepID: "inspect" })
    gate.resolve()
    await expect(approval).rejects.toThrow("cancelled before it started")
    expect((await f.state()).steps.map((step) => step.state)).toEqual([
      "cancelled",
      "blocked",
      "blocked",
    ])
    expect(f.calls.start).toEqual([])
    expect(f.calls.cancel).toEqual([])
    expect(f.calls.discard).toEqual(["private-engine-1"])
  })

  test("rechecks a prerequisite after async planning, before dispatching its dependent", async () => {
    const f = fixture()
    const id = await f.begin()
    await f.approve((await f.review(id, "inspect")).id)
    const firstID = f.calls.start[0]!
    f.finish(firstID, "Report")
    const secondReview = await f.review(id, "plan", true)
    const gate = Promise.withResolvers<void>()
    f.holdPreview(gate.promise)
    const approval = f.approve(secondReview.id)
    // State reads the first step and observes its completed report while the second is preparing.
    expect((await f.state()).steps[1]?.state).toBe("starting")
    f.runs.delete(firstID)
    gate.resolve()
    await expect(approval).rejects.toThrow("specialist result is unavailable")
    expect(f.calls.start).toEqual([firstID])
    expect(f.calls.discard).toEqual(["private-engine-2"])
    expect((await f.state()).steps[2]?.state).toBe("blocked")
  })

  test("capacity only evicts finished workflows owned by the same chat", async () => {
    const f = fixture()
    const first = await f.begin()
    for (let i = 1; i < 5; i++) {
      f.draft.id = `draft-${i}`
      await f.begin(f.draft.id)
    }
    f.draft.id = "over-capacity"
    await expect(f.begin(f.draft.id)).rejects.toThrow("limit was reached")
    await f.approve((await f.review(first, "inspect")).id)
    await f.api.cancel({ sessionID, workflowID: first, stepID: "inspect" })
    const replacement = await f.begin(f.draft.id)
    const ids = (await f.api.state({ sessionID })).workflows.map(({ id }) => id)
    expect(ids).toHaveLength(5)
    expect(ids).toContain(replacement)
    expect(ids).not.toContain(first)
  })

  test("capacity protects pending, running, and unconfirmed command checks, but may evict confirmed failures", async () => {
    for (const status of ["pending", "running", "unverified"] as const) {
      const f = fixture()
      const first = await f.begin()
      await f.approve((await f.review(first, "inspect", false, { command: "bun test" })).id)
      f.finish(f.calls.start[0]!, "First report")
      const target = await f.api.commandTarget({ sessionID, workflowID: first, stepID: "inspect" })
      await f.api.recordCommandResult(target, {
        status,
        source: "native-shell",
        command: "bun test",
        ticketID: "protected-ticket",
        ...(status === "running" ? { shellID: "protected-shell" } : {}),
        diagnostic: "Native stop has not been confirmed",
      })
      const ids = [first]
      for (let index = 1; index < 5; index++) {
        f.draft.id = `capacity-draft-${index}`
        ids.push(await f.begin(f.draft.id))
      }
      f.draft.id = "over-capacity"
      await expect(f.begin(f.draft.id)).rejects.toThrow("limit was reached")
      expect((await f.api.state({ sessionID })).workflows.map(({ id }) => id)).toContain(first)
      const failedID = ids[1]!
      await f.approve((await f.review(failedID, "inspect", false, { command: "bun test" })).id)
      f.finish(f.calls.start[1]!, "Second report")
      const failed = await f.api.commandTarget({
        sessionID,
        workflowID: failedID,
        stepID: "inspect",
      })
      await f.api.recordCommandResult(failed, {
        status: "failed",
        source: "native-shell",
        command: "bun test",
        ticketID: "failed-ticket",
        shellID: "failed-shell",
        exitCode: 1,
        diagnostic: "Native command exited with a failure",
      })
      const replacement = await f.begin(f.draft.id)
      const remaining = (await f.api.state({ sessionID })).workflows.map(({ id }) => id)
      expect(remaining).toHaveLength(5)
      expect(remaining).toContain(first)
      expect(remaining).not.toContain(failedID)
      expect(remaining).toContain(replacement)
    }
  })
})
