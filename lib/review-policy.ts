import type { Finding, PartState, RunState, Verdict } from "./types";

export type Options = {
  route?: "Solo" | "Solo + Review" | "Team" | "Full Ship" | "Research" | "Auto";
  risk?: "low" | "normal" | "high";
  rounds?: number;
  projectMaxRounds?: number;
  maxCalls?: number;
  singlePass?: boolean;
};
export function policy(o: Options = {}) {
  const risk =
    o.risk ??
    (o.route === "Full Ship" ? "high" : o.route === "Solo" ? "low" : "normal");
  return {
    limit: Math.min(
      o.projectMaxRounds === undefined
        ? Number.MAX_SAFE_INTEGER
        : Math.max(0, Math.floor(o.projectMaxRounds)),
      o.rounds && Number.isSafeInteger(o.rounds) && o.rounds > 0
        ? o.rounds
        : { low: 2, normal: 3, high: 4 }[risk],
    ),
    maxCalls: o.maxCalls ?? 64,
    infra: o.singlePass ? 1 : 2,
  };
}
export type Action =
  | "ACCEPT_WITH_DEBT"
  | "RETRY_ONCE"
  | "CHANGE_WRITER"
  | "CHANGE_REVIEWER"
  | "REPLAN"
  | "CHANGE_APPROACH"
  | "VERIFY_ONLY"
  | "PAUSE"
  | "stop";
