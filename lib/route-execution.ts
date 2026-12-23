import { digestOf, parsePlan } from "./engine";
import { decide, escalate, reviewFor, type Inputs, type RouteState } from "./routing";
import type { StartInput, RunState, PartState } from "./types";
import { reassess, verifyChanges } from "./controls";
import { verifyTrustedLogic, type GuardedPort } from "./route-runtime";
export function initialize(
  s: RunState,
  input: StartInput,
  rules: Partial<Inputs>,
  maxCalls: number,
  pendingRoot = false,
) {
  const r: RouteState = pendingRoot ? {
    version: 1 as const, requested: input.executionMode ?? "auto" as const,
    mode: "solo" as const, reason: "Режим ещё не выбран", risk: "normal" as const,
    rules: rules.rules ?? "stable-v1" as const,
    assessment: {complexity:"local", uncertainty:false, reversible:false, independent:0,
      specification:!!input.approvedPlan, result:"code"},
    review:false, criticalResearch:false, history:[], revision:0, maxCalls,
    accepted:{}, omitted:[], evidence:[],
  } : decide({ ...input, ...rules });
  r.maxCalls = maxCalls;
  r.controls = input.controls ?? [];
  s.route = r;
  s.reviewOptions = reviewFor(r, s.reviewOptions);
  if (input.approvedPlan) {
    const plan = parsePlan(JSON.stringify(input.approvedPlan));
    if (
      !plan ||
      plan.parts.some(
        (p) =>
          !p.ownedPaths.length ||
          p.ownedPaths.some((x) => x.startsWith("/") || x.split("/").includes("..")),
      )
    )
      throw Error("Проверьте зависимости и границы готового плана");
    s.plan = { revision: 1, reviewAttempts: 0, json: plan, digest: digestOf(plan) };
    s.parts = plan.parts.map((p) => ({ ...p, status: "pending", attempts: 0 }));
  }
}
export function prepareWave(s: RunState) {
  const r = s.route!;
  r.candidate = s.baseSha;
  if (s.plan?.json) {
    s.stage = r.mode === "full_ship" ? "plan_review" : "wave";
    return;
  }
  if (r.mode === "full_ship") {
    s.stage = "design";
    return;
  }
  if (r.mode === "team") {
    s.stage = "plan";
    return;
  }
  s.parts = [
    {
      id: "task",
      title: s.task.slice(0, 100),
      brief: s.task,
      dependsOn: [],
      verify: [],
      attempts: 0,
      status: "pending",
      ownedPaths: r.controls?.map((c) => c.path) ?? [],
    },
  ];
  s.stage = "wave";
}
export async function verifyCandidate(
  port: GuardedPort,
  s: RunState,
  head: string,
  part?: PartState,
) {
  const r = s.route!,
    cwd = part?.worktree ?? s.slicePath,
    base = part?.baseSha ?? s.baseSha;
  const changes = await port.inspect(s.hostId, cwd, base, head);
  const risk = reassess(changes);
  if ((risk === "high" && (r.risk !== "high" || r.blockedRisk)) || risk === "unknown") {
    r.blockedRisk = true;
    r.risk = "high";
    if (!r.rootFlow) escalate(r, "full_ship", "Изменились риск или состав diff");
    s.reviewOptions = reviewFor(r, s.reviewOptions);
    throw Error("Изменение требует согласования области и усиленной проверки");
  }
  if (risk === "normal" && r.mode === "solo" && r.rootFlow)
    throw Error("Изменился риск Solo. Срез сохранён для решения владельца");
  if (risk === "normal" && r.mode === "solo") {
    r.risk = "normal";
    escalate(r, "solo_review", "Фактический diff требует независимой проверки");
    s.reviewOptions = reviewFor(r, s.reviewOptions);
  }
  const controls = (r.controls ?? []).filter((c) => changes.some((x) => x.path === c.path));
  if (!changes.length) throw Error("Нет изменений кандидата");
  const proof =
    risk === "low"
      ? verifyChanges(head, changes, controls)
      : await verifyTrustedLogic(port, s.hostId, cwd, base, head, changes, controls);
  if (
    !proof ||
    proof.some((p) => p.sha !== head || !p.control) ||
    changes.some((c) => !proof.some((p) => p.scope === c.path))
  )
    throw Error("Отсутствует доверенный Verify на точном SHA");
  if (
    !part &&
    s.parts.every((p) => p.status === "integrated") &&
    r.controls?.some((c) => !proof.some((p) => p.scope === c.path))
  )
    throw Error("Не проверены все заявленные цели");
  for (const p of proof)
    if (
      !r.evidence.some((x) => x.sha === p.sha && x.scope === p.scope && x.control === p.control)
    )
      r.evidence.push(p);
  return proof;
}
