import type { Context, SessionRef } from "@opencode/plugin/gui"
import {
  For,
  Show,
  createEffect,
  createSignal,
  createUniqueId,
  on,
  onCleanup,
  untrack,
} from "solid-js"
import { type DesktopScope, createLatestRead, sameScope } from "./gui-controller.ts"
import { createHistoryActions } from "./gui-history-controller.ts"
import { matchesWorkflowEvent } from "./gui-workflow-controller.ts"
import {
  type WorkflowHistoryEntry,
  type WorkflowHistoryState,
  workflowHistoryRpc,
} from "./workflow-history-rpc.ts"

type HistoryView = {
  active(): boolean
  state(): WorkflowHistoryState | undefined
  loading(): boolean
  busy(): boolean
  error(): string
  notice(): string
  refresh(): Promise<void>
  change(action: () => Promise<WorkflowHistoryState>, message: string): Promise<void>
  actions: ReturnType<typeof createHistoryActions>
}

function readable(cause: unknown) {
  return cause instanceof Error
    ? cause.message
    : "Could not update saved history. Refresh the panel."
}

/** Read-only archives are deliberately separate from the live guided workflow controls. */
export function WorkflowHistory(props: {
  ctx: Context
  session: SessionRef
  current(): DesktopScope | undefined
  refreshVersion: number
}) {
  const ctx = props.ctx
  const headingID = createUniqueId()
  const [lifecycle, setLifecycle] = createSignal<HistoryView>()
  const view = () => {
    const owner = lifecycle()
    return owner?.active() ? owner : undefined
  }

  createEffect(() => {
    const scope = props.current()
    const server = props.session.server
    const client = server.client
    if (!scope || scope.serverID !== server.id) {
      setLifecycle(undefined)
      return
    }
    const [mounted, setMounted] = createSignal(true)
    const [state, setState] = createSignal<WorkflowHistoryState>()
    const [loading, setLoading] = createSignal(false)
    const [busy, setBusy] = createSignal(false)
    const [error, setError] = createSignal("")
    const [notice, setNotice] = createSignal("")
    const abort = new AbortController()
    const beginRead = createLatestRead()
    const active = () =>
      mounted() &&
      !ctx.signal.aborted &&
      sameScope(props.current(), scope) &&
      props.session.server.client === client
    const rpc = client.rpc(workflowHistoryRpc)
    const actions = createHistoryActions(scope, active, (input) => {
      const options = {
        location: { directory: scope.directory },
        signal: AbortSignal.any([ctx.signal, abort.signal, AbortSignal.timeout(15_000)]),
      }
      switch (input.method) {
        case "state":
          return rpc.state({ sessionID: input.sessionID }, options)
        case "settings":
          return rpc.settings(
            {
              sessionID: input.sessionID,
              enabled: input.enabled,
              retentionDays: input.retentionDays,
            },
            options,
          )
        case "remove":
          return rpc.remove({ sessionID: input.sessionID, id: input.id }, options)
        case "clear":
          return rpc.clear({ sessionID: input.sessionID }, options)
        case "reset":
          return rpc.reset({ sessionID: input.sessionID, confirm: true }, options)
      }
    })
    async function refresh() {
      if (!active()) return
      const latest = beginRead()
      setLoading(true)
      try {
        const value = await actions.state()
        if (active() && latest()) {
          setState(value)
          setError("")
        }
      } catch (cause) {
        if (active() && latest()) setError(readable(cause))
      } finally {
        if (active() && latest()) setLoading(false)
      }
    }
    const unsubscribe = rpc.events.on(
      "changed",
      (event) => {
        if (active() && matchesWorkflowEvent(scope, event)) void refresh()
      },
      { signal: AbortSignal.any([ctx.signal, abort.signal]) },
    )
    onCleanup(() => {
      setMounted(false)
      abort.abort()
      unsubscribe()
    })
    setLifecycle({
      active,
      state,
      loading,
      busy,
      error,
      notice,
      refresh,
      actions,
      async change(action, message) {
        if (!active() || busy()) return
        setBusy(true)
        setError("")
        setNotice("")
        beginRead()
        try {
          const value = await action()
          if (active()) {
            beginRead()
            setState(value)
            if (value.storageStatus === "ready") setNotice(message)
            else
              setError(
                value.warning ??
                  "Saved history could not be updated. Refresh before another change.",
              )
          }
        } catch (cause) {
          if (active())
            setError(
              `${readable(cause)} The response may be ambiguous; refresh before another change.`,
            )
        } finally {
          if (active()) setBusy(false)
        }
      },
    })
    untrack(() => void refresh())
  })
  createEffect(
    on(
      () => props.refreshVersion,
      () => void view()?.refresh(),
      { defer: true },
    ),
  )

  function settings() {
    const owner = view()
    const initial = owner?.state()
    if (!owner || owner.busy() || !initial || initial.storageStatus !== "ready") return
    ctx.dialogs.open((dialog) => {
      const [enabled, setEnabled] = createSignal(initial.enabled)
      const [days, setDays] = createSignal<7 | 30 | 90>(initial.retentionDays)
      const enabledID = createUniqueId()
      const retentionID = createUniqueId()
      createEffect(() => {
        if (!owner.active()) dialog.close()
      })
      const save = () => {
        if (!owner.active() || owner.busy()) return
        const nextEnabled = enabled()
        const nextDays = days()
        dialog.close()
        void owner.change(
          () => owner.actions.settings(nextEnabled, nextDays),
          "Project history settings saved.",
        )
      }
      return (
        <ctx.ui.Dialog
          title="Project workflow history settings"
          description="These settings affect guided workflows in every chat in this project. Saving history is optional and never starts or resumes a task."
          footer={
            <>
              <ctx.ui.Button autofocus onClick={() => dialog.close()}>
                Cancel
              </ctx.ui.Button>
              <ctx.ui.Button variant="contrast" disabled={owner.busy()} onClick={save}>
                Save history settings
              </ctx.ui.Button>
            </>
          }
        >
          <div class="oc-orchestration-review">
            <p>
              History stores task descriptions, model and session references, summaries, structured
              specialist reports and check outcomes locally through OpenCode storage. These can
              contain private project information. Obvious credential patterns are redacted, but
              this cannot guarantee that every secret is detected. Keep secrets out of tasks and
              reports.
            </p>
            <p>
              API credentials, full chat contexts, approval tokens, executable command text and
              command output are not collected for this archive. No new provider request is made
              when viewing saved history.
            </p>
            <label for={enabledID}>
              <input
                id={enabledID}
                type="checkbox"
                checked={enabled()}
                onChange={(event) => setEnabled(event.currentTarget.checked)}
              />{" "}
              Save guided workflow history for this project
            </label>
            <label for={retentionID}>Retention period</label>
            <select
              id={retentionID}
              value={String(days())}
              onChange={(event) => setDays(Number(event.currentTarget.value) as 7 | 30 | 90)}
            >
              <option value="7">7 days</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
            </select>
            <p class="oc-orchestration-muted">
              At most 50 workflows are retained per project, subject to storage size limits. Older
              records are permanently removed to enforce the selected retention limit, including
              immediately when you shorten retention. This archive removal cannot be undone here.
              Disabling recording keeps existing saved history until it expires or you delete it.
            </p>
            <p>
              Enabling records subsequent workflow observations, including workflows already active
              in this project when they next change or are read. It does not recover history from
              before recording was enabled.
            </p>
            <p>
              Restored entries are read-only. Work interrupted by a restart is not automatically
              resumed, cancelled or marked successful. No approvals or executable command tickets
              are restored.
            </p>
          </div>
        </ctx.ui.Dialog>
      )
    })
  }

  function confirmRemoval(kind: "entry" | "chat" | "project", entry?: WorkflowHistoryEntry) {
    const owner = view()
    const state = owner?.state()
    if (!owner || owner.busy() || !state) return
    if (kind === "entry" && (!entry || !state.entries.some((item) => item.id === entry.id))) return
    if (kind !== "project" && state.storageStatus !== "ready") return
    if (kind === "project" && state.storageStatus === "unavailable") return
    ctx.dialogs.open((dialog) => {
      createEffect(() => {
        if (!owner.active()) dialog.close()
      })
      const remove = () => {
        if (!owner.active() || owner.busy()) return
        dialog.close()
        void owner.change(
          () =>
            kind === "entry" && entry
              ? owner.actions.remove(entry)
              : kind === "chat"
                ? owner.actions.clear()
                : owner.actions.reset(),
          kind === "project"
            ? "Project history reset. Recording is off."
            : "Saved history deleted. Live tasks and native sessions were not changed.",
        )
      }
      return (
        <ctx.ui.Dialog
          title={
            kind === "project"
              ? "Reset history for the entire project?"
              : kind === "chat"
                ? "Clear saved history for this chat?"
                : "Delete this saved workflow?"
          }
          description="This removes plugin archive records only. It does not stop work, undo file changes, or delete OpenCode chats and native sessions. Archive deletion cannot be undone here."
          footer={
            <>
              <ctx.ui.Button autofocus onClick={() => dialog.close()}>
                Cancel
              </ctx.ui.Button>
              <ctx.ui.Button variant="danger" disabled={owner.busy()} onClick={remove}>
                {kind === "project"
                  ? "Reset entire project history"
                  : kind === "chat"
                    ? "Clear this chat's history"
                    : "Delete saved workflow"}
              </ctx.ui.Button>
            </>
          }
        >
          <div class="oc-orchestration-review">
            <p>
              {kind === "project"
                ? "This deletes saved history across ALL chats in this project, including any unreadable archive, and resets recording to off. It does not affect other projects."
                : kind === "chat"
                  ? "Only this chat's saved workflow history will be removed. Other chats keep their history."
                  : entry?.title}
            </p>
            <p>
              Project: <code>{state.directory}</code>
            </p>
          </div>
        </ctx.ui.Dialog>
      )
    })
  }

  return (
    <section aria-labelledby={headingID} class="oc-workflow-history">
      <div class="oc-orchestration-row">
        <h3 id={headingID}>Workflow history</h3>
        <ctx.ui.Button
          disabled={
            !view()?.state() || view()?.busy() || view()?.state()?.storageStatus !== "ready"
          }
          onClick={settings}
        >
          History settings
        </ctx.ui.Button>
      </div>
      <p class="oc-orchestration-muted">
        Saved history for this chat · read-only · no approvals or automatic continuation.
      </p>
      <p class="oc-orchestration-muted">
        Saved text and reports are bounded, redacted excerpts. Recorded check results describe the
        past observation, not current correctness or permission to continue work.
      </p>
      <Show when={view()?.loading() && !view()?.state()}>
        <p role="status">Loading saved workflow history…</p>
      </Show>
      <Show when={view()?.error()}>
        {(error) => (
          <p role="alert" class="oc-orchestration-error">
            {error()}
          </p>
        )}
      </Show>
      <Show when={view()?.notice()}>{(notice) => <p role="status">{notice()}</p>}</Show>
      <Show when={view()?.state()}>
        {(state) => (
          <>
            <p role="status">
              Project recording: {state().enabled ? "on" : "off"} · Retention:{" "}
              {state().retentionDays} days · Maximum 50 workflows per project.
            </p>
            <Show when={!state().enabled}>
              <p class="oc-orchestration-muted">
                Recording is off by default. Use History settings to opt in for subsequent workflow
                observations, including already-active workflows. Existing saved records remain
                readable while recording is off.
              </p>
            </Show>
            <Show when={state().warning}>
              {(warning) => (
                <p role="alert" class="oc-orchestration-error">
                  {warning()}
                </p>
              )}
            </Show>
            <Show when={state().storageStatus === "corrupt"}>
              <p>
                History is unavailable because the saved archive could not be safely read. It has
                not been overwritten. You can reset this project's history below if you want to
                discard it.
              </p>
            </Show>
            <Show when={state().storageStatus === "ready" && state().entries.length === 0}>
              <p class="oc-orchestration-muted">
                No saved workflows in this chat. Drafts and workflows from before history was
                enabled are not automatically recovered.
              </p>
            </Show>
            <For each={state().entries}>
              {(entry) => (
                <details class="oc-history-entry">
                  <summary>
                    {entry.title} · {entry.state}
                    {entry.recovered ? " · recovered archive" : " · saved observation"}
                  </summary>
                  <p class="oc-orchestration-muted">
                    Workflow <code>{entry.id}</code> · Last saved{" "}
                    {new Date(entry.updatedAt).toLocaleString()}
                  </p>
                  <Show when={entry.recovered}>
                    <p>
                      Read-only recovery. An interrupted state means the plugin lost control or
                      confirmation; it is not proof that a session or command stopped.
                    </p>
                  </Show>
                  <ol class="oc-workflow-steps">
                    <For each={entry.steps}>
                      {(step) => (
                        <li>
                          <strong>{step.task}</strong>
                          <p>
                            <code>{step.id}</code> · {step.agent} · {step.difficulty} · {step.tier}{" "}
                            · {step.model ?? "Model unavailable"}
                          </p>
                          <p>
                            Last recorded execution: {step.state} · Recorded local verification:{" "}
                            {step.verificationStatus ?? "unverified"}
                          </p>
                          <Show when={step.runID}>
                            <p>
                              Run reference: <code>{step.runID}</code>
                            </p>
                          </Show>
                          <Show when={step.command}>
                            {(command) => (
                              <p>
                                Native command observation: {command().status}
                                <Show when={command().exitCode !== undefined}>
                                  {" "}
                                  · Exit code: {command().exitCode}
                                </Show>
                                <Show when={command().shellID}>
                                  {" "}
                                  · Shell reference: <code>{command().shellID}</code>
                                </Show>
                                . No command can be dispatched from history.
                              </p>
                            )}
                          </Show>
                          <Show when={step.summary}>
                            <p>
                              Saved specialist summary excerpt (self-reported, bounded/redacted):{" "}
                              {step.summary}
                            </p>
                          </Show>
                          <For each={step.sessions}>
                            {(session) => (
                              <p>
                                Specialist session <code>{session.sessionID}</code> ·{" "}
                                {session.model} · Metadata: {session.availability} · Native outcome:{" "}
                                {session.outcome ?? "unknown"}. A native outcome does not
                                independently verify the report.
                              </p>
                            )}
                          </For>
                          <Show when={step.report}>
                            {(report) => (
                              <details>
                                <summary>
                                  Saved specialist report excerpt (self-reported, bounded/redacted)
                                </summary>
                                <pre class="oc-history-report">
                                  {JSON.stringify(report(), null, 2)}
                                </pre>
                              </details>
                            )}
                          </Show>
                        </li>
                      )}
                    </For>
                  </ol>
                  <ctx.ui.Button
                    variant="danger"
                    disabled={view()?.busy() || state().storageStatus !== "ready"}
                    onClick={() => confirmRemoval("entry", entry)}
                  >
                    Delete saved workflow
                  </ctx.ui.Button>
                </details>
              )}
            </For>
            <div class="oc-orchestration-actions">
              <ctx.ui.Button
                variant="danger"
                disabled={
                  view()?.busy() || state().storageStatus !== "ready" || !state().entries.length
                }
                onClick={() => confirmRemoval("chat")}
              >
                Clear this chat's history
              </ctx.ui.Button>
              <Show when={state().storageStatus === "corrupt"}>
                <ctx.ui.Button
                  variant="danger"
                  disabled={!!view()?.busy()}
                  onClick={() => confirmRemoval("project")}
                >
                  Reset project history
                </ctx.ui.Button>
              </Show>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}
