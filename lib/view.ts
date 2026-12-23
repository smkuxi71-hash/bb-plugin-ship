import { modeSchema, projectPolicySchema } from "./routing";
import { startInputSchema } from "./types";
// Схемы данных для RPC/UI. app.tsx импортирует только типы из этого файла
// и из server.ts (контракт RPC), серверный код остаётся на сервере.
import { z } from "zod";
import {
  MAX_SHIP_TASK_CHARS,
  assignmentsSchema,
  attachmentInputSchema,
  gateDecisionSchema,
  roleAssignmentSchema,
} from "./types";
import { watchdogStateSchema } from "./watchdog";

export const partViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  attempts: z.number(),
  dependsOn: z.array(z.string()).default([]),
  branch: z.string().nullable(),
  worktree: z.string().nullable(),
  writerThreadId: z.string().nullable(),
  reviewThreadId: z.string().nullable(),
  findings: z
    .array(
      z.object({
        severity: z.string().optional(),
        file: z.string().optional(),
        line: z.number().optional(),
        text: z.string(),
      }),
    )
    .default([]),
});
export type PartView = z.infer<typeof partViewSchema>;

export const chipViewSchema = z.object({
  id: z.string(),
  role: z.string(),
  purpose: z.string(),
  partId: z.string().nullable(),
  status: z.string(),
  threadId: z.string().nullable(),
  title: z.string(),
});
export type ChipView = z.infer<typeof chipViewSchema>;

export const gateViewSchema = z.object({
  id: z.string(),
  kind: z.string(),
  status: z.string(),
  payload: z.unknown(),
  response: z
    .object({
      decision: z.string(),
      comment: z.string().optional(),
    })
    .nullable(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
});
export type GateView = z.infer<typeof gateViewSchema>;

export const eventViewSchema = z.object({
  seq: z.number(),
  type: z.string(),
  at: z.number(),
  data: z.unknown(),
});
export type EventView = z.infer<typeof eventViewSchema>;

export const runViewSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  stage: z.string(),
  task: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  sliceBranch: z.string(),
  slicePath: z.string(),
  baseSha: z.string(),
  assignments: assignmentsSchema.optional(),
  rootThreadId: z.string().nullable(),
  error: z.string().nullable(),
  summary: z.string().nullable(),
  pricing: z
    .object({
      model: z.string(),
      version: z.string(),
      tier: z.enum(["peak", "off-peak"]),
      multiplier: z.number(),
      prices: z.object({
        cacheHit: z.number(),
        cacheMiss: z.number(),
        output: z.number(),
      }),
      unit: z.string(),
      peakHoursUtc: z.array(z.string()),
      peakDaysUtc: z.string(),
      offPeak: z.string(),
      checkedAt: z.number(),
    })
    .optional(),
  waitReason: z.string().nullable().optional(),
  archivedAt: z.number().nullable().optional(),
  archive: z
    .object({
      at: z.number(),
      by: z.string(),
      worktreesRemoved: z.number(),
      freedMb: z.number(),
      keptBranch: z.string(),
      errors: z.array(z.string()).optional(),
    })
    .nullable()
    .optional(),
  parts: z.array(partViewSchema),
  codexArchiveCandidates:z.array(z.object({
    chipId:z.string(), threadId:z.string(), path:z.string(), eligibleAt:z.number(),
  })).optional(),
  chips: z.array(chipViewSchema),
  debtTasks: z
    .array(
      z.object({
        title: z.string(),
        description: z.string(),
        projectId: z.string(),
        existing: z.boolean(),
      }),
    )
    .optional(),
  route: z
    .object({
      requested: modeSchema,
      mode: modeSchema,
      rootChoice:z.boolean().optional(),
      rootQuestion:z.string().optional(),
      verificationNotes:z.array(z.string()).optional(),
      interactiveSolo:z.object({
        candidate:z.string().optional(), canAccept:z.boolean(), canRevokeAuto:z.boolean().optional(), canRecoverAutoChoice:z.boolean().optional(), interrupted:z.boolean(), notSent:z.boolean(), retryWithoutChanges:z.boolean(),
        permissionMode:z.string(), reviewBlocked:z.string().optional(),
      }).optional(),
      risk: z.string(),
      reason: z.string(),
      rules: z.string(),
      limit: z.number(),
      calls: z.number(),
      maxCalls: z.number(),
      cost: z.number().nullable(),
      report: z.string().optional(),
      blocked: z.string().optional(),
      integration:z.boolean().optional(),
      revision:z.number(),closedUnknown:z.boolean(),uncertain:z.array(z.string()),
    })
    .optional(),
  reviewReport: z.string().optional(),
  gates: z.array(gateViewSchema),
  events: z.array(eventViewSchema),
});
export type RunView = z.infer<typeof runViewSchema>;