type RecordEntry = {
  checks?: string;
  writer?: string;
  sha?: string;
  round: number;
  verdict: Verdict;
  time: number;
  source: string;
};
export type History = {
  calls: number;
  rounds: number;
  errors: number;
  fixes: number;
  escalations: number;
  repeats: number;
  extra: number;
  permit?: boolean;
  targeted?: boolean;
  /** После REPLAN: сколько проверок/раундов правок можно провести без гейта. */
  freeReviews?: number;
  eligible?: string;
  reviews: RecordEntry[];
  decisions: {
    gate: string;
    action: string;
    time: number;
    sha?: string;
    reason?: string;
  }[];
  debt?: {
    project: string;
    run: string;
    task: string;
    part: string;
    sha: string;
    gate: string;
    owner: string;
    time: number;
    reason: string;
    findings: Finding[];
    revisit: string;
    integrated?: string;
  };
};
export function history(s: RunState, p: PartState): History {
  const map = (s.reviewHistory ??= {});
  const n = p.reviewRound ?? 0;
  return (map["part:" + p.id] ??= {
    calls: n,
    rounds: n,
    errors: 0,
    fixes: p.attempts,
    escalations: 0,
    repeats: 0,
    extra: 0,
    reviews: [],
    decisions: [],
  });
}
export function total(s: RunState) {
  return Object.values(s.reviewHistory ?? {}).reduce(
    (n, h) => n + h.calls,
    (s.planCalls ?? 0) + (s.finalCalls ?? 0),
  );
}
export function allowed(s: RunState, h: History) {
  const opts = policy(s.reviewOptions);
  if (total(s) >= opts.maxCalls) return false;
  if ((h.freeReviews ?? 0) > 0) return true;
  return (
    h.permit ||
    (!h.targeted &&
      h.rounds < opts.limit &&
      h.errors < opts.infra &&
      h.calls < opts.limit + opts.infra)
  );
}
export function classify(v: Verdict) {
  if (v.verdict === "INCONCLUSIVE") return "gate";
  if (!v.findings.length) return v.verdict === "APPROVE" ? "pass" : "gate";
  if (
    v.findings.some(
      (f) =>
        !/^P[0-3]$/.test(f.severity ?? "") ||
        ![
          f.id,
          f.file,
          f.category,
          f.text,
          f.effect,
          f.evidence,
          f.criterion,
          f.fix,
        ].every((x) => x?.trim()) ||
        typeof f.required !== "boolean",
    )
  )
    return "gate";
  if (new Set(v.findings.map((f) => f.id)).size !== v.findings.length)
    return "gate";
  if (
    v.findings.some(
      (f) => f.required || f.severity === "P0" || f.severity === "P1",
    )
  )
    return v.verdict === "REQUEST_CHANGES" ? "fix" : "gate";
  return v.findings.some((f) => f.severity === "P2") ? "debt" : "pass";
}
export function record(
  h: History,
  v: Verdict,
  sha: string | undefined,
  source: string,
  time: number,
) {
  h.eligible = undefined;
  if (h.reviews.some((r) => r.source === source)) return "gate";
  h.rounds++;
  for (const f of v.findings) {
    const previous = h.reviews
      .flatMap((r) => r.verdict.findings)
      .find((x) => x.id && x.id === f.id);
    if (previous) h.repeats++;
    f.firstRound = previous?.firstRound ?? h.rounds;
    f.status =
      previous?.status === "verified"
        ? "reopened"
        : previous
          ? "confirmed"
          : "new";
  }
  const result = v.sha && v.sha !== sha ? "gate" : classify(v);
  if (result === "pass" || result === "debt") {
    for (const prior of h.reviews.at(-1)?.verdict.findings ?? []) {
      if (!v.findings.some((f) => f.id === prior.id)) prior.status = "verified";
    }
  }
  if (result === "gate") for (const f of v.findings) f.status = "decision";
  h.reviews.push({ sha, round: h.rounds, verdict: v, time, source });
  if (result === "debt" && sha && (!v.sha || v.sha === sha)) h.eligible = sha;
  return result;
}
export function actions(h: History, p: PartState, s: RunState) {
  const list: {
    id: Action;
    title: string;
    effect: string;
    paid: boolean;
    role: string;
    recommended?: boolean;
  }[] = [];
  if (h.eligible && h.eligible === p.reviewedSha && p.branch && p.worktree)
    list.push({
      id: "ACCEPT_WITH_DEBT",
      title: "Принять с долгом",
      effect:
        "Слить проверенный SHA и проверить срез. Далее возможны платные части.",
      paid: false,
      role: "—",
    });
  const reviews = h.reviews;
  const lastCount = reviews.at(-1)?.verdict.findings.length ?? 0;
  const prevCount =
    reviews.length > 1 ? reviews.at(-2)?.verdict.findings.length : undefined;
  const noProgress =
    (h.extra ?? 0) > 0 &&
    prevCount !== undefined &&
    lastCount >= prevCount;
  if (total(s) < policy(s.reviewOptions).maxCalls) {
    list.push(
      ...(noProgress
        ? []
        : [
            {
              id: "RETRY_ONCE" as const,
              title: "Ещё одна попытка",
              effect: "Тот же исполнитель, одна правка и целевое ревью",
              paid: true,
              role: "Writer + Review",
            },
          ]),
      {
        id: "CHANGE_WRITER",
        title: "Сменить исполнителя",
        effect: "Новый чип от текущего результата, одна правка и проверка",
        paid: true,
        role: "Writer + Review",
      },
      {
        id: "CHANGE_APPROACH",
        title: "Изменить подход",
        effect: "Текущий исполнитель получит ваше указание без планировщика",
        paid: true, role: "Writer + Review",
      },
      {
        id: "REPLAN",
        title: "Пересмотреть техплан части",
        effect: "Планировщик → новый исполнитель → ревью. До трёх возвратов на исправление",
        paid: true, role: "Planner + Writer + Review",
      },
    );
    if (p.worktree && p.branch)
      list.push({
        id:"VERIFY_ONLY",title:"Повторить проверку",
        effect:"Проверить текущую версию и передать на ревью без запуска исполнителя",
        paid:true,role:"Review",
      },{
        id: "CHANGE_REVIEWER",
        title: "Сменить ревьюера",
        effect: "Проверки и одно новое ревью",
        paid: true,
        role: "Review",
      });
  }
  list.push(
    {
      id: "PAUSE",
      title: "Приостановить",
      effect: "Остаться у решения без новых вызовов",
      paid: false,
      role: "—",
    },
    {
      id: "stop",
      title: "Остановить",
      effect: "Завершить работу с сохранением результатов",
      paid: false,
      role: "—",
    },
  );
  const has = (id: Action) => list.some((item) => item.id === id);
  let recommended: Action | undefined;
  if (has("VERIFY_ONLY") && s.failure?.reason?.includes("Версия изменилась")) recommended="VERIFY_ONLY";
  else if (has("CHANGE_WRITER") && /Конфликт рабочей папки|HTTP 409/.test(s.failure?.reason??"")) recommended="CHANGE_WRITER";
  else if (has("ACCEPT_WITH_DEBT")) recommended = "ACCEPT_WITH_DEBT";
  else if (
    has("RETRY_ONCE") &&
    (lastCount <= 2 || (prevCount !== undefined && lastCount < prevCount))
  )
    recommended = "RETRY_ONCE";
  else if (
    has("REPLAN") &&
    (noProgress ||
      lastCount > 2 ||
      (prevCount !== undefined && lastCount >= prevCount && h.rounds >= 2))
  )
    recommended = "REPLAN";
  else if (has("CHANGE_WRITER")) recommended = "CHANGE_WRITER";
  else if (has("REPLAN")) recommended = "REPLAN";
  else if (has("PAUSE")) recommended = "PAUSE";
  if (recommended)
    for (const item of list)
      if (item.id === recommended) item.recommended = true;
  return list;
}

// Only an unchanged, already integrated exception can pass without another vote.
export function finalOutcome(s: RunState, v: Verdict) {
  const result = classify(v);
  if (result !== "debt") return result;
  const debts = Object.values(s.reviewHistory ?? {}).flatMap((h) =>
    h.debt?.integrated ? h.debt.findings : [],
  );
  return v.findings.every(
    (f) =>
      f.severity === "P3" ||
      debts.some(
        (d) =>
          d.id === f.id &&
          d.file === f.file &&
          d.category === f.category &&
          d.criterion === f.criterion &&
          d.effect === f.effect &&
          d.evidence === f.evidence,
      ),
  )
    ? "pass"
    : "debt";
}
