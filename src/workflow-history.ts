import { DesktopControlError } from "./desktop-controls.ts"
import { SPECIALIST_ROLES, type TaskRun } from "./execution.ts"
import type { GuidedWorkflow } from "./guided-rpc.ts"
import type { SpecialistReport } from "./handoffs.ts"
import { formatSelection } from "./routing.ts"
import type {
  HistoryRetentionDays,
  HistorySession,
  HistoryStep,
  HistoryWorkflow,
  WorkflowHistoryState,
} from "./workflow-history-rpc.ts"

const maxEntries = 50
const maxBytes = 1_000_000
const maxEntryBytes = 200_000
const truncationMarker =
  "History copy truncated to fit its storage budget. Omitted text is not a new verification result."
const oversizedEntry =
  "One workflow history snapshot could not fit its storage budget without losing session references or execution metadata. It was not saved; other workflow history remains available."
const day = 86_400_000
const unavailable =
  "Workflow history storage is unavailable. Changes were not confirmed saved. Nothing will be replayed. Refresh to retry reading storage."
const unconfirmedWrite =
  "A workflow history write was not confirmed saved. The last persisted data may be older than shown. No task will be replayed; review settings or refresh before relying on saved history."
const corrupt =
  "Saved workflow history has an unsupported or invalid format. It has not been overwritten. Use the separately confirmed project history reset to discard it."
const invalid = () =>
  new DesktopControlError(
    "Invalid workflow history request. Refresh this chat and review the fields.",
  )

interface Envelope {
  version: 1
  directory: string
  enabled: boolean
  retentionDays: HistoryRetentionDays
  entries: HistoryWorkflow[]
}

export interface WorkflowHistoryHost {
  directory: string
  read(): Promise<unknown>
  write(value: unknown): Promise<void>
  session(sessionID: string): Promise<{ location: { directory: string }; outcome?: string }>
  changed?(sessionID: string): Promise<void>
  now?(): number
}

export interface WorkflowHistoryRecord {
  workflow: GuidedWorkflow
  runs: readonly { stepID: string; run: TaskRun }[]
}

function object(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid()
  if (Object.keys(raw).some((key) => !allowed.includes(key))) throw invalid()
  return raw as Record<string, unknown>
}

function text(raw: unknown, max: number, empty = false): string {
  if (typeof raw !== "string" || (!empty && !raw.trim()) || raw.length > max || raw.includes("\0"))
    throw invalid()
  return raw
}

function identifier(raw: unknown): string {
  const value = text(raw, 200)
  if (/\s/.test(value)) throw invalid()
  return value
}

function oneOf<T extends string | number>(raw: unknown, values: readonly T[]): T {
  if (!values.includes(raw as T)) throw invalid()
  return raw as T
}

function list(raw: unknown, max: number): unknown[] {
  if (!Array.isArray(raw) || raw.length > max) throw invalid()
  return raw
}

function timestamp(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) throw invalid()
  return raw
}

function bytes(raw: unknown): number {
  return new TextEncoder().encode(JSON.stringify(raw)).byteLength
}

/** Best-effort defense only. User-supplied narrative may still contain sensitive data. */
function redact(value: string, max: number): string {
  return value
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,})\b/g,
      "[REDACTED CREDENTIAL]",
    )
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]{12,}/gi, "[REDACTED AUTHORIZATION]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(/\0/g, "")
    .slice(0, max)
}

function parseReport(raw: unknown): SpecialistReport {
  const value = object(raw, ["version", "summary", "findings", "evidence", "checks", "limitations"])
  if (value.version !== 1) throw invalid()
  const strings = (field: unknown) => list(field, 5).map((item) => text(item, 500, true))
  return {
    version: 1,
    summary: text(value.summary, 2000, true),
    findings: strings(value.findings),
    evidence: strings(value.evidence),
    limitations: strings(value.limitations),
    checks: list(value.checks, 5).map((item) => {
      const check = object(item, ["check", "status", "details"])
      return {
        check: text(check.check, 500, true),
        status: oneOf(check.status, ["passed", "failed", "not-run"]),
        details: text(check.details, 500, true),
      }
    }),
  }
}

