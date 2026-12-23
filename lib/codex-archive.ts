import { z } from "zod";
import type { ChipRow, RunState } from "./types";

export const archiveRestMs = 24 * 60 * 60 * 1000;
const servicePurposes = new Set(["design", "plan", "plan_review", "part_review", "final_review"]);

export function canRecordCodexCleanup(state: RunState, chip: ChipRow) {
  const assignment = chip.meta.assignment as {provider?: string} | undefined;
  return state.rootThreadId && chip.threadId && chip.threadId !== state.rootThreadId &&
    chip.worktree && chip.branch && chip.worktree !== state.slicePath &&
    servicePurposes.has(chip.purpose) && chip.status === "done" && assignment?.provider === "codex" &&
    typeof chip.meta.output === "string" && !!chip.meta.output.trim();
}

export const nativeArchiveInput = z.object({
  threadId: z.uuid(),
  turnId: z.uuid(),
  completedAt: z.number().int().positive(),
  worktree: z.string().min(1),
  repoPath: z.string().min(1),
  branch: z.string().min(1),
  savedHead: z.string().regex(/^[0-9a-f]{40}$/),
  confirm: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict();

export type ArchiveEvidenceRow = {threadId: string; seq: number; type: string; createdAt: number; scope: unknown; data: unknown};

export function oneShotCodexTurn(rows: ArchiveEvidenceRow[], threadId: string, now: number) {
  const scope = (row: ArchiveEvidenceRow) => row.scope as {kind?: string; turnId?: string} | undefined;
  const data = (row: ArchiveEvidenceRow) => row.data as {
    originPluginId?: string; requestId?: string; clientRequestId?: string;
    providerThreadId?: string; providerCheckpointId?: string; status?: string; item?: {type?:string};
  } | undefined;
  if (rows.some(row => row.threadId !== threadId)) return;
  const requests = rows.filter(row => row.type === "client/turn/requested");
  const accepted = rows.filter(row => row.type === "turn/input/accepted");
  const completed = rows.filter(row => row.type === "turn/completed");
  const started = rows.filter(row => row.type === "turn/started");
  if (requests.length !== 1 || accepted.length !== 1 || completed.length !== 1 || started.length !== 1) return;
  const [request] = requests, [input] = accepted, [done] = completed;
  const turn = scope(done)?.turnId;
  const providerId = data(done)?.providerThreadId;
  const checkpoint = data(done)?.providerCheckpointId;
  if (!turn || scope(input)?.turnId !== turn || scope(started[0])?.turnId !== turn ||
      data(request)?.originPluginId !== "ship" || !data(request)?.requestId ||
      data(request)?.requestId !== data(input)?.clientRequestId ||
      data(done)?.status !== "completed" || request.seq >= input.seq || input.seq >= done.seq ||
      !Number.isSafeInteger(done.createdAt) || done.createdAt <= 0 || done.createdAt > now - archiveRestMs ||
      !z.uuid().safeParse(providerId).success || !z.uuid().safeParse(checkpoint).success ||
      rows.some(row => {
        const native = data(row)?.providerThreadId;
        const itemType = data(row)?.item?.type;
        return (itemType && /collab|subagent/i.test(itemType)) || (native && native !== providerId) || (scope(row)?.kind === "turn" && scope(row)?.turnId !== turn) ||
          (row.seq > done.seq && !["thread/tokenUsage/updated", "thread/contextWindowUsage/updated",
            "provider/rateLimits/updated"].includes(row.type));
      })) return;
  return { threadId: providerId!, turnId: checkpoint!, completedAt: done.createdAt };
}
