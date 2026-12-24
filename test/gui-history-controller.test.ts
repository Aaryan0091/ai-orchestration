import { expect, test } from "bun:test"
import type { DesktopScope } from "../src/gui-controller.ts"
import { createHistoryActions, type HistoryRequest } from "../src/gui-history-controller.ts"
import type { WorkflowHistoryEntry, WorkflowHistoryState } from "../src/workflow-history-rpc.ts"

const scope: DesktopScope = { serverID: "local", sessionID: "chat-a", directory: "/project-a" }
const entry: WorkflowHistoryEntry = {
  id: "guided-one",
  title: "A saved workflow",
  sessionID: scope.sessionID,
  directory: scope.directory,
  state: "interrupted",
  createdAt: 1,
  updatedAt: 2,
  recovered: true,
  steps: [
    {
      id: "one",
      task: "Return a report",
      agent: "explorer",
      difficulty: "easy",
      tier: "small",
      model: "provider/small",
      state: "interrupted",
      verificationStatus: "unverified",
      sessions: [{ sessionID: "child-one", model: "provider/small", availability: "unknown" }],
    },
  ],
}
const state: WorkflowHistoryState = {
  sessionID: scope.sessionID,
  directory: scope.directory,
  enabled: false,
  retentionDays: 30,
  storageStatus: "ready",
  entries: [entry],
}

test("history validates originating chat/project and nested data before rendering", async () => {
  for (const invalid of [
    { ...state, sessionID: "chat-b" },
    { ...state, directory: "/project-b" },
    { ...state, entries: [{ ...entry, sessionID: "chat-b" }] },
    { ...state, entries: [{ ...entry, directory: "/project-b" }] },
    { ...state, entries: [{ ...entry, steps: [null] }] },
    { ...state, entries: [{ ...entry, steps: [{ ...entry.steps[0], sessions: [null] }] }] },
    { ...state, entries: [{ ...entry, steps: [{ ...entry.steps[0], report: { version: 1 } }] }] },
    { ...state, entries: [{ ...entry, recovered: "yes" }] },
    { ...state, retentionDays: 365 },
    { ...state, storageStatus: "unsupported" },
    { ...state, warning: {} },
  ]) {
    const actions = createHistoryActions(
      scope,
      () => true,
      async () => invalid,
    )
    await expect(actions.state()).rejects.toThrow("did not match this chat/project")
  }
})

test("history has only read/settings/deletion APIs and preserves immutable replies", async () => {
  const actions = createHistoryActions(
    scope,
    () => true,
    async () => state,
  )
  expect(Object.keys(actions).sort()).toEqual(["clear", "remove", "reset", "settings", "state"])
  const result = await actions.state()
  result.entries[0]!.title = "Changed copy"
  expect(state.entries[0]!.title).toBe("A saved workflow")
  expect(result.entries[0]!.state).toBe("interrupted")
  expect(result.entries[0]!.steps[0]!.verificationStatus).toBe("unverified")
})

test("history mutations send exact scoped fields and project reset requires confirm", async () => {
  const sent: HistoryRequest[] = []
  const actions = createHistoryActions(
    scope,
    () => true,
    async (input) => {
      sent.push(input)
      if (input.method === "settings")
        return { ...state, enabled: input.enabled, retentionDays: input.retentionDays }
      return { ...state, entries: [] }
    },
  )
  await actions.settings(true, 7)
  await actions.remove(entry)
  await actions.clear()
  await actions.reset()
  expect(sent).toEqual([
    { method: "settings", sessionID: scope.sessionID, enabled: true, retentionDays: 7 },
    { method: "remove", sessionID: scope.sessionID, id: entry.id },
    { method: "clear", sessionID: scope.sessionID },
    { method: "reset", sessionID: scope.sessionID, confirm: true },
  ])
  expect(() => actions.remove({ ...entry, sessionID: "chat-b" })).toThrow(
    "active chat or server changed",
  )
  expect(() => actions.settings(true, 10 as 7)).toThrow("supported history retention")
  expect(sent).toHaveLength(4)
})

test("history does not accept a successful mutation reply that omits the requested change", async () => {
  const actions = createHistoryActions(
    scope,
    () => true,
    async () => state,
  )
  await expect(actions.settings(true, 7)).rejects.toThrow("not confirmed")
  await expect(actions.remove(entry)).rejects.toThrow("not confirmed")
  await expect(actions.clear()).rejects.toThrow("not confirmed")
  await expect(actions.reset()).rejects.toThrow("not confirmed")
})

test("history refuses late responses and later writes after leaving the originating client", async () => {
  let active = true
  let resolve!: (value: unknown) => void
  const sent: HistoryRequest[] = []
  const actions = createHistoryActions(
    scope,
    () => active,
    async (input) => {
      sent.push(input)
      return new Promise((done) => {
        resolve = done
      })
    },
  )
  const pending = actions.state()
  active = false
  resolve(state)
  await expect(pending).rejects.toThrow("active chat or server changed")
  await expect(actions.clear()).rejects.toThrow("active chat or server changed")
  expect(sent).toEqual([{ method: "state", sessionID: scope.sessionID }])
})
