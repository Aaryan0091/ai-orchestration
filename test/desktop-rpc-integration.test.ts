import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import server from "../src/index.ts"
import type { GuidedState } from "../src/guided-rpc.ts"
import type { NativeShellEvent } from "../src/command-verification.ts"

type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]
type Tool = Parameters<Editor["add"]>[0]
type Call = Parameters<Tool["execute"]>[1]
type Handler = (input: unknown, call: { signal: AbortSignal }) => Promise<unknown>
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value))

function handoff() {
  return {
    agent: "explorer",
    difficulty: "easy",
    handoff: {
      version: 1,
      objective: "Return DESKTOP_CHAT_OK without using tools",
      files: [],
      findings: ["Explicit marker: DESKTOP_CHAT_OK"],
      constraints: ["Do not read or change files"],
      previousResults: [],
      acceptanceChecks: ["Summary contains DESKTOP_CHAT_OK"],
    },
  }
}

async function setup({ guided = false } = {}) {
  const tools = new Map<string, Tool>()
  const handlers = new Map<string, Record<string, Handler>>()
  const saved = new Map<string, unknown>()
  const storageWrites: string[] = []
  const calls: { action: string; input?: unknown }[] = []
  const changed: { name: string; data: unknown }[] = []
  const disposed: string[] = []
  let child = 0
  let modelError: Error | undefined
  const nativeEvents: NativeShellEvent[] = []
  let wakeEvents: (() => void) | undefined
  const report = {
    version: 1,
    summary: "DESKTOP_CHAT_OK",
    findings: [],
    evidence: ["Supplied marker"],
    checks: guided
      ? [
          {
            check: "The approved step objective was completed.",
            status: "passed",
            details: "Fixture completed the marker check",
          },
        ]
      : [
          {
            check: "Summary contains DESKTOP_CHAT_OK",
            status: "passed",
            details: "Exact marker present",
          },
        ],
    limitations: ["Deterministic session fixture, not a model answer"],
  }
  const context = {
    options: {},
    location: { directory: "/integration-desktop" },
    event: {
      subscribe: async function* ({ signal }: { signal: AbortSignal }) {
        const wake = () => wakeEvents?.()
        signal.addEventListener("abort", wake, { once: true })
        try {
          while (!signal.aborted) {
            const event = nativeEvents.shift()
            if (event) yield event
            else
              await new Promise<void>((resolve) => {
                wakeEvents = resolve
              })
          }
        } finally {
          signal.removeEventListener("abort", wake)
        }
      },
    },
    permission: {
      assert: async (input: unknown) => {
        calls.push({ action: "permission", input: wire(input) })
      },
    },
    storage: {
      get: async (key: string) => saved.get(key),
      set: async (key: string, value: unknown) => {
        storageWrites.push(key)
        saved.set(key, wire(value))
      },
      remove: async (key: string) => {
        storageWrites.push(key)
        saved.delete(key)
      },
    },
    model: {
      list: async () => {
        if (modelError) throw modelError
        return {
          data: (guided ? ["small", "mid"] : ["small"]).map((id) => ({
            providerID: "fixture",
            id,
            enabled: true,
            variants: [],
            capabilities: { tools: true, input: ["text"], output: ["text"] },
          })),
        }
      },
    },
    agent: { list: async () => ({ data: [{ id: "explorer" }, { id: "verifier" }] }) },
    tool: {
      transform: async (apply: (editor: Editor) => void) => {
        apply({ add: (tool: Tool) => tools.set(tool.name, tool) } as unknown as Editor)
        return {
          dispose: async () => {
            disposed.push("tools")
          },
        }
      },
    },
    session: {
      hook: async () => ({
        dispose: async () => {
          disposed.push("retry")
        },
      }),
      get: async ({ sessionID }: { sessionID: string }) =>
        sessionID.startsWith("child-")
          ? { outcome: "succeeded", location: { directory: "/integration-desktop" } }
          : {
              location: {
                directory:
                  sessionID === "wrong-project" ? "/another-project" : "/integration-desktop",
              },
            },
      create: async (input: unknown) => {
        calls.push({ action: "create", input: wire(input) })
        return { id: `child-${++child}`, location: { directory: "/integration-desktop" } }
      },
      prompt: async (input: unknown) => {
        calls.push({ action: "prompt", input: wire(input) })
      },
      wait: async () => {
        calls.push({ action: "wait" })
      },
      context: async () => [
        {
          type: "assistant",
          finish: "stop",
          content: [{ type: "text", text: JSON.stringify(report) }],
        },
      ],
      interrupt: async () => {
        calls.push({ action: "interrupt" })
        return { interrupted: true }
      },
    },
    rpc: {
      register: async (definition: { id: string }, value: Record<string, Handler>) => {
        handlers.set(definition.id, value)
        return {
          events: {
            emit: async (name: string, data: unknown) => {
              changed.push({ name, data: wire(data) })
            },
          },
          dispose: async () => {
            disposed.push(definition.id)
          },
        }
      },
    },
  } as unknown as Plugin.Context
  const cleanup = await server.setup(context)
  const call = {
    agent: "orchestrator",
    sessionID: "origin",
    messageID: "message",
    id: "call",
    signal: new AbortController().signal,
  } as Call
  return {
    tools,
    calls,
    changed,
    saved,
    storageWrites,
    disposed,
    cleanup,
    call,
    nativeEvent: async (event: NativeShellEvent) => {
      nativeEvents.push(event)
      wakeEvents?.()
      await Bun.sleep(0)
    },
    failModelList: (error: Error) => {
      modelError = error
    },
    rpc: async (method: string, input: unknown, contract = "ai-orchestration.desktop") =>
      wire(
        await handlers.get(contract)![method]!(wire(input), {
          signal: new AbortController().signal,
        }),
      ) as Record<string, unknown>,
    tool: async (name: string, input: unknown, actor: Call = call) =>
      JSON.parse((await tools.get(name)!.execute(wire(input), actor)).content as string) as Record<
        string,
        unknown
      >,
  }
}

