import {speedSchema} from "./speed";
import { nativeArchiveInput } from "./codex-archive";
import { soloOperationSchema } from "./solo-text";
import {changeSchema} from "./controls";
// Общий контракт между серверной частью плагина и host-частью.
// Host-часть выполняется на машине, где лежит рабочая копия проекта:
// через неё дирижёр детерминированно запускает Verify, git-операции и бронь памяти.
import { defineRpcContract, type ExperimentalHostSignals } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const hostContract = defineRpcContract({
  zcodeSpeed:{input:z.object({cwd:z.string(),since:z.number().int()}).strict(),output:speedSchema.nullable()},
  analyzeText: {
    input: z
      .object({
        kind: z.enum(["research", "classification", "audit"]),
        text: z.string().min(1).max(3500),
        hostId: z.string().min(1),
      })
      .strict(),
    output: z
      .object({
        text: z.string(),
        cost: z.number().nonnegative().optional(),
        tokens: z.number().nonnegative().optional(),
      })
      .strict(),
  },
  applySoloText: {
    input: z.object({cwd:z.string(),operation:soloOperationSchema,publish:z.boolean()}).strict(),
    output:z.object({head:z.string().nullable(),ref:z.string()}),
  },
  checkSoloWorktree: {
    input: z.object({repo:z.string(), cwd:z.string(), branch:z.string(), head:z.string()}).strict(),
    output: z.literal(true),
  },
  inspectCandidate: {
    input: z.object({ cwd: z.string(), base: z.string(), head: z.string() }).strict(),
    output: z.array(changeSchema),
  },
  runCommand: {
    input: z
      .object({
        cwd: z.string().min(1),
        command: z.string().min(1),
        timeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
      })
      .strict(),
    output: z
      .object({
        exitCode: z.number().int(),
        stdout: z.string(),
        stderr: z.string(),
        timedOut: z.boolean(),
      })
      .strict(),
  },
  worktreeAdd: {
    input: z
      .object({
        repoPath: z.string().min(1),
        path: z.string().min(1),
        branch: z.string().min(1),
        baseRef: z.string().min(1),
      })
      .strict(),
    output: z.object({ path: z.string(), created: z.boolean() }).strict(),
  },
  writeFile: {
    input: z
      .object({
        path: z.string().min(1),
        content: z.string(),
        encoding: z.enum(["utf8", "base64"]).optional(),
      })
      .strict(),
    output: z.object({ path: z.string() }).strict(),
  },
  readTextFile: {
    input: z.object({ path: z.string().min(1) }).strict(),
    output: z
      .object({ exists: z.boolean(), content: z.string().nullable() })
      .strict(),
  },
  commitAll: {
    input: z
      .object({
        cwd: z.string().min(1),
        message: z.string().min(1),
        paths: z.array(z.string()).optional(),
      })
      .strict(),
    output: z
      .object({
        committed: z.boolean(),
        head: z.string(),
        detail: z.string(),
      })
      .strict(),
  },
  mergeBranch: {
    input: z
      .object({
        cwd: z.string().min(1),
        branch: z.string().min(1),
        message: z.string().min(1),
      })
      .strict(),
    output: z
      .object({
        merged: z.boolean(),
        conflict: z.boolean(),
        output: z.string(),
        head: z.string(),
      })
      .strict(),
  },
  diffNames: {
    input: z
      .object({
        cwd: z.string().min(1),
        baseRef: z.string().min(1),
        headRef: z.string().min(1),
      })
      .strict(),
    output: z.object({ files: z.array(z.string()) }).strict(),
  },
  diffStat: {
    input: z
      .object({
        cwd: z.string().min(1),
        baseRef: z.string().min(1),
        headRef: z.string().min(1),
      })
      .strict(),
    output: z.object({ text: z.string() }).strict(),
  },
  revParse: {
    input: z.object({ cwd: z.string().min(1), ref: z.string().min(1) }).strict(),
    output: z.object({ sha: z.string() }).strict(),
  },
  worktreeStatus: {
    input: z.object({ cwd: z.string().min(1) }).strict(),
    output: z
      .object({
        head: z.string(),
        dirty: z.boolean(),
        files: z.number().int().nonnegative(),
        paths: z.array(z.string()).optional(),
      })
      .strict(),
  },
  worktreeCheckout: {
    input: z
      .object({
        cwd: z.string().min(1),
        ref: z.string().regex(/^[0-9a-f]{40}$/u),
      })
      .strict(),
    output: z.object({ head: z.string() }).strict(),
  },
  memoryLease: {
    input: z
      .object({
        action: z.enum(["acquire", "release"]),
        holder: z.string().min(1),
        sessions: z.number().int().min(1).max(16).optional(),
        heavy: z.boolean().optional(),
        note: z.string().optional(),
      })
      .strict(),
    output: z
      .object({
        grant: z.enum(["granted", "busy", "missing", "error"]),
        message: z.string(),
      })
      .strict(),
  },
  worktreeRemove: {
    input: z
      .object({
        repoPath: z.string().min(1),
        path: z.string().min(1),
      })
      .strict(),
    output: z
      .object({
        removed: z.boolean(),
        freedMb: z.number(),
        existed: z.boolean().optional(),
        preservedCommit: z.string().optional(),
        preservedFiles: z.number().int().nonnegative().optional(),
        savedHead: z.string().optional(),
        error: z.string().optional(),
      })
      .strict(),
  },
  archiveCodexSession: {
    input: nativeArchiveInput,
    output: z.object({
      status:z.enum(["ready","already","archived"]),
      proof:z.string().optional(),
    }).strict(),
  },
  admissionCheck: {
    input: z.object({ cwd: z.string().min(1) }).strict(),
    output: z
      .object({
        diskFreeGb: z.number().nullable(),
        memoryAvailable: z.boolean(),
        memoryError: z.string().optional(),
        availableGb: z.number().optional(),
        bookedGb: z.number().optional(),
        budgetGb: z.number().optional(),
        pressureLevel: z.number().optional(),
        leaseHolders: z.array(z.string()),
      })
      .strict(),
  },
});

export const hostSignals = {} satisfies ExperimentalHostSignals;

export type HostContract = typeof hostContract;