function projectReport(report: SpecialistReport): SpecialistReport {
  const strings = (items: string[]) => items.slice(0, 5).map((item) => redact(item, 500))
  return {
    version: 1,
    summary: redact(report.summary, 2000),
    findings: strings(report.findings),
    evidence: strings(report.evidence),
    limitations: strings(report.limitations),
    checks: report.checks.slice(0, 5).map((check) => ({
      check: redact(check.check, 500),
      status: check.status,
      details: redact(check.details, 500),
    })),
  }
}

function shorten(value: string, limit: number) {
  if (value.length <= limit) return value
  // Do not split an astral character when reducing a UTF-16 bounded narrative.
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")
}

/** Reduce optional narrative deterministically before enforcing the UTF-8 entry budget.
 * IDs, model choices, state, verification outcomes and native session references survive.
 */
function fitEntryBudget(entry: HistoryWorkflow): boolean {
  if (bytes(entry) <= maxEntryBytes) return true
  for (const [reportLimit, summaryLimit, taskLimit] of [
    [250, 1000, 500],
    [100, 500, 200],
    [0, 128, 80],
    [0, 0, 32],
  ] as const) {
    entry.title = shorten(entry.title, Math.max(taskLimit, 32))
    for (const step of entry.steps) {
      step.task = shorten(step.task, taskLimit) || "[History task text omitted]"
      if (step.summary !== undefined) step.summary = shorten(step.summary, summaryLimit)
      const report = step.report
      if (!report) continue
      report.summary = shorten(report.summary, summaryLimit)
      report.findings = report.findings.map((value) => shorten(value, reportLimit))
      report.evidence = report.evidence.map((value) => shorten(value, reportLimit))
      report.checks = report.checks.map((check) => ({
        ...check,
        check: shorten(check.check, reportLimit),
        details: shorten(check.details, reportLimit),
      }))
      report.limitations = [
        truncationMarker,
        ...report.limitations
          .filter((value) => value !== truncationMarker)
          .slice(0, 4)
          .map((value) => shorten(value, reportLimit)),
      ]
    }
    if (bytes(entry) <= maxEntryBytes) return true
  }
  // An unusually large essential-metadata projection is withheld, not mislabelled
  // as corrupt project storage and not made smaller by silently dropping references.
  return false
}

function parseSession(raw: unknown): HistorySession {
  const value = object(raw, ["sessionID", "model", "availability", "outcome"])
  return {
    sessionID: identifier(value.sessionID),
    model: text(value.model, 500),
    availability: oneOf(value.availability, ["available", "missing", "unknown"]),
    ...(value.outcome === undefined
      ? {}
      : { outcome: oneOf(value.outcome, ["succeeded", "failed", "interrupted"] as const) }),
  }
}

function parseStep(raw: unknown): HistoryStep {
  const value = object(raw, [
    "id",
    "task",
    "agent",
    "difficulty",
    "tier",
    "model",
    "state",
    "runID",
    "summary",
    "report",
    "verificationStatus",
    "command",
    "sessions",
  ])
  const step: HistoryStep = {
    id: identifier(value.id),
    task: text(value.task, 1000),
    agent: oneOf(value.agent, SPECIALIST_ROLES),
    difficulty: oneOf(value.difficulty, ["easy", "medium", "hard"]),
    tier: oneOf(value.tier, ["small", "mid", "big"]),
    state: oneOf(value.state, [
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
    ]),
    sessions: list(value.sessions, 16).map(parseSession),
  }
  if (value.model !== undefined) step.model = text(value.model, 500)
  if (value.runID !== undefined) step.runID = identifier(value.runID)
  if (value.summary !== undefined) step.summary = text(value.summary, 2000, true)
  if (value.report !== undefined) step.report = parseReport(value.report)
  if (value.verificationStatus !== undefined)
    step.verificationStatus = oneOf(value.verificationStatus, ["passed", "failed", "unverified"])
  if (value.command !== undefined) {
    const command = object(value.command, ["status", "shellID", "exitCode"])
    step.command = {
      status: oneOf(command.status, [
        "pending",
        "running",
        "passed",
        "failed",
        "unverified",
        "cancelled",
      ]),
    }
    if (command.shellID !== undefined) step.command.shellID = identifier(command.shellID)
    if (command.exitCode !== undefined) {
      if (typeof command.exitCode !== "number" || !Number.isSafeInteger(command.exitCode))
        throw invalid()
      step.command.exitCode = command.exitCode
    }
    if (step.command.status === "passed" && (step.command.exitCode !== 0 || !step.command.shellID))
      throw invalid()
  }
  return step
}

