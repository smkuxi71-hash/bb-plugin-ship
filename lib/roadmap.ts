export type RoadmapStepState = "done" | "current" | "upcoming";

export type RoadmapStep = {
  id: "design" | "plan" | "wave" | "final" | "done";
  label: string;
  state: RoadmapStepState;
};

const ROADMAP_STEPS: Array<{ id: RoadmapStep["id"]; label: string }> = [
  { id: "design", label: "Дизайн" },
  { id: "plan", label: "Техплан" },
  { id: "wave", label: "Части" },
  { id: "final", label: "Финал" },
  { id: "done", label: "Готово" },
];

const PHASE_BY_STAGE: Record<string, number> = {
  prepare: 0,
  design: 0,
  design_gate: 0,
  plan: 1,
  plan_review: 1,
  plan_gate: 1,
  question_gate: 1,
  wave: 2,
  part_gate: 2,
  final_review: 3,
  final_gate: 3,
  done: 4,
  blocked: 2,
  stop_requested: 2,
  stopped: 2,
};

function phaseFromGate(gateKind?: string): number | null {
  if (!gateKind) return null;
  if (gateKind === "design") return 0;
  if (gateKind === "plan_impasse") return 1;
  if (gateKind === "part_impasse") return 2;
  if (gateKind === "final_review_changes" || gateKind === "final_verify_failed") return 3;
  return null;
}

export function roadmapSteps(
  stage: string,
  options: { hasParts?: boolean; gateKind?: string } = {},
): RoadmapStep[] {
  let current = PHASE_BY_STAGE[stage] ?? 0;
  if (stage === "blocked" || stage === "question_gate") {
    const gatePhase = phaseFromGate(options.gateKind);
    current = gatePhase ?? (options.hasParts ? 2 : 1);
  }
  if (stage === "done") {
    return ROADMAP_STEPS.map((step) => ({ ...step, state: "done" as const }));
  }
  return ROADMAP_STEPS.map((step, index) => ({
    ...step,
    state:
      index < current
        ? "done"
        : index === current
          ? "current"
          : "upcoming",
  }));
}

/**
 * Раскладывает части по этапам карты: части без зависимостей идут первыми,
 * зависимые — на следующем этапе после самой глубокой зависимости.
 */
export function partWaves<T extends { id: string; dependsOn?: readonly string[] }>(
  parts: readonly T[],
): T[][] {
  const byId = new Map(parts.map((part) => [part.id, part]));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();

  const visit = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const part = byId.get(id);
    let next = 0;
    for (const dep of part?.dependsOn ?? []) {
      if (dep === id || !byId.has(dep)) continue;
      next = Math.max(next, visit(dep) + 1);
    }
    visiting.delete(id);
    depth.set(id, next);
    return next;
  };

  for (const part of parts) visit(part.id);
  const waves: T[][] = [];
  for (const part of parts) {
    const index = depth.get(part.id) ?? 0;
    (waves[index] ??= []).push(part);
  }
  return waves.map((wave) => wave ?? []);
}
