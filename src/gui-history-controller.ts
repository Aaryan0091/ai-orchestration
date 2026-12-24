import { type DesktopScope, scopeError } from "./gui-controller.ts"
import { unwrapRoutingReply } from "./rpc.ts"
import type { WorkflowHistoryEntry, WorkflowHistoryState } from "./workflow-history-rpc.ts"

export type HistoryRequest =
  | { method: "state"; sessionID: string }
  | { method: "settings"; sessionID: string; enabled: boolean; retentionDays: 7 | 30 | 90 }
  | { method: "remove"; sessionID: string; id: string }
  | { method: "clear"; sessionID: string }
  | { method: "reset"; sessionID: string; confirm: true }

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown, max = 8000): value is string =>
  typeof value === "string" && value.length <= max && !value.includes("\0")
const id = (value: unknown) => text(value, 200) && value.length > 0 && !/\s/.test(value)
const optional = (value: unknown, validate: (value: unknown) => boolean) =>
  value === undefined || validate(value)
const choice = (value: unknown, choices: readonly unknown[]) => choices.includes(value)
const list = (value: unknown, max: number, validate: (value: unknown) => boolean) =>
  Array.isArray(value) && value.length <= max && value.every(validate)

function report(value: unknown) {
  return (
    record(value) &&
    value.version === 1 &&
    text(value.summary) &&
    list(value.findings, 20, (entry) => text(entry)) &&
    list(value.evidence, 20, (entry) => text(entry)) &&
    list(value.limitations, 20, (entry) => text(entry)) &&
    list(
      value.checks,
      20,
      (check) =>
        record(check) &&
        text(check.check) &&
        choice(check.status, ["passed", "failed", "not-run"]) &&
        text(check.details),
    )
  )
}

function step(value: unknown) {
  return (
    record(value) &&
    id(value.id) &&
    text(value.task, 20000) &&
    choice(value.agent, [
      "explorer",
      "planner",
      "builder",
      "debugger",
      "reviewer",
      "verifier",
      "visualizer",
    ]) &&
    choice(value.difficulty, ["easy", "medium", "hard"]) &&
    choice(value.tier, ["small", "mid", "big"]) &&
    choice(value.state, [
      "ready",
      "waiting",
      "starting",
      "running",
      "stopping",
      "completed",
      "failed",
      "cancelled",
      "blocked",
      "interrupted",
    ]) &&
    optional(value.model, (entry) => text(entry, 1000)) &&
    optional(value.runID, id) &&
    optional(value.summary, (entry) => text(entry)) &&
    optional(value.report, report) &&
    optional(value.verificationStatus, (entry) =>
      choice(entry, ["passed", "failed", "unverified"]),
    ) &&
    optional(
      value.command,
      (command) =>
        record(command) &&
        choice(command.status, [
          "pending",
          "running",
          "passed",
          "failed",
          "unverified",
          "cancelled",
        ]) &&
        optional(command.shellID, id) &&
        optional(command.exitCode, (entry) => Number.isSafeInteger(entry)),
    ) &&
    list(
      value.sessions,
      16,
      (session) =>
        record(session) &&
        id(session.sessionID) &&
        text(session.model, 1000) &&
        choice(session.availability, ["available", "missing", "unknown"]) &&
        optional(session.outcome, (entry) => choice(entry, ["succeeded", "failed", "interrupted"])),
    )
  )
}

function entry(value: unknown, scope: DesktopScope) {
  return (
    record(value) &&
    value.sessionID === scope.sessionID &&
    value.directory === scope.directory &&
    id(value.id) &&
    text(value.title, 2000) &&
    choice(value.state, ["ready", "running", "completed", "stopped", "interrupted"]) &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    value.createdAt >= 0 &&
    typeof value.updatedAt === "number" &&
    Number.isFinite(value.updatedAt) &&
    value.updatedAt >= 0 &&
    typeof value.recovered === "boolean" &&
    list(value.steps, 12, step)
  )
}

/** Saved history is display data only. This controller has no execution/approval API. */
export function createHistoryActions(
  scope: DesktopScope,
  active: () => boolean,
  call: (input: HistoryRequest) => Promise<unknown>,
) {
  const { sessionID, directory } = scope
  const owns = (entry: WorkflowHistoryEntry) =>
    entry.sessionID === sessionID && entry.directory === directory

  async function request(input: HistoryRequest): Promise<WorkflowHistoryState> {
    if (!active()) throw scopeError()
    const value = unwrapRoutingReply(await call(input))
    if (!active()) throw scopeError()
    if (
      !record(value) ||
      value.sessionID !== sessionID ||
      value.directory !== directory ||
      typeof value.enabled !== "boolean" ||
      !choice(value.storageStatus, ["ready", "unavailable", "corrupt"]) ||
      !choice(value.retentionDays, [7, 30, 90]) ||
      !optional(value.warning, (warning) => text(warning)) ||
      !list(value.entries, 50, (item) => entry(item, scope))
    )
      throw new Error("Saved workflow history did not match this chat/project. Refresh the panel.")
    const result = structuredClone(value) as unknown as WorkflowHistoryState
    if (
      result.storageStatus === "ready" &&
      ((input.method === "settings" &&
        (result.enabled !== input.enabled || result.retentionDays !== input.retentionDays)) ||
        (input.method === "remove" && result.entries.some((item) => item.id === input.id)) ||
        (input.method === "clear" && result.entries.length > 0) ||
        (input.method === "reset" && (result.enabled || result.entries.length > 0)))
    )
      throw new Error("The history change was not confirmed. Refresh before making another change.")
    return result
  }

  return {
    state: () => request({ method: "state", sessionID }),
    settings: (enabled: boolean, retentionDays: 7 | 30 | 90) => {
      if (typeof enabled !== "boolean" || ![7, 30, 90].includes(retentionDays))
        throw new Error("Select a supported history retention period.")
      return request({ method: "settings", sessionID, enabled, retentionDays })
    },
    remove: (entry: WorkflowHistoryEntry) => {
      if (!owns(entry)) throw scopeError()
      return request({ method: "remove", sessionID, id: entry.id })
    },
    clear: () => request({ method: "clear", sessionID }),
    reset: () => request({ method: "reset", sessionID, confirm: true }),
  }
}