export const defaultsViewSchema = z.object({
  autoEnabled:z.boolean().optional(),
  adaptiveRoutesEnabled:z.boolean().optional(),
  routeProjects: z.record(z.string(), projectPolicySchema).optional(),
  roles: z.record(z.string(), roleAssignmentSchema),
  modelRatings: z
    .array(
      z.object({
        role: z.string(),
        provider: z.string(),
        model: z.string().optional(),
        reasoningLevel: z.string().optional(),
        picks: z.number(),
        score: z.number(),
        lastUsedAt: z.number(),
      }),
    )
    .default([]),
  verifyCommands: z.array(z.string()),
  maxParallel: z.number(),
  projectId: z.string().nullable(),
});
export type DefaultsView = z.infer<typeof defaultsViewSchema>;

export const providerModelViewSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  isDefault: z.boolean(),
  defaultReasoning: z.string().nullable(),
  reasoningLevels: z.array(z.string()),
});
export type ProviderModelView = z.infer<typeof providerModelViewSchema>;

export const providerCatalogEntrySchema = z.object({
  providerId: z.string(),
  displayName: z.string(),
  models: z.array(providerModelViewSchema),
});
export type ProviderCatalogEntry = z.infer<typeof providerCatalogEntrySchema>;

export const providersOutputSchema = z.object({
  providers: z.array(providerCatalogEntrySchema),
});
export type ProvidersOutput = z.infer<typeof providersOutputSchema>;

export const shipStateOutputSchema = z.object({
  runs: z.array(runViewSchema),
  defaults: defaultsViewSchema,
});
export type ShipStateOutput = z.infer<typeof shipStateOutputSchema>;

export const startRpcInputSchema = startInputSchema;

export const gateResolveInputSchema = z
  .object({
    runId: z.string().min(1),
    gateId: z.string().min(1),
    decision: gateDecisionSchema,
    comment: z.string().max(4000).optional(),
    assignments: assignmentsSchema.optional(),
  })
  .strict();

export const stopInputSchema = z.object({ runId: z.string().min(1) }).strict();

export const shipResumeRunInputSchema = z
  .object({
    runId: z.string().min(1),
    comment: z.string().max(4000).optional(),
  })
  .strict();
export const shipResumeRunOutputSchema = z.object({ ok: z.literal(true) });

// ------------------------------------------------------------------ задачи

export const taskStatusSchema = z.enum([
  "backlog",
  "queued",
  "running",
  "waiting_gate",
  "done",
  "stopped",
  "failed",
]);

export const taskPrioritySchema = z.enum(["P0", "P1", "P2", "P3", "P4"]);

export const taskViewSchema = z.object({
  executionMode: modeSchema.optional(),
  id: z.string(),
  title: z.string(),
  description: z.string(),
  projectId: z.string(),
  projectName: z.string().optional(),
  bdId: z.string().nullable(),
  priority: taskPrioritySchema,
  status: taskStatusSchema,
  runId: z.string().nullable(),
  runStage: z.string().nullable().optional(),
  rootThreadId: z.string().nullable().optional(),
  verifyCommands: z.array(z.string()),
  baseBranch: z.string().nullable(),
  maxParallel: z.number().nullable(),
  error: z.string().nullable(),
  waitReason: z.string().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
});
export type TaskView = z.infer<typeof taskViewSchema>;

export const projectOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type ProjectOption = z.infer<typeof projectOptionSchema>;

// ------------------------------------------------------------------ пульт

export const memoryLeaseSchema = z.object({
  holder: z.string(),
  gb: z.number(),
  note: z.string().optional(),
});
export type MemoryLease = z.infer<typeof memoryLeaseSchema>;

export const memoryStateSchema = z.object({
  available: z.boolean(),
  totalGb: z.number().optional(),
  availableGb: z.number().optional(),
  bookedGb: z.number().optional(),
  budgetGb: z.number().optional(),
  pressureLevel: z.number().optional(),
  diskFreeGb: z.number().optional(),
  leases: z.array(memoryLeaseSchema).default([]),
  error: z.string().optional(),
});
export type MemoryState = z.infer<typeof memoryStateSchema>;

export const pultQueueStateSchema = z.object({
  paused: z.boolean(),
  holdActive: z.boolean().default(false),
  maxActiveRuns: z.number(),
  activeCount: z.number(),
  queuedCount: z.number(),
  waitReason: z.string().nullable().default(null),
  nextTaskId: z.string().nullable().default(null),
  nextTaskTitle: z.string().nullable().default(null),
  nextReason: z.string().nullable().default(null),
});
export type PultQueueState = z.infer<typeof pultQueueStateSchema>;

export const pultDiskSchema = z.object({
  freeGb: z.number().nullable(),
  minFreeGb: z.number(),
  ok: z.boolean(),
});
export type PultDiskState = z.infer<typeof pultDiskSchema>;

export const pultWaitingSchema = z.object({
  kind: z.enum(["run", "queue", "disk", "hold", "memory"]),
  runId: z.string().nullable().optional(),
  slug: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  reason: z.string(),
});
export type PultWaiting = z.infer<typeof pultWaitingSchema>;

