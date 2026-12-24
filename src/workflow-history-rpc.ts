import { Rpc } from "@opencode/plugin/rpc"
import { routingFailureSchema } from "./rpc.ts"
import type { AgentRole } from "./execution.ts"
import type { SpecialistReport } from "./handoffs.ts"

export type HistoryRetentionDays = 7 | 30 | 90
export type HistoryVerificationStatus = "passed" | "failed" | "unverified"
export type HistoryStepState =
  | "ready"
  | "waiting"
  | "starting"
  | "running"
  | "stopping"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked"
  | "interrupted"

export interface HistorySession {
  sessionID: string
  model: string
  availability: "available" | "missing" | "unknown"
  outcome?: "succeeded" | "failed" | "interrupted"
}

export interface HistoryStep {
  id: string
  task: string
  agent: AgentRole
  difficulty: "easy" | "medium" | "hard"
  tier: "small" | "mid" | "big"
  model?: string
  state: HistoryStepState
  runID?: string
  summary?: string
  report?: SpecialistReport
  verificationStatus?: HistoryVerificationStatus
  command?: {
    status: "pending" | "running" | "passed" | "failed" | "unverified" | "cancelled"
    shellID?: string
    exitCode?: number
  }
  sessions: HistorySession[]
}

export interface HistoryWorkflow {
  id: string
  title: string
  sessionID: string
  directory: string
  state: "ready" | "running" | "completed" | "stopped" | "interrupted"
  createdAt: number
  updatedAt: number
  recovered: boolean
  steps: HistoryStep[]
}

export interface WorkflowHistoryState {
  sessionID: string
  directory: string
  enabled: boolean
  retentionDays: HistoryRetentionDays
  storageStatus: "ready" | "unavailable" | "corrupt"
  entries: HistoryWorkflow[]
  warning?: string
}

export type WorkflowHistoryEntry = HistoryWorkflow
export type WorkflowHistoryStep = HistoryStep

const id = { type: "string", minLength: 1, maxLength: 200 } as const
const text = { type: "string" } as const
const narrative = { type: "string", maxLength: 8000 } as const
const sessionInput = {
  type: "object",
  properties: { sessionID: id },
  required: ["sessionID"],
  additionalProperties: false,
} as const
const stringList = { type: "array", maxItems: 20, items: narrative } as const
const report = {
  type: "object",
  properties: {
    version: { const: 1 },
    summary: narrative,
    findings: stringList,
    evidence: stringList,
    limitations: stringList,
    checks: {
      type: "array",
      maxItems: 20,
      items: {
        type: "object",
        properties: {
          check: narrative,
          status: { enum: ["passed", "failed", "not-run"] },
          details: narrative,
        },
        required: ["check", "status", "details"],
        additionalProperties: false,
      },
    },
  },
  required: ["version", "summary", "findings", "evidence", "checks", "limitations"],
  additionalProperties: false,
} as const
const entry = {
  type: "object",
  properties: {
    id,
    title: text,
    sessionID: id,
    directory: text,
    state: { enum: ["ready", "running", "completed", "stopped", "interrupted"] },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    recovered: { type: "boolean" },
    steps: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        properties: {
          id,
          task: text,
          agent: text,
          difficulty: { enum: ["easy", "medium", "hard"] },
          tier: { enum: ["small", "mid", "big"] },
          model: text,
          state: {
            enum: [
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
            ],
          },
          runID: id,
          summary: narrative,
          report,
          verificationStatus: { enum: ["passed", "failed", "unverified"] },
          command: {
            type: "object",
            properties: {
              status: {
                enum: ["pending", "running", "passed", "failed", "unverified", "cancelled"],
              },
              shellID: id,
              exitCode: { type: "integer" },
            },
            required: ["status"],
            additionalProperties: false,
          },
          sessions: {
            type: "array",
            maxItems: 16,
            items: {
              type: "object",
              properties: {
                sessionID: id,
                model: text,
                availability: { enum: ["available", "missing", "unknown"] },
                outcome: { enum: ["succeeded", "failed", "interrupted"] },
              },
              required: ["sessionID", "model", "availability"],
              additionalProperties: false,
            },
          },
        },
        required: ["id", "task", "agent", "difficulty", "tier", "state", "sessions"],
        additionalProperties: false,
      },
    },
  },
  required: [
    "id",
    "title",
    "sessionID",
    "directory",
    "state",
    "createdAt",
    "updatedAt",
    "recovered",
    "steps",
  ],
  additionalProperties: false,
} as const
const state = {
  type: "object",
  properties: {
    sessionID: id,
    directory: text,
    enabled: { type: "boolean" },
    retentionDays: { enum: [7, 30, 90] },
    storageStatus: { enum: ["ready", "unavailable", "corrupt"] },
    entries: { type: "array", maxItems: 50, items: entry },
    warning: text,
  },
  required: ["sessionID", "directory", "enabled", "retentionDays", "storageStatus", "entries"],
  additionalProperties: false,
} as const
const output = { anyOf: [state, routingFailureSchema] } as const

/** Native controls only: history never grants a runnable approval or a continuation. */
export const workflowHistoryRpc = Rpc.define({
  id: "ai-orchestration.workflow-history",
  methods: {
    state: { input: sessionInput, output },
    settings: {
      input: {
        type: "object",
        properties: {
          sessionID: id,
          enabled: { type: "boolean" },
          retentionDays: { enum: [7, 30, 90] },
        },
        required: ["sessionID", "enabled", "retentionDays"],
        additionalProperties: false,
      },
      output,
    },
    remove: {
      input: {
        type: "object",
        properties: { sessionID: id, id },
        required: ["sessionID", "id"],
        additionalProperties: false,
      },
      output,
    },
    clear: { input: sessionInput, output },
    reset: {
      input: {
        type: "object",
        properties: { sessionID: id, confirm: { const: true } },
        required: ["sessionID", "confirm"],
        additionalProperties: false,
      },
      output,
    },
  },
  events: { changed: { schema: sessionInput } },
})