function parseEntry(raw: unknown, directory: string): HistoryWorkflow {
  const value = object(raw, [
    "id",
    "title",
    "sessionID",
    "directory",
    "state",
    "createdAt",
    "updatedAt",
    "recovered",
    "steps",
  ])
  if (value.directory !== directory || typeof value.recovered !== "boolean") throw invalid()
  const entry: HistoryWorkflow = {
    id: identifier(value.id),
    title: text(value.title, 120),
    sessionID: identifier(value.sessionID),
    directory,
    state: oneOf(value.state, ["ready", "running", "completed", "stopped", "interrupted"]),
    createdAt: timestamp(value.createdAt),
    updatedAt: timestamp(value.updatedAt),
    recovered: value.recovered,
    steps: list(value.steps, 12).map(parseStep),
  }
  if (
    !entry.steps.length ||
    entry.updatedAt < entry.createdAt ||
    new Set(entry.steps.map((step) => step.id)).size !== entry.steps.length ||
    bytes(entry) > maxEntryBytes
  )
    throw invalid()
  return entry
}

function parseEnvelope(raw: unknown, directory: string): Envelope {
  if (bytes(raw) > maxBytes) throw invalid()
  const value = object(raw, ["version", "directory", "enabled", "retentionDays", "entries"])
  if (value.version !== 1 || value.directory !== directory || typeof value.enabled !== "boolean")
    throw invalid()
  const entries = list(value.entries, maxEntries).map((item) => parseEntry(item, directory))
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) throw invalid()
  return {
    version: 1,
    directory,
    enabled: value.enabled,
    retentionDays: oneOf(value.retentionDays, [7, 30, 90]),
    entries,
  }
}

function recoveredEntry(entry: HistoryWorkflow): HistoryWorkflow {
  const result = structuredClone(entry)
  result.recovered = true
  // Last-known live states are not proof that work stopped, completed or is safe to replay.
  if (result.state === "running" || result.state === "ready") result.state = "interrupted"
  for (const step of result.steps) {
    if (["starting", "running", "stopping"].includes(step.state)) step.state = "interrupted"
    if (step.command && ["pending", "running"].includes(step.command.status)) {
      step.command.status = "unverified"
      step.verificationStatus = "unverified"
    }
    for (const session of step.sessions) {
      session.availability = "unknown"
      delete session.outcome
    }
  }
  return result
}