test("agent-facing orchestration tools stay on the native tool list instead of Code Mode", async () => {
  const f = await setup()
  try {
    // OpenCode 2.2.5 defaults unspecified tools to Code Mode. Direct calls
    // from the Orchestrator then fail even though the registry contains them.
    const nativeNames = [...f.tools.values()]
      .filter((tool) => tool.options?.codemode === false)
      .map((tool) => tool.name)
    expect(nativeNames.sort()).toEqual(
      [
        "orchestration_prepare_handoff",
        "orchestration_prepare_model_change",
        "orchestration_prepare_cancel",
        "orchestration_desktop_status",
        "orchestration_project_models",
        "orchestration_handoff_result",
        "orchestration_prepare_workflow",
      ].sort(),
    )
    expect(f.tools.get("orchestration_handoff_result")?.options?.permission).toBe(
      "orchestration_result",
    )
  } finally {
    await f.cleanup?.()
  }
})

test("server contract wiring: chat proposes, trusted desktop approval saves models and dispatches an isolated handoff", async () => {
  const f = await setup()
  try {
    expect(f.tools.has("orchestration_approve")).toBe(false)
    expect(f.tools.has("orchestration_start")).toBe(false)
    const modelTicket = await f.tool("orchestration_prepare_model_change", {
      slot: "small",
      selection: "fixture/small",
    })
    expect(f.calls).toEqual([])
    expect((await f.rpc("models", { sessionID: "origin" })).selections).toEqual({})
    await f.rpc("approve", { sessionID: "origin", ticketID: modelTicket.id })
    expect((await f.rpc("models", { sessionID: "origin" })).selections).toEqual({
      small: "fixture/small",
    })
    expect(f.calls).toEqual([])

    const declined = await f.tool("orchestration_prepare_handoff", handoff())
    expect(f.calls).toEqual([])
    await f.rpc("discard", { sessionID: "origin", ticketID: declined.id })
    expect(f.calls).toEqual([])
    const proposed = await f.tool("orchestration_prepare_handoff", handoff())
    const reviewed = await f.rpc("review", { sessionID: "origin", ticketID: proposed.id })
    expect(reviewed.message).toContain("DESKTOP_CHAT_OK")
    expect(JSON.stringify(reviewed)).not.toContain('"planID"')
    const bypass = await f.rpc("start", proposed.id, "ai-orchestration.routing")
    expect(bypass).toMatchObject({ ok: false })
    expect(f.calls).toEqual([])

    const approved = await f.rpc("approve", { sessionID: "origin", ticketID: proposed.id })
    let state: Record<string, unknown> = {}
    for (let i = 0; i < 30; i++) {
      state = await f.rpc("state", { sessionID: "origin" })
      if ((state.runs as { state: string }[])[0]?.state === "completed") break
      await Bun.sleep(1)
    }
    expect((state.runs as { state: string }[])[0]?.state).toBe("completed")
    expect(f.calls.map((entry) => entry.action)).toEqual(["create", "prompt", "wait"])
    expect(f.calls[0]?.input).toMatchObject({
      agent: "explorer",
      model: { providerID: "fixture", id: "small" },
      location: { directory: "/integration-desktop" },
    })
    expect(f.calls[1]?.input).toMatchObject({ text: expect.stringContaining("DESKTOP_CHAT_OK") })
    const result = await f.rpc("run", { sessionID: "origin", runID: approved.runID })
    expect(JSON.parse(result.result as string)).toMatchObject({
      state: "completed",
      report: { summary: "DESKTOP_CHAT_OK" },
      evidenceVerified: false,
    })
    await f.rpc("run", { sessionID: "origin", runID: approved.runID })
    await f.tool("orchestration_desktop_status", {})
    expect(f.calls.filter((entry) => entry.action === "prompt")).toHaveLength(1)
    expect(await f.rpc("approve", { sessionID: "origin", ticketID: proposed.id })).toMatchObject({
      ok: false,
    })
    expect(
      f.changed.every(
        ({ name, data }) => name === "changed" && JSON.stringify(data) === '{"sessionID":"origin"}',
      ),
    ).toBe(true)
  } finally {
    await f.cleanup?.()
  }
  expect(f.disposed).toContain("ai-orchestration.desktop")
  expect(f.disposed).toContain("ai-orchestration.workflow")
  expect(f.disposed).toContain("ai-orchestration.guided")
  expect(f.disposed).toContain("ai-orchestration.command-verification")
  expect(f.disposed).toContain("ai-orchestration.workflow-history")
  expect(f.disposed).toContain("ai-orchestration.routing")
  expect(f.disposed).toContain("retry")
})

