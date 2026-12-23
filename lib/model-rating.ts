import { ROLE_NAMES, type Assignments, type RoleAssignment, type RoleName } from "./types";

export type ModelPreference = {
  role: RoleName;
  provider: string;
  model?: string;
  reasoningLevel?: string;
  picks: number;
  score: number;
  lastUsedAt: number;
};

const ROLE_SET = new Set<string>(ROLE_NAMES);

export function preferenceKey(role: RoleName, assignment: RoleAssignment): string {
  return [
    role,
    assignment.provider,
    assignment.model ?? "",
    assignment.reasoningLevel ?? "",
  ].join("\u0000");
}

export function parseModelPreferences(raw: unknown): ModelPreference[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, ModelPreference>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const value = item as Record<string, unknown>;
    const role = typeof value.role === "string" && ROLE_SET.has(value.role)
      ? (value.role as RoleName)
      : null;
    const provider = typeof value.provider === "string" ? value.provider.trim() : "";
    if (!role || !provider) continue;
    const model = typeof value.model === "string" ? value.model.trim() : "";
    const reasoningLevel = typeof value.reasoningLevel === "string"
      ? value.reasoningLevel.trim()
      : "";
    const picks = typeof value.picks === "number" && Number.isFinite(value.picks)
      ? Math.max(1, Math.floor(value.picks))
      : 1;
    const score = typeof value.score === "number" && Number.isFinite(value.score)
      ? Math.max(0, value.score)
      : picks;
    const lastUsedAt = typeof value.lastUsedAt === "number" && Number.isFinite(value.lastUsedAt)
      ? value.lastUsedAt
      : 0;
    const pref: ModelPreference = {
      role,
      provider,
      ...(model !== "" ? { model } : {}),
      ...(reasoningLevel !== "" ? { reasoningLevel } : {}),
      picks,
      score,
      lastUsedAt,
    };
    byKey.set(preferenceKey(role, pref), pref);
  }
  return [...byKey.values()];
}

export function recordOwnerPick(
  preferences: readonly ModelPreference[],
  role: RoleName,
  assignment: RoleAssignment,
  now: number,
): ModelPreference[] {
  if (!assignment.provider) return [...preferences];
  const key = preferenceKey(role, assignment);
  const existing = preferences.find((item) => preferenceKey(item.role, item) === key);
  const next: ModelPreference = existing
    ? {
        ...existing,
        picks: existing.picks + 1,
        score: existing.picks + 1,
        lastUsedAt: now,
      }
    : {
        role,
        provider: assignment.provider,
        ...(assignment.model ? { model: assignment.model } : {}),
        ...(assignment.reasoningLevel ? { reasoningLevel: assignment.reasoningLevel } : {}),
        picks: 1,
        score: 1,
        lastUsedAt: now,
      };
  return [...preferences.filter((item) => item !== existing), next];
}

export function rankModelPreferences(
  preferences: readonly ModelPreference[],
  role?: RoleName,
): ModelPreference[] {
  return preferences
    .filter((item) => role === undefined || item.role === role)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.lastUsedAt - a.lastUsedAt ||
        b.picks - a.picks ||
        a.provider.localeCompare(b.provider) ||
        (a.model ?? "").localeCompare(b.model ?? ""),
    );
}

export function preferredAssignment(
  role: RoleName,
  preferences: readonly ModelPreference[],
  fallback?: RoleAssignment | null,
  available?: (assignment: RoleAssignment) => boolean,
): RoleAssignment | null {
  const canUse = available ?? (() => true);
  for (const pref of rankModelPreferences(preferences, role)) {
    const candidate: RoleAssignment = {
      provider: pref.provider,
      ...(pref.model ? { model: pref.model } : {}),
      ...(pref.reasoningLevel ? { reasoningLevel: pref.reasoningLevel } : {}),
      ...(fallback?.permissionMode ? { permissionMode: fallback.permissionMode } : {}),
    };
    if (canUse(candidate)) return candidate;
  }
  if (fallback && canUse(fallback)) return fallback;
  return null;
}

export function hasAssignmentChoice(
  a: RoleAssignment | undefined,
  b: RoleAssignment | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.provider === b.provider &&
    (a.model ?? "") === (b.model ?? "") &&
    (a.reasoningLevel ?? "") === (b.reasoningLevel ?? "")
  );
}

export function rememberedChanges(
  defaults: Assignments,
  changes: Assignments,
): Partial<Assignments> {
  const out: Partial<Assignments> = {};
  for (const role of ROLE_NAMES) {
    const incoming = changes[role];
    if (!incoming?.provider) continue;
    if (hasAssignmentChoice(defaults[role], incoming)) continue;
    out[role] = incoming;
  }
  return out;
}