export const pultStateSchema = z.object({
  projects: z.array(projectOptionSchema),
  memory: memoryStateSchema,
  disk: pultDiskSchema.default({ freeGb: null, minFreeGb: 15, ok: true }),
  systemPaused: z.boolean().default(false),
  waiting: z.array(pultWaitingSchema).default([]),
  watchdog: watchdogStateSchema.nullable().default(null),
  queue: pultQueueStateSchema,
  runs: z.array(runViewSchema),
  tasks: z.array(taskViewSchema),
});
export type PultState = z.infer<typeof pultStateSchema>;

// ------------------------------------------------- контракты RPC (задачи)

export const shipProjectsInputSchema = z.null();
export const shipProjectsOutputSchema = z.object({
  projects: z.array(projectOptionSchema),
});
export type ShipProjectsOutput = z.infer<typeof shipProjectsOutputSchema>;

export const shipTasksListInputSchema = z
  .object({
    projectId: z.string().min(1).optional(),
    status: taskStatusSchema.optional(),
  })
  .strict();
export const shipTasksListOutputSchema = z.object({
  tasks: z.array(taskViewSchema),
});
export type ShipTasksListOutput = z.infer<typeof shipTasksListOutputSchema>;

export const shipTasksCreateInputSchema = z
  .object({
    executionMode: modeSchema.optional(),
    title: z.string().trim().min(1).max(500),
    description: z.string().max(20_000).optional(),
    projectId: z.string().min(1),
    bdId: z.string().trim().min(1).optional(),
    priority: taskPrioritySchema.optional(),
    verifyCommands: z.array(z.string().trim().min(1)).max(20).optional(),
    baseBranch: z.string().trim().min(1).optional(),
    maxParallel: z.number().int().min(1).max(4).optional(),
    assignments: assignmentsSchema.optional(),
  })
  .strict();
export const shipTasksCreateOutputSchema = taskViewSchema;

export const shipTasksUpdateInputSchema = z
  .object({
    executionMode: modeSchema.optional(),
    taskId: z.string().min(1),
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().max(20_000).optional(),
    priority: taskPrioritySchema.optional(),
    projectId: z.string().min(1).optional(),
    bdId: z.string().trim().min(1).nullable().optional(),
    verifyCommands: z.array(z.string().trim().min(1)).max(20).optional(),
    baseBranch: z.string().trim().min(1).nullable().optional(),
    maxParallel: z.number().int().min(1).max(4).nullable().optional(),
  })
  .strict();
export const shipTasksUpdateOutputSchema = taskViewSchema;

export const shipTasksDeleteInputSchema = z
  .object({ taskId: z.string().min(1) })
  .strict();
export const shipTasksDeleteOutputSchema = z.object({ ok: z.literal(true) });

export const shipTasksImportBdInputSchema = z
  .object({ projectId: z.string().min(1) })
  .strict();
export const shipTasksImportBdOutputSchema = z.object({
  imported: z.number(),
  skipped: z.number(),
});

export const shipTasksBdCreateInputSchema = z
  .object({ taskId: z.string().min(1) })
  .strict();
export const shipTasksBdCreateOutputSchema = z.object({ bdId: z.string() });

export const shipTasksQueueInputSchema = z
  .object({ taskId: z.string().min(1) })
  .strict();
export const shipTasksQueueOutputSchema = taskViewSchema;

export const shipTasksUnqueueInputSchema = z
  .object({ taskId: z.string().min(1) })
  .strict();
export const shipTasksUnqueueOutputSchema = taskViewSchema;

export const shipTasksStartInputSchema = z
  .object({ taskId: z.string().min(1) })
  .strict();
export const shipTasksStartOutputSchema = z.object({
  runId: z.string().optional(),
  queued: z.boolean(),
  task: taskViewSchema,
});

// ------------------------------------------------ контракты RPC (пульт)

export const shipArchiveRunInputSchema = z
  .object({ runId: z.string().min(1) })
  .strict();
export const shipArchiveRunOutputSchema = z.object({
  ok: z.literal(true),
  archivedAt: z.number(),
  freedMb: z.number(),
  worktreesRemoved: z.number(),
});
export type ShipArchiveRunOutput = z.infer<typeof shipArchiveRunOutputSchema>;

export const shipArchiveCompletedInputSchema = z
  .object({
    olderThanHours: z
      .number()
      .min(0)
      .max(24 * 365)
      .optional(),
  })
  .strict();
export const shipArchiveCompletedOutputSchema = z.object({
  ok: z.literal(true),
  archived: z.number(),
  freedMb: z.number(),
});
export type ShipArchiveCompletedOutput = z.infer<
  typeof shipArchiveCompletedOutputSchema
>;

export const shipPultStateInputSchema = z.null();
export const shipPultStateOutputSchema = pultStateSchema;

export const shipPultSetInputSchema = z
  .object({
    maxActiveRuns: z.number().int().min(1).max(6).optional(),
    queuePaused: z.boolean().optional(),
  })
  .strict();
export const shipPultSetOutputSchema = z.object({
  ok: z.literal(true),
  maxActiveRuns: z.number(),
  queuePaused: z.boolean(),
});
