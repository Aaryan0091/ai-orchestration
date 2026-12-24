import { DesktopControlError } from "./desktop-controls.ts"
import type { createExecutionEngine, TaskRun } from "./execution.ts"
import type { GuidedReview, GuidedState, GuidedStep, GuidedWorkflow } from "./guided-rpc.ts"
import type { HandoffPackage } from "./handoffs.ts"
import { formatSelection, parseSelection } from "./routing.ts"
import type { WorkflowDraft } from "./workflow-rpc.ts"
import {
  type CommandVerificationResult,
  VerificationError,
  parseVerificationSpec,
  verifyStep,
  verifySummary,
} from "./verification.ts"

/** Internal trusted adapter contract, never accepted by a model-facing tool or guided RPC. */
export interface CommandVerificationTarget {
  sessionID: string
  directory: string
  workflowID: string
  stepID: string
  runID: string
  command: string
}

const reviewTTL = 10 * 60 * 1000
const maxWorkflows = 50
const maxPerChat = 5
const completionCheck = "The approved step objective was completed."
const closedMessage = "Guided workflows were cleared on restart."
const stopUnconfirmed = "Stop not confirmed. Inspect the specialist session in OpenCode."
const missingResult = "The specialist result is unavailable. This workflow cannot continue."

interface GuidedHost {
  directory: string
  session(sessionID: string): Promise<{ location: { directory: string } }>
  draft(sessionID: string, draftID: string, signal?: AbortSignal): Promise<WorkflowDraft>
  engine: Pick<
    ReturnType<typeof createExecutionEngine>,
    "preview" | "start" | "discard" | "status" | "cancel"
  > & { subscribe?: ReturnType<typeof createExecutionEngine>["subscribe"] }
  history?: {
    record(input: {
      workflow: GuidedWorkflow
      runs: { stepID: string; run: TaskRun }[]
    }): Promise<void>
  }
  changed(sessionID: string): Promise<void>
  now?: () => number
  id?: () => string
}

interface WorkflowRecord {
  view: GuidedWorkflow
  engineRuns: Map<string, string>
  stopRequested: boolean
  cancelPending: boolean
}

const error = (message: string) => new DesktopControlError(message)
const invalid = () => error("Invalid guided workflow request. Review the fields and retry.")

function object(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key))
  )
    throw invalid()
  return value as Record<string, unknown>
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 200 || /\s|\0/.test(value))
    throw invalid()
  return value
}

function isActive(step: GuidedStep) {
  return step.state === "starting" || step.state === "running" || step.state === "stopping"
}

function isPending(step: GuidedStep) {
  return step.state === "waiting" || step.state === "ready" || step.state === "blocked"
}

/** Execution completion is distinct from the independently required acceptance outcome. */
function verificationBlocks(step: GuidedStep) {
  return (
    step.state === "completed" &&
    step.verification !== undefined &&
    step.verificationResult?.status !== "passed"
  )
}

function commandMayStillRun(step: GuidedStep) {
  const status = step.commandResult?.status
  // Missing native evidence is not proof of a stopped process, even without a shell ID.
  return status === "pending" || status === "running" || status === "unverified"
}