test("workflow proposals are routed drafts, scoped to the originating chat, and cannot run", async () => {
  const f = await setup()
  const workflow = "ai-orchestration.workflow"
  const origin = { sessionID: "origin" }
  const other = { sessionID: "other" }
  const request = {
    title: "Inspect and implement a change",
    steps: [
      {
        id: "implement",
        task: "Implement the proposed change",
        agent: "builder",
        difficulty: "medium",
        dependsOn: ["inspect"],
      },
      {
        id: "inspect",
        task: "Inspect the project",
        agent: "explorer",
        difficulty: "easy",
        dependsOn: [],
      },
    ],
  }
  try {
    const model = await f.rpc("proposeModel", {
      ...origin,
      slot: "small",
      selection: "fixture/small",
    })
    await f.rpc("approve", { ...origin, ticketID: model.id })
    const writes = [...f.storageWrites]
    const changes = f.changed.length
    const draft = await f.tool("orchestration_prepare_workflow", request)
    expect(draft.id as string).toMatch(/^workflow-/)
    expect(draft).toMatchObject({
      sessionID: "origin",
      directory: "/integration-desktop",
      title: request.title,
      steps: [
        { id: "inspect", difficulty: "easy", tier: "small", model: "fixture/small", dependsOn: [] },
        {
          id: "implement",
          difficulty: "medium",
          tier: "mid",
          blocker: "Select a mid model first.",
          dependsOn: ["inspect"],
        },
      ],
    })
    expect((draft.steps as Record<string, unknown>[])[1]).not.toHaveProperty("model")
    expect(await f.rpc("state", origin, workflow)).toMatchObject({ drafts: [draft] })
    expect(await f.rpc("state", other, workflow)).toMatchObject({ drafts: [] })
    expect(await f.rpc("state", { sessionID: "wrong-project" }, workflow)).toMatchObject({
      ok: false,
    })
    expect(await f.rpc("state", origin)).toMatchObject({ pending: [], runs: [] })
    expect(await f.rpc("discard", { ...other, draftID: draft.id }, workflow)).toMatchObject({
      ok: false,
    })
    expect(await f.rpc("approve", { ...origin, ticketID: draft.id })).toMatchObject({ ok: false })
    expect(await f.rpc("start", draft.id, "ai-orchestration.routing")).toMatchObject({ ok: false })
    expect(f.calls).toEqual([])
    expect(f.storageWrites).toEqual(writes)

    const revision = await f.tool("orchestration_prepare_workflow", {
      ...request,
      title: "Revised workflow",
    })
    expect(revision.id).not.toBe(draft.id)
    expect(await f.rpc("state", origin, workflow)).toMatchObject({ drafts: [revision, draft] })
    expect(await f.rpc("discard", { ...origin, draftID: draft.id }, workflow)).toEqual({
      id: draft.id,
    })
    expect(await f.rpc("state", origin, workflow)).toMatchObject({ drafts: [revision] })
    expect(f.changed.slice(changes)).toEqual(
      Array.from({ length: 3 }, () => ({ name: "changed", data: { sessionID: "origin" } })),
    )
    expect(f.calls).toEqual([])
    expect(f.storageWrites).toEqual(writes)
  } finally {
    await f.cleanup?.()
  }
})