/** Storage is an opt-in display archive. It is never fed into the execution engine. */
export function createWorkflowHistory(host: WorkflowHistoryHost) {
  const now = host.now ?? Date.now
  const defaults = (): Envelope => ({
    version: 1,
    directory: host.directory,
    enabled: false,
    retentionDays: 30,
    entries: [],
  })
  let data = defaults()
  let loaded = false
  let storageStatus: WorkflowHistoryState["storageStatus"] = "ready"
  let warning: string | undefined
  let writeUnconfirmed = false
  let paused = false
  let settingsEpoch = 0
  let nextSettingsIntent = 0
  let acceptedSettingsIntent = 0
  let pending: Promise<void> = Promise.resolve()
  const recording = new Set<Promise<void>>()
  const forgotten = new Set<string>()
  const observations = new Map<
    string,
    {
      observedAt: number
      value: Pick<HistorySession, "availability" | "outcome">
    }
  >()

  function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = pending.then(action)
    pending = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  async function load() {
    let raw: unknown
    try {
      raw = await host.read()
    } catch {
      storageStatus = "unavailable"
      warning = unavailable
      return
    }
    try {
      const stored = raw === undefined ? defaults() : parseEnvelope(raw, host.directory)
      data = { ...stored, entries: stored.entries.map(recoveredEntry) }
      storageStatus = "ready"
      warning = writeUnconfirmed ? unconfirmedWrite : undefined
    } catch {
      storageStatus = "corrupt"
      warning = corrupt
    }
    loaded = true
  }

  async function initialize() {
    await serial(async () => {
      if (!loaded || storageStatus === "unavailable") await load()
    })
  }

  async function checkSession(sessionID: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    try {
      const session = await host.session(sessionID)
      if (session.location.directory !== host.directory) throw invalid()
    } catch {
      throw new DesktopControlError(
        "Could not confirm this workflow history chat belongs to this project.",
      )
    }
    signal?.throwIfAborted()
  }

  async function changed(sessionID: string) {
    try {
      await host.changed?.(sessionID)
    } catch {
      /* UI notification is not a storage acknowledgement. */
    }
  }

  function prune(next: Envelope): string[] {
    const removed: string[] = []
    next.entries = next.entries
      .filter((entry) => {
        const retain =
          !forgotten.has(entry.id) && entry.updatedAt >= now() - next.retentionDays * day
        if (!retain) removed.push(entry.id)
        return retain
      })
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    while (next.entries.length > maxEntries || bytes(next) > maxBytes) {
      const entry = next.entries.pop()
      if (!entry) break
      removed.push(entry.id)
    }
    return removed
  }

  function pruneObservations() {
    const retained = new Set(
      data.entries.flatMap((entry) =>
        entry.steps.flatMap((step) => step.sessions.map((session) => session.sessionID)),
      ),
    )
    for (const id of observations.keys()) if (!retained.has(id)) observations.delete(id)
  }

  async function save(next: Envelope, removed: string[] = []): Promise<boolean> {
    try {
      await host.write(structuredClone(next))
      data = next
      pruneObservations()
      for (const id of removed) forgotten.add(id)
      storageStatus = "ready"
      warning = undefined
      writeUnconfirmed = false
      return true
    } catch {
      storageStatus = "unavailable"
      warning = unavailable
      writeUnconfirmed = true
      return false
    }
  }

  function requireReadable() {
    if (storageStatus !== "ready") throw new DesktopControlError(warning ?? unavailable)
  }

  function view(sessionID: string): WorkflowHistoryState {
    const entries = data.entries
      .filter(
        (entry) =>
          entry.sessionID === sessionID &&
          !forgotten.has(entry.id) &&
          entry.updatedAt >= now() - data.retentionDays * day,
      )
      .map((entry) => structuredClone(entry))
    return {
      sessionID,
      directory: host.directory,
      enabled: data.enabled && !paused && storageStatus === "ready",
      retentionDays: data.retentionDays,
      storageStatus,
      entries: storageStatus === "corrupt" ? [] : entries,
      ...(warning ? { warning } : {}),
    }
  }

  async function reconcile(state: WorkflowHistoryState): Promise<WorkflowHistoryState> {
    // Bounded read-only session metadata reconciliation; never fetch transcripts or prompt models.
    // This runs outside the write queue; slow metadata reads cannot delay execution capture.
    const references = state.entries.flatMap((entry) =>
      entry.steps.flatMap((step) => step.sessions),
    )
    const ids = [...new Set(references.map((session) => session.sessionID))]
      .filter((id) => {
        const cached = observations.get(id)
        return !cached || now() - cached.observedAt >= (cached.value.outcome ? 300_000 : 10_000)
      })
      // Unseen and oldest-observed references go first, even when every refresh
      // happens after the cache TTL. Missing outcomes must not starve later IDs.
      .sort(
        (a, b) => (observations.get(a)?.observedAt ?? -1) - (observations.get(b)?.observedAt ?? -1),
      )
      .slice(0, 4)
    await Promise.all(
      ids.map(async (id) => {
        // Reserve this observation before awaiting I/O so concurrent refreshes are fair too.
        observations.set(id, { observedAt: now(), value: { availability: "unknown" } })
        try {
          const current = await host.session(id)
          observations.set(id, {
            observedAt: now(),
            value:
              current.location.directory === host.directory
                ? {
                    availability: "available",
                    ...(["succeeded", "failed", "interrupted"].includes(current.outcome ?? "")
                      ? {
                          outcome: current.outcome as Exclude<HistorySession["outcome"], undefined>,
                        }
                      : {}),
                  }
                : { availability: "missing" },
          })
        } catch {
          observations.set(id, { observedAt: now(), value: { availability: "unknown" } })
        }
      }),
    )
    for (const session of references) {
      session.availability = "unknown"
      delete session.outcome
      Object.assign(session, observations.get(session.sessionID)?.value)
    }
    pruneObservations()
    return state
  }

  return {
    initialize,
    async state(raw: unknown, signal?: AbortSignal) {
      const sessionID = identifier(object(raw, ["sessionID"]).sessionID)
      await checkSession(sessionID, signal)
      await initialize()
      const snapshot = await serial(async () => {
        if (storageStatus === "ready") {
          const next = structuredClone(data)
          const removed = prune(next)
          if (removed.length) await save(next, removed)
        }
        signal?.throwIfAborted()
        return view(sessionID)
      })
      const result = await reconcile(snapshot)
      signal?.throwIfAborted()
      return result
    },
    async settings(raw: unknown, signal?: AbortSignal) {
      const input = object(raw, ["sessionID", "enabled", "retentionDays"])
      const sessionID = identifier(input.sessionID)
      if (typeof input.enabled !== "boolean") throw invalid()
      const enabled = input.enabled
      const retentionDays = oneOf(input.retentionDays, [7, 30, 90] as const)
      // Invocation order is captured before scope validation can complete out of order.
      const intent = ++nextSettingsIntent
      await checkSession(sessionID, signal)
      if (intent < acceptedSettingsIntent) return serial(async () => view(sessionID))
      acceptedSettingsIntent = intent
      // Opt-out is immediate in this plugin instance even if its durable write later fails.
      settingsEpoch++
      if (!enabled) paused = true
      await initialize()
      return serial(async () => {
        if (intent !== acceptedSettingsIntent) return view(sessionID)
        requireReadable()
        signal?.throwIfAborted()
        const next = { ...structuredClone(data), enabled, retentionDays }
        const removed = prune(next)
        if ((await save(next, removed)) && intent === acceptedSettingsIntent) paused = !enabled
        await changed(sessionID)
        return view(sessionID)
      })
    },
    async remove(raw: unknown, signal?: AbortSignal) {
      const input = object(raw, ["sessionID", "id"])
      const sessionID = identifier(input.sessionID)
      const id = identifier(input.id)
      await checkSession(sessionID, signal)
      await initialize()
      return serial(async () => {
        requireReadable()
        signal?.throwIfAborted()
        if (!data.entries.some((entry) => entry.id === id && entry.sessionID === sessionID))
          throw new DesktopControlError(
            "That workflow history entry is not available in this chat.",
          )
        forgotten.add(id)
        const next = structuredClone(data)
        next.entries = next.entries.filter((entry) => entry.id !== id)
        await save(next, [id])
        await changed(sessionID)
        return view(sessionID)
      })
    },
    async clear(raw: unknown, signal?: AbortSignal) {
      const sessionID = identifier(object(raw, ["sessionID"]).sessionID)
      await checkSession(sessionID, signal)
      await initialize()
      return serial(async () => {
        requireReadable()
        signal?.throwIfAborted()
        const removed = data.entries
          .filter((entry) => entry.sessionID === sessionID)
          .map((entry) => entry.id)
        for (const id of removed) forgotten.add(id)
        const next = structuredClone(data)
        next.entries = next.entries.filter((entry) => entry.sessionID !== sessionID)
        await save(next, removed)
        await changed(sessionID)
        return view(sessionID)
      })
    },
    async reset(raw: unknown, signal?: AbortSignal) {
      const input = object(raw, ["sessionID", "confirm"])
      const sessionID = identifier(input.sessionID)
      if (input.confirm !== true) throw invalid()
      const intent = ++nextSettingsIntent
      await checkSession(sessionID, signal)
      if (intent < acceptedSettingsIntent) return serial(async () => view(sessionID))
      acceptedSettingsIntent = intent
      settingsEpoch++
      paused = true
      await initialize()
      return serial(async () => {
        if (intent !== acceptedSettingsIntent) return view(sessionID)
        signal?.throwIfAborted()
        for (const entry of data.entries) forgotten.add(entry.id)
        if (
          await save(
            defaults(),
            data.entries.map((entry) => entry.id),
          )
        )
          loaded = true
        await changed(sessionID)
        return view(sessionID)
      })
    },
    record(input: WorkflowHistoryRecord) {
      const epoch = settingsEpoch
      const optedOut = loaded && (!data.enabled || paused)
      const operation = (async () => {
        // Execution never fails or replays because recording is unavailable.
        try {
          // Capture the observer's immutable version before any queued storage awaits.
          const snapshot = structuredClone(input)
          await initialize()
          await serial(async () => {
            const workflow = snapshot.workflow
            if (
              optedOut ||
              epoch !== settingsEpoch ||
              paused ||
              !data.enabled ||
              storageStatus !== "ready" ||
              workflow.directory !== host.directory ||
              forgotten.has(workflow.id)
            )
              return
            const previous = data.entries.find((entry) => entry.id === workflow.id)
            if (previous && previous.sessionID !== workflow.sessionID) return
            const runs = new Map(snapshot.runs.map(({ stepID, run }) => [stepID, run]))
            const entry: HistoryWorkflow = {
              id: workflow.id,
              title: redact(workflow.title, 120),
              sessionID: workflow.sessionID,
              directory: host.directory,
              state: workflow.state,
              createdAt: previous?.createdAt ?? now(),
              updatedAt: now(),
              recovered: false,
              steps: workflow.steps.map((step): HistoryStep => {
                const run = runs.get(step.id)
                const saved = previous?.steps.find((item) => item.id === step.id)
                return {
                  id: step.id,
                  task: redact(step.task, 1000),
                  agent: step.agent,
                  difficulty: step.difficulty,
                  tier: step.tier,
                  state: step.state,
                  ...(step.model ? { model: step.model } : {}),
                  ...(step.runID ? { runID: step.runID } : {}),
                  ...(step.summary !== undefined ? { summary: redact(step.summary, 2000) } : {}),
                  ...(run?.specialistReport
                    ? { report: projectReport(run.specialistReport) }
                    : saved?.report
                      ? { report: structuredClone(saved.report) }
                      : {}),
                  ...(step.verificationResult
                    ? { verificationStatus: step.verificationResult.status }
                    : {}),
                  ...(step.commandResult
                    ? {
                        command: {
                          status: step.commandResult.status,
                          ...(step.commandResult.shellID
                            ? { shellID: step.commandResult.shellID }
                            : {}),
                          ...(step.commandResult.exitCode === undefined
                            ? {}
                            : { exitCode: step.commandResult.exitCode }),
                        },
                      }
                    : {}),
                  sessions: run
                    ? run.attempts
                        .filter((attempt) => !!attempt.sessionID)
                        .slice(0, 16)
                        .map((attempt) => ({
                          sessionID: attempt.sessionID!,
                          model: formatSelection(attempt.model),
                          availability: "unknown",
                        }))
                    : structuredClone(saved?.sessions ?? []),
                }
              }),
            }
            if (!fitEntryBudget(entry)) {
              warning = oversizedEntry
              await changed(workflow.sessionID)
              return
            }
            parseEntry(entry, host.directory)
            // State reads and sibling notifications must not renew retention or flood writes.
            const content = (value: HistoryWorkflow) => {
              const {
                createdAt: _created,
                updatedAt: _updated,
                recovered: _recovered,
                ...rest
              } = value
              return JSON.stringify(rest)
            }
            if (previous && content(previous) === content(entry)) return
            const next = structuredClone(data)
            next.entries = [entry, ...next.entries.filter((item) => item.id !== entry.id)]
            const removed = prune(next)
            await save(next, removed)
            await changed(workflow.sessionID)
          })
        } catch {
          storageStatus = "unavailable"
          warning = unavailable
        }
      })()
      recording.add(operation)
      void operation.finally(() => recording.delete(operation))
      return operation
    },
    async flush() {
      // Includes record calls still between initialization and their queued write.
      while (recording.size) await Promise.all([...recording])
      await pending
    },
  }
}