function summarize(value: string, limit: number) {
  if (value.length <= limit) return value
  return `${value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
}

/** Only fixed local diagnostics cross this boundary; arbitrary provider errors may contain secrets. */
function applyRun(step: GuidedStep, run: TaskRun) {
  step.state = run.state
  delete step.diagnostic
  if (run.state === "completed") {
    const report = run.specialistReport
    step.verificationResult = verifyStep(step.verification, report?.summary, step.commandResult)
    if (report) step.summary = summarize(report.summary, 8000)
    if (!report) {
      step.state = "failed"
      step.diagnostic = missingResult
    } else if (
      !report.checks.some((item) => item.check === completionCheck && item.status === "passed") ||
      report.checks.some((item) => item.status !== "passed")
    ) {
      step.state = "failed"
      step.diagnostic =
        "The specialist did not report the completion check as passed. Dependent steps remain blocked."
    }
  } else if (run.state === "failed") {
    step.verificationResult = verifyStep(step.verification, undefined, step.commandResult)
    step.diagnostic = "The specialist step failed. Inspect its session in OpenCode for details."
  } else if (run.state === "cancelled") {
    step.verificationResult = verifyStep(step.verification, undefined, step.commandResult)
    step.diagnostic = "The specialist step was cancelled."
  } else if (run.state === "stopping") {
    step.diagnostic = stopUnconfirmed
  }
}

/** Separate, chat-owned workflow and approval IDs. Nothing dispatches except explicit approval. */
export function createGuidedWorkflows(host: GuidedHost) {
  const directory = host.directory
  const now = host.now ?? Date.now
  const id = host.id ?? (() => crypto.randomUUID())
  const workflows = new Map<string, WorkflowRecord>()
  const reviews = new Map<string, GuidedReview>()
  const pendingStops = new Map<string, Promise<TaskRun>>()
  let disposed = false

  function checkOpen(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (disposed) throw error(closedMessage)
  }

  async function checkSession(sessionID: string, signal?: AbortSignal) {
    checkOpen(signal)
    let session: Awaited<ReturnType<GuidedHost["session"]>>
    try {
      session = await host.session(sessionID)
    } catch {
      throw error("Could not confirm the workflow chat. Refresh and try again.")
    }
    checkOpen(signal)
    if (session.location.directory !== directory)
      throw error("This chat belongs to another project.")
  }

  async function notify(sessionID: string) {
    if (disposed) return
    for (const record of workflows.values())
      if (record.view.sessionID === sessionID) void archive(record).catch(() => undefined)
    try {
      await host.changed(sessionID)
    } catch {
      // An event is a UI hint, not part of the approval; it must never replay a mutation.
    }
  }

  async function archive(record: WorkflowRecord) {
    if (!host.history) return
    const runs: { stepID: string; run: TaskRun }[] = []
    for (const [stepID, engineID] of record.engineRuns) {
      try {
        runs.push({ stepID, run: host.engine.status(engineID) })
      } catch {
        // An evicted live result cannot be reconstructed or replayed for history.
      }
    }
    try {
      // Only the history service's bounded allowlisted projection is persisted.
      await host.history.record({ workflow: structuredClone(record.view), runs })
    } catch {
      // The history service exposes storage warnings independently of execution.
      // A failed write must never repeat a model request or command.
    }
  }

  function expire() {
    for (const [reviewID, review] of reviews)
      if (now() >= review.expiresAt) reviews.delete(reviewID)
  }

  function owned(sessionID: string, workflowID: string) {
    const record = workflows.get(workflowID)
    if (!record || record.view.sessionID !== sessionID)
      throw error("Guided workflow is not available in this chat.")
    return record
  }

  function ownedReview(sessionID: string, reviewID: string) {
    expire()
    const review = reviews.get(reviewID)
    if (!review || review.sessionID !== sessionID)
      throw error("Step review is not available in this chat, expired, or was already used.")
    return review
  }

  function stepFor(record: WorkflowRecord, stepID: string) {
    const step = record.view.steps.find((step) => step.id === stepID)
    if (!step) throw error("That step is not part of this guided workflow.")
    return step
  }

  function refreshStep(record: WorkflowRecord, step: GuidedStep) {
    const engineID = record.engineRuns.get(step.id)
    if (!engineID || record.cancelPending || !isActive(step)) return
    try {
      applyRun(step, host.engine.status(engineID))
      if (record.stopRequested && step.state === "running") {
        step.state = "stopping"
        step.diagnostic = stopUnconfirmed
      }
    } catch {
      step.state = "stopping"
      step.diagnostic = stopUnconfirmed
    }
  }

  function confirmDependency(record: WorkflowRecord, dependency: GuidedStep) {
    const engineID = record.engineRuns.get(dependency.id)
    try {
      if (!engineID) throw error(missingResult)
      const run = host.engine.status(engineID)
      if (run.state !== "completed" || !run.specialistReport) throw error(missingResult)
      applyRun(dependency, run)
      return dependency.state === "completed" && !verificationBlocks(dependency)
    } catch {
      dependency.state = "failed"
      dependency.diagnostic = missingResult
      return false
    }
  }

  function refresh(record: WorkflowRecord) {
    const { view } = record
    for (const step of view.steps) refreshStep(record, step)
    const active = view.steps.some(isActive)
    const stopped =
      record.stopRequested ||
      view.steps.some(
        (step) => step.state === "failed" || step.state === "cancelled" || verificationBlocks(step),
      )
    const next = view.steps.find(isPending)
    if (!stopped && !active && next) {
      // If the engine lost a prerequisite result (e.g. eviction), refuse to advance.
      for (const dependencyID of next.dependsOn) {
        const dependency = stepFor(record, dependencyID)
        if (dependency.state === "completed") confirmDependency(record, dependency)
      }
    }
    const halted =
      stopped || view.steps.some((step) => step.state === "failed" || verificationBlocks(step))
    for (const step of view.steps.filter(isPending)) {
      if (halted) {
        step.state = "blocked"
        step.diagnostic = "The workflow stopped before this step."
      } else {
        delete step.diagnostic
        step.state =
          !active &&
          step === next &&
          step.dependsOn.every((dependency) => stepFor(record, dependency).state === "completed")
            ? "ready"
            : "waiting"
      }
    }
    view.state = active
      ? "running"
      : halted
        ? "stopped"
        : view.steps.every((step) => step.state === "completed")
          ? "completed"
          : "ready"
  }

  function nextStep(record: WorkflowRecord, stepID: string) {
    refresh(record)
    const step = stepFor(record, stepID)
    if (step.state !== "ready" || !step.model)
      throw error("This step is not ready. Refresh the workflow and check its dependencies.")
    return step as GuidedStep & { model: string }
  }

  function makeRoom(sessionID: string) {
    const owned = [...workflows.values()].filter(({ view }) => view.sessionID === sessionID)
    if (workflows.size < maxWorkflows && owned.length < maxPerChat) return
    const oldestTerminal = owned.find((record) => {
      refresh(record)
      return (
        (record.view.state === "completed" || record.view.state === "stopped") &&
        !record.view.steps.some(commandMayStillRun)
      )
    })
    if (!oldestTerminal)
      throw error("The guided workflow limit was reached. No specialist was started.")
    workflows.delete(oldestTerminal.view.id)
    for (const [reviewID, review] of reviews)
      if (review.workflowID === oldestTerminal.view.id) reviews.delete(reviewID)
  }

  function requestStop(engineID: string) {
    const current = pendingStops.get(engineID)
    if (current) return current
    const stopping = Promise.resolve().then(() => host.engine.cancel(engineID))
    pendingStops.set(engineID, stopping)
    const release = () => pendingStops.delete(engineID)
    void stopping.then(release, release)
    return stopping
  }

  const unsubscribe = host.engine.subscribe?.(async (run) => {
    if (disposed) return
    for (const record of workflows.values()) {
      if (![...record.engineRuns.values()].includes(run.id)) continue
      refresh(record)
      await notify(record.view.sessionID)
    }
  })

  return {
    async state(raw: unknown, signal?: AbortSignal): Promise<GuidedState> {
      const sessionID = identifier(object(raw, ["sessionID"]).sessionID)
      await checkSession(sessionID, signal)
      expire()
      const visible = [...workflows.values()]
        .filter(({ view }) => view.sessionID === sessionID)
        .reverse()
      for (const record of visible) refresh(record)
      for (const record of visible) void archive(record).catch(() => undefined)
      return { sessionID, directory, workflows: visible.map(({ view }) => structuredClone(view)) }
    },

    async begin(raw: unknown, signal?: AbortSignal): Promise<{ id: string }> {
      const input = object(raw, ["sessionID", "draftID"])
      const sessionID = identifier(input.sessionID)
      const draftID = identifier(input.draftID)
      await checkSession(sessionID, signal)
      const draft = await host.draft(sessionID, draftID, signal)
      await checkSession(sessionID, signal)
      if (
        draft.id !== draftID ||
        draft.sessionID !== sessionID ||
        draft.directory !== directory ||
        now() >= draft.expiresAt
      )
        throw error("Workflow draft is not available in this chat or has expired.")
      if (!draft.steps.length || draft.steps.some((step) => !step.model || step.blocker))
        throw error(
          "This workflow has blocked model selections. Set compatible saved tiers and prepare a new draft.",
        )
      const existing = [...workflows.values()].find(
        ({ view }) => view.sessionID === sessionID && view.draftID === draftID,
      )
      if (existing) return { id: existing.view.id }
      const workflowID = `guided-${id()}`
      if (workflows.has(workflowID))
        throw error("Could not create a unique guided workflow. Try again.")
      makeRoom(sessionID)
      const record: WorkflowRecord = {
        view: {
          id: workflowID,
          draftID,
          title: draft.title,
          sessionID,
          directory,
          state: "ready",
          steps: draft.steps.map((step) => ({ ...structuredClone(step), state: "waiting" })),
        },
        engineRuns: new Map(),
        stopRequested: false,
        cancelPending: false,
      }
      refresh(record)
      workflows.set(workflowID, record)
      await notify(sessionID)
      return { id: workflowID }
    },

    async review(raw: unknown, signal?: AbortSignal): Promise<GuidedReview> {
      const input = object(raw, [
        "sessionID",
        "workflowID",
        "stepID",
        "includeDependencySummaries",
        "verification",
      ])
      const sessionID = identifier(input.sessionID)
      const workflowID = identifier(input.workflowID)
      const stepID = identifier(input.stepID)
      const include = input.includeDependencySummaries
      if (include !== undefined && typeof include !== "boolean") throw invalid()
      let verification
      try {
        verification = parseVerificationSpec(input.verification)
      } catch (cause) {
        if (cause instanceof VerificationError) throw error(cause.message)
        throw invalid()
      }
      await checkSession(sessionID, signal)
      const record = owned(sessionID, workflowID)
      const step = nextStep(record, stepID)
      const previousResults = include
        ? step.dependsOn.map((dependencyID) => {
            const dependency = stepFor(record, dependencyID)
            if (!dependency.runID || !dependency.summary) throw error(missingResult)
            return {
              stepID: dependencyID,
              runID: dependency.runID,
              summary: summarize(dependency.summary, 2000),
            }
          })
        : []
      expire()
      const reviewID = `guided-review-${id()}`
      if (reviews.has(reviewID)) throw error("Could not create a unique step review. Try again.")
      for (const [oldID, review] of reviews)
        if (review.workflowID === workflowID) reviews.delete(oldID)
      const review = {
        id: reviewID,
        workflowID,
        stepID,
        sessionID,
        directory,
        expiresAt: now() + reviewTTL,
        task: step.task,
        agent: step.agent,
        model: step.model,
        previousResults,
        ...(verification ? { verification } : {}),
      }
      reviews.set(reviewID, review)
      return structuredClone(review)
    },

    async approve(raw: unknown, signal?: AbortSignal): Promise<{ id: string }> {
      const input = object(raw, ["sessionID", "reviewID"])
      const sessionID = identifier(input.sessionID)
      const reviewID = identifier(input.reviewID)
      await checkSession(sessionID, signal)
      const review = ownedReview(sessionID, reviewID)
      const record = owned(sessionID, review.workflowID)
      const step = nextStep(record, review.stepID)
      reviews.delete(reviewID)
      if (review.verification) step.verification = structuredClone(review.verification)
      else delete step.verification
      delete step.verificationResult
      delete step.commandResult
      step.state = "starting"
      record.view.state = "running"
      await notify(sessionID)
      let planID: string | undefined
      try {
        const model = parseSelection(review.model)
        const handoff: HandoffPackage = {
          version: 1,
          objective: review.task,
          files: [],
          findings: [],
          constraints: [
            "Perform only the approved workflow step. Do not dispatch other tasks.",
            ...(review.verification?.summaryEquals !== undefined
              ? [
                  `The user will independently compare the full report summary for exact equality with the literal text after the next newline. Preserve its whitespace. This check does not prove the underlying work. Literal expected text:\n${review.verification.summaryEquals}`,
                ]
              : []),
          ],
          previousResults: review.previousResults.map(({ runID, summary }) => ({ runID, summary })),
          acceptanceChecks: [completionCheck],
        }
        const plan = await host.engine.preview({
          task: review.task,
          agent: step.agent,
          difficulty: step.difficulty,
          model,
          handoff,
          options: { maxRetries: 0, escalateFailedStep: false },
        })
        planID = plan.id
        await checkSession(sessionID, signal)
        if (step.state !== "starting" || record.stopRequested)
          throw error("This workflow step was cancelled before it started.")
        if (now() >= review.expiresAt)
          throw error("Step review expired before execution. Review it again.")
        if (
          plan.models.length !== 1 ||
          !plan.models[0] ||
          formatSelection(plan.models[0]) !== review.model
        )
          throw error("The approved model could not be preserved. No specialist was started.")
        // Recheck dependencies after async planning, without authorizing any change to the reviewed context.
        for (const dependencyID of step.dependsOn) {
          const dependency = stepFor(record, dependencyID)
          if (!confirmDependency(record, dependency)) throw error(missingResult)
        }
        const run = host.engine.start(planID, { approved: true })
        planID = undefined
        record.engineRuns.set(step.id, run.id)
        // Do not disclose a legacy terminal engine identifier in a guided DTO or handoff.
        step.runID = `guided-run-${review.id}`
        applyRun(step, run)
      } catch (cause) {
        if (planID) host.engine.discard(planID)
        if (step.state === "starting") {
          if (signal?.aborted || now() >= review.expiresAt || disposed) step.state = "waiting"
          else {
            step.state = "failed"
            step.diagnostic =
              "The approved step could not start. Check the model connection and prepare a fresh draft."
          }
        }
        refresh(record)
        await notify(sessionID)
        if (cause instanceof DesktopControlError) throw cause
        checkOpen(signal)
        throw error(
          "The approved step could not start. Check the model connection and prepare a fresh draft.",
        )
      }
      refresh(record)
      await notify(sessionID)
      return { id: record.view.id }
    },

    async dismiss(raw: unknown, signal?: AbortSignal): Promise<{ id: string }> {
      const input = object(raw, ["sessionID", "reviewID"])
      const sessionID = identifier(input.sessionID)
      const reviewID = identifier(input.reviewID)
      await checkSession(sessionID, signal)
      ownedReview(sessionID, reviewID)
      reviews.delete(reviewID)
      return { id: reviewID }
    },

    async cancel(raw: unknown, signal?: AbortSignal): Promise<{ id: string }> {
      const input = object(raw, ["sessionID", "workflowID", "stepID"])
      const sessionID = identifier(input.sessionID)
      const workflowID = identifier(input.workflowID)
      const stepID = identifier(input.stepID)
      await checkSession(sessionID, signal)
      const record = owned(sessionID, workflowID)
      refresh(record)
      const step = stepFor(record, stepID)
      if (!isActive(step) || record.cancelPending)
        throw error("There is no available active step to cancel. Refresh the workflow.")
      record.stopRequested = true
      const engineID = record.engineRuns.get(step.id)
      if (!engineID) {
        step.state = "cancelled"
        step.diagnostic = "The step was cancelled before it started."
      } else {
        record.cancelPending = true
        step.state = "stopping"
        step.diagnostic = stopUnconfirmed
        try {
          const result = await requestStop(engineID)
          applyRun(step, result)
          if (result.state === "running") {
            step.state = "stopping"
            step.diagnostic = stopUnconfirmed
          }
        } catch {
          step.state = "stopping"
          step.diagnostic = stopUnconfirmed
        } finally {
          record.cancelPending = false
        }
      }
      refresh(record)
      await notify(sessionID)
      return { id: workflowID }
    },

    /** A command adapter must obtain this target before asking for native shell approval. */
    async commandTarget(raw: unknown, signal?: AbortSignal): Promise<CommandVerificationTarget> {
      const input = object(raw, ["sessionID", "workflowID", "stepID"])
      const sessionID = identifier(input.sessionID)
      const workflowID = identifier(input.workflowID)
      const stepID = identifier(input.stepID)
      await checkSession(sessionID, signal)
      const record = owned(sessionID, workflowID)
      refresh(record)
      const step = stepFor(record, stepID)
      try {
        const engineID = record.engineRuns.get(step.id)
        if (!engineID) throw error(missingResult)
        applyRun(step, host.engine.status(engineID))
      } catch {
        throw error("The completed specialist result is unavailable. No command may start.")
      }
      if (
        record.stopRequested ||
        step.state !== "completed" ||
        !step.runID ||
        !step.verification?.command
      )
        throw error("This step is not available for an independent command check.")
      if (
        step.verification.summaryEquals !== undefined &&
        verifySummary(step.verification, step.summary).status !== "passed"
      )
        throw error("The required summary check did not pass. No verification command may start.")
      return {
        sessionID,
        directory,
        workflowID,
        stepID,
        runID: step.runID,
        command: step.verification.command,
      }
    },

    /** Only locally observed native-shell evidence may call this internal method. */
    async recordCommandResult(
      target: CommandVerificationTarget,
      result: CommandVerificationResult,
      signal?: AbortSignal,
    ) {
      await checkSession(target.sessionID, signal)
      const record = owned(target.sessionID, target.workflowID)
      refresh(record)
      const step = stepFor(record, target.stepID)
      if (
        target.directory !== directory ||
        step.runID !== target.runID ||
        step.state !== "completed" ||
        !step.verification?.command ||
        step.verification.command !== target.command ||
        result.command !== target.command ||
        result.source !== "native-shell" ||
        (result.status === "passed" &&
          (result.exitCode !== 0 || !result.shellID || !result.ticketID)) ||
        (step.commandResult?.ticketID !== undefined &&
          result.ticketID !== step.commandResult.ticketID) ||
        (step.commandResult &&
          ["passed", "failed", "cancelled"].includes(step.commandResult.status) &&
          JSON.stringify(step.commandResult) !== JSON.stringify(result))
      )
        throw error("The independent command result does not match the approved step.")
      step.commandResult = structuredClone(result)
      const engineID = record.engineRuns.get(step.id)
      if (!engineID) throw error(missingResult)
      applyRun(step, host.engine.status(engineID))
      refresh(record)
      await notify(target.sessionID)
    },

    async dispose() {
      if (disposed) return
      disposed = true
      unsubscribe?.()
      const beforeStop = [...workflows.values()].map((record) => {
        refresh(record)
        return archive(record)
      })
      const ownedRuns = [...workflows.values()].flatMap(({ view, engineRuns }) =>
        view.steps.filter(isActive).flatMap((step) => engineRuns.get(step.id) ?? []),
      )
      reviews.clear()
      // Persistence may be slow or unavailable; never delay an owned-session stop
      // behind a storage write. The immutable pre-stop observations are queued.
      await Promise.allSettled(ownedRuns.map(requestStop))
      const afterStop = [...workflows.values()].map((record) => {
        refresh(record)
        return archive(record)
      })
      await Promise.allSettled([...beforeStop, ...afterStop])
      workflows.clear()
    },
  }
}