test("workflow native tool rejects malformed inputs, other roles, and aborted calls", async () => {
  const f = await setup()
  const name = "orchestration_prepare_workflow"
  const step = { id: "inspect", task: "Inspect the project", agent: "explorer", dependsOn: [] }
  const request = { title: "Inspect project", steps: [step] }
  try {
    for (const input of [
      { ...request, sessionID: "other" },
      { ...request, steps: [{ ...step, model: "fixture/small" }] },
      { ...request, steps: [{ ...step, dependsOn: ["unknown"] }] },
      { ...request, steps: [] },
    ])
      expect(await f.tool(name, input)).toMatchObject({ ok: false })
    for (const actor of [
      { ...f.call, agent: "explorer" },
      { ...f.call, sessionID: "wrong-project" },
      { ...f.call, signal: AbortSignal.abort() },
    ])
      expect(await f.tool(name, request, actor as Call)).toMatchObject({ ok: false })
    expect(
      await f.rpc("state", { sessionID: "origin" }, "ai-orchestration.workflow"),
    ).toMatchObject({ drafts: [] })
    expect(f.changed).toEqual([])
    expect(f.calls).toEqual([])
    expect(f.storageWrites).toEqual(["foundation"])
  } finally {
    await f.cleanup?.()
  }
})

const guidedContract = "ai-orchestration.guided"
const guidedOrigin = { sessionID: "origin" }

async function guidedFixture() {
  const f = await setup({ guided: true })
  async function guided(method: string, fields: Record<string, unknown> = {}) {
    return f.rpc(method, { ...guidedOrigin, ...fields }, guidedContract)
  }
  async function state() {
    return (await guided("state")) as unknown as GuidedState
  }
  async function draft() {
    for (const slot of ["small", "mid"]) {
      const model = await f.rpc("proposeModel", {
        ...guidedOrigin,
        slot,
        selection: `fixture/${slot}`,
      })
      expect(await f.rpc("approve", { ...guidedOrigin, ticketID: model.id })).toMatchObject({
        ticketID: model.id,
      })
    }
    return f.tool("orchestration_prepare_workflow", {
      title: "Two-step guided check",
      steps: [
        {
          id: "one",
          task: "Inspect a marker",
          agent: "explorer",
          dependsOn: [],
          difficulty: "easy",
        },
        {
          id: "two",
          task: "Check the marker summary",
          agent: "verifier",
          dependsOn: ["one"],
          difficulty: "medium",
        },
      ],
    })
  }
  async function settled(stepID: string) {
    for (let i = 0; i < 30; i++) {
      const step = (await state()).workflows[0]?.steps.find((entry) => entry.id === stepID)
      if (step && !["starting", "running"].includes(step.state)) return step
      await Bun.sleep(1)
    }
    throw new Error("Guided fixture did not settle")
  }
  return { ...f, guided, state, draft, settled }
}

test("native guided RPC walks a scoped draft one separately approved step at a time", async () => {
  const f = await guidedFixture()
  try {
    const draft = await f.draft()
    const writes = [...f.storageWrites]
    expect(await f.guided("begin", { sessionID: "other", draftID: draft.id })).toMatchObject({
      ok: false,
    })
    expect(await f.rpc("start", draft.id, "ai-orchestration.routing")).toMatchObject({ ok: false })
    const { id: workflowID } = await f.guided("begin", { draftID: draft.id })
    expect(typeof workflowID).toBe("string")
    expect(await f.guided("begin", { draftID: draft.id })).toEqual({ id: workflowID })
    expect(await f.guided("state", { sessionID: "other" })).toMatchObject({ workflows: [] })
    expect((await f.state()).workflows[0]?.steps.map((step) => step.state)).toEqual([
      "ready",
      "waiting",
    ])
    expect(await f.guided("review", { workflowID, stepID: "two" })).toMatchObject({ ok: false })

    const firstReview = await f.guided("review", { workflowID, stepID: "one" })
    expect(firstReview).toMatchObject({ workflowID, model: "fixture/small", previousResults: [] })
    expect(JSON.stringify(firstReview)).not.toContain('"planID"')
    for (const id of [draft.id, workflowID, firstReview.id]) {
      expect(await f.rpc("start", id, "ai-orchestration.routing")).toMatchObject({ ok: false })
      expect(await f.rpc("approve", { ...guidedOrigin, ticketID: id })).toMatchObject({ ok: false })
    }
    expect(
      await f.guided("approve", { sessionID: "other", reviewID: firstReview.id }),
    ).toMatchObject({ ok: false })
    expect(f.calls).toEqual([])

    expect(await f.guided("approve", { reviewID: firstReview.id })).toEqual({ id: workflowID })
    const first = await f.settled("one")
    expect(first).toMatchObject({ state: "completed", summary: "DESKTOP_CHAT_OK" })
    expect(typeof first.runID).toBe("string")
    expect(await f.rpc("run", `status ${first.runID}`, "ai-orchestration.routing")).toMatchObject({
      ok: false,
    })
    expect(f.calls.map((entry) => entry.action)).toEqual(["create", "prompt", "wait"])
    expect(await f.guided("approve", { reviewID: firstReview.id })).toMatchObject({ ok: false })
    expect((await f.state()).workflows[0]?.steps.map((step) => step.state)).toEqual([
      "completed",
      "ready",
    ])

    const declined = await f.guided("review", { workflowID, stepID: "two" })
    expect(declined.previousResults).toEqual([])
    expect(await f.guided("dismiss", { reviewID: declined.id })).toEqual({ id: declined.id })
    expect(await f.guided("approve", { reviewID: declined.id })).toMatchObject({ ok: false })
    const secondReview = await f.guided("review", {
      workflowID,
      stepID: "two",
      includeDependencySummaries: true,
    })
    expect(secondReview).toMatchObject({
      model: "fixture/mid",
      previousResults: [{ stepID: "one", runID: first.runID, summary: "DESKTOP_CHAT_OK" }],
    })
    expect(f.calls.filter((entry) => entry.action === "create")).toHaveLength(1)
    expect(await f.guided("approve", { reviewID: secondReview.id })).toEqual({ id: workflowID })
    expect(await f.settled("two")).toMatchObject({ state: "completed", summary: "DESKTOP_CHAT_OK" })
    expect((await f.state()).workflows[0]?.state).toBe("completed")
    expect(
      f.calls.filter((entry) => entry.action === "create").map((entry) => entry.input),
    ).toEqual([
      expect.objectContaining({ agent: "explorer", model: { providerID: "fixture", id: "small" } }),
      expect.objectContaining({ agent: "verifier", model: { providerID: "fixture", id: "mid" } }),
    ])
    const prompts = f.calls.filter((entry) => entry.action === "prompt")
    expect(prompts).toHaveLength(2)
    expect(prompts[0]?.input).toMatchObject({
      text: expect.stringContaining('"previousResults":[]'),
    })
    expect(prompts[1]?.input).toMatchObject({
      text: expect.stringContaining('"summary":"DESKTOP_CHAT_OK"'),
    })
    expect(f.storageWrites).toEqual(writes)
    expect(
      f.changed.every(
        ({ name, data }) => name === "changed" && JSON.stringify(data) === '{"sessionID":"origin"}',
      ),
    ).toBe(true)
  } finally {
    await f.cleanup?.()
  }
})

test("trusted verification criteria survive JSON RPC without agent-authored verdicts or approval replacement", async () => {
  for (const expected of ["DESKTOP_CHAT_OK", "WRONG_EXPECTED_MARKER"]) {
    const f = await guidedFixture()
    try {
      const draft = await f.draft()
      const { id: workflowID } = await f.guided("begin", { draftID: draft.id })
      for (const verification of [
        {},
        { summaryEquals: "" },
        { summaryEquals: expected, passed: true },
      ])
        expect(await f.guided("review", { workflowID, stepID: "one", verification })).toMatchObject(
          {
            ok: false,
            error: { message: expect.stringContaining("Verification must contain only") },
          },
        )
      expect(
        await f.tool("orchestration_prepare_workflow", {
          title: "Agent cannot configure independent verification",
          steps: [
            {
              id: "one",
              task: "Inspect",
              agent: "explorer",
              dependsOn: [],
              verification: { summaryEquals: "FAKE" },
            },
          ],
        }),
      ).toMatchObject({ ok: false })
      const review = await f.guided("review", {
        workflowID,
        stepID: "one",
        verification: { summaryEquals: expected },
      })
      expect(review.verification).toEqual({ summaryEquals: expected })
      expect(f.calls).toEqual([])
      expect(
        await f.guided("approve", {
          reviewID: review.id,
          verification: { summaryEquals: "REPLACEMENT" },
        }),
      ).toMatchObject({ ok: false })
      await f.guided("approve", { reviewID: review.id })
      const step = await f.settled("one")
      expect(step.state).toBe("completed")
      expect(step.verificationResult).toMatchObject({
        status: expected === "DESKTOP_CHAT_OK" ? "passed" : "failed",
        source: "local-summary-equality",
        expectedSummary: expected,
        actualSummary: "DESKTOP_CHAT_OK",
      })
      expect((await f.state()).workflows[0]?.steps[1]?.state).toBe(
        expected === "DESKTOP_CHAT_OK" ? "ready" : "blocked",
      )
      expect(f.calls.filter((entry) => entry.action === "prompt")).toHaveLength(1)
      expect(f.tools.has("orchestration_verify")).toBe(false)
      expect(f.tools.has("orchestration_run_command")).toBe(false)
    } finally {
      await f.cleanup?.()
    }
  }
})

test("required native command check is separately permissioned, scoped, and gates dependent dispatch", async () => {
  const f = await guidedFixture()
  const contract = "ai-orchestration.command-verification"
  try {
    const draft = await f.draft()
    const { id: workflowID } = await f.guided("begin", { draftID: draft.id })
    const review = await f.guided("review", {
      workflowID,
      stepID: "one",
      verification: { summaryEquals: "DESKTOP_CHAT_OK", command: "bun test" },
    })
    await f.guided("approve", { reviewID: review.id })
    expect((await f.settled("one")).verificationResult?.status).toBe("unverified")
    expect((await f.state()).workflows[0]?.steps[1]?.state).toBe("blocked")
    expect(f.calls.filter((entry) => entry.action === "permission")).toHaveLength(0)
    expect(
      await f.rpc("prepare", { sessionID: "other", workflowID, stepID: "one" }, contract),
    ).toMatchObject({ ok: false })
    expect(
      await f.rpc(
        "prepare",
        { sessionID: "origin", workflowID, stepID: "one", command: "REPLACEMENT" },
        contract,
      ),
    ).toMatchObject({ ok: false })
    const ticket = await f.rpc(
      "prepare",
      { sessionID: "origin", workflowID, stepID: "one" },
      contract,
    )
    expect(ticket).toMatchObject({
      command: "bun test",
      executionCommand: "bun test",
      timeoutMs: 30000,
    })
    expect(f.calls.filter((entry) => entry.action === "permission")).toEqual([
      {
        action: "permission",
        input: expect.objectContaining({
          agent: "verifier",
          action: "shell",
          resources: ["bun test"],
        }),
      },
    ])
    expect((await f.state()).workflows[0]?.steps[1]?.state).toBe("blocked")
    expect(await f.rpc("status", { sessionID: "other", id: ticket.id }, contract)).toMatchObject({
      ok: false,
    })
    expect(
      await f.rpc("status", { sessionID: "origin", id: ticket.id, passed: true }, contract),
    ).toMatchObject({ ok: false })
    const metadata = ticket.metadata as Record<string, unknown>
    await f.nativeEvent({
      type: "shell.created",
      location: { directory: "/integration-desktop" },
      data: {
        info: {
          id: "native-check-shell",
          command: "bun test",
          cwd: "/integration-desktop",
          metadata,
        },
      },
    })
    expect((await f.state()).workflows[0]?.steps[0]?.commandResult?.status).toBe("running")
    await f.nativeEvent({
      type: "shell.exited",
      location: { directory: "/integration-desktop" },
      data: { id: "native-check-shell", status: "exited", exit: 0 },
    })
    const state = await f.state()
    expect(state.workflows[0]?.steps[0]?.verificationResult).toMatchObject({
      status: "passed",
      source: "local-checks",
    })
    expect(state.workflows[0]?.steps[1]?.state).toBe("ready")
    expect(
      (await f.rpc("status", { sessionID: "origin", id: ticket.id }, contract)).result,
    ).toMatchObject({
      source: "native-shell",
      status: "passed",
      exitCode: 0,
      shellID: "native-check-shell",
    })
    expect(
      await f.rpc("prepare", { sessionID: "origin", workflowID, stepID: "one" }, contract),
    ).toMatchObject({ ok: false })
    expect(f.calls.filter((entry) => entry.action === "prompt")).toHaveLength(1)
  } finally {
    await f.cleanup?.()
  }
})

test("guided catalog failure is redacted and dispatches no specialist", async () => {
  const f = await guidedFixture()
  try {
    const draft = await f.draft()
    const { id: workflowID } = await f.guided("begin", { draftID: draft.id })
    const review = await f.guided("review", { workflowID, stepID: "one" })
    expect(review).toMatchObject({ workflowID, model: "fixture/small" })
    f.failModelList(new Error("Authorization: Bearer fixture-secret-value"))
    const approval = await f.guided("approve", { reviewID: review.id })
    expect(approval).toMatchObject({ ok: false })
    const state = await f.state()
    expect(state.workflows[0]?.steps.map((step) => step.state)).toEqual(["failed", "blocked"])
    expect(JSON.stringify({ approval, state })).not.toContain("fixture-secret-value")
    expect(f.calls).toEqual([])
  } finally {
    await f.cleanup?.()
  }
})

test("desktop RPC and tool trust boundaries reject replacement identity, cross-chat use and malformed payloads", async () => {
  const f = await setup()
  try {
    const ticket = await f.rpc("proposeModel", {
      sessionID: "origin",
      slot: "small",
      selection: "fixture/small",
    })
    for (const input of [
      { sessionID: "other", ticketID: ticket.id },
      { sessionID: "wrong-project", ticketID: ticket.id },
      { sessionID: "origin", ticketID: ticket.id, selection: "fixture/unapproved" },
    ])
      expect(await f.rpc("approve", input)).toMatchObject({ ok: false })
    expect((await f.rpc("models", { sessionID: "origin" })).selections).toEqual({})
    expect(
      await f.tool("orchestration_prepare_model_change", {
        slot: "small",
        selection: "fixture/small",
        sessionID: "other",
      }),
    ).toMatchObject({ ok: false })
    expect(
      await f.tool("orchestration_prepare_handoff", handoff(), {
        ...f.call,
        agent: "explorer",
      } as Call),
    ).toMatchObject({ ok: false })
    expect(await f.rpc("state", { sessionID: "origin", arbitrary: true })).toMatchObject({
      ok: false,
    })
    expect(f.calls).toEqual([])
    expect((await f.rpc("state", { sessionID: "origin" })).pending).toHaveLength(1)
  } finally {
    await f.cleanup?.()
  }
})
