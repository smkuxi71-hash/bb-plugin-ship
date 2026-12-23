import {partActivity} from "./lib/part-activity";
import {partWaves, roadmapSteps} from "./lib/roadmap";
import type {Speed} from "./lib/speed";
import {labels,modes,type Mode} from "./lib/routing";
import type {Assignments, GateDecision, QuestionOption} from "./lib/types";
// bb-plugin-ship — страница «Ship» в BB: запуск задачи, гейты владельца,
// части, чипы-потоки и журнал. Данные идут через RPC, обновления — realtime.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import type {
  GateView,
  ProjectOption,
  ProviderCatalogEntry,
  PultState,
  RunView,
  ShipStateOutput,
  TaskView,
} from "./lib/view";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";

const CHANGED = "ship-changed";

const PAGE_SHELL_CLASS =
  "h-full min-h-0 w-full min-w-0 max-w-full flex-1 overflow-y-auto overflow-x-hidden";
const PAGE_CONTAINER_CLASS =
  "mx-auto box-border w-full min-w-0 max-w-4xl space-y-4 px-3 pb-8 pt-3 sm:px-4 md:px-5 md:pt-4";
const LINK_PILL_CLASS =
  "inline-flex min-h-8 items-center justify-center rounded-md border border-border bg-background/60 px-2.5 py-1 text-xs font-medium leading-tight whitespace-nowrap transition-colors hover:bg-accent max-md:pointer-coarse:min-h-9";
const WRAP_BUTTON_CLASS =
  "h-auto min-h-8 max-w-full justify-start whitespace-normal py-1.5 text-left leading-snug break-words [overflow-wrap:anywhere] max-md:pointer-coarse:min-h-10";
const ANYWHERE_CLASS = "min-w-0 break-words [overflow-wrap:anywhere]";

function useShipState() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<ShipStateOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const report = useCallback((cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);
  const refetch = useCallback(() => {
    rpc.call("ship_state").then((result) => {
      setState(result);
      setError(null);
    }, report);
  }, [rpc, report]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime(CHANGED, refetch);
  return { rpc, state, error, report, refetch };
}

function Card({
  title,
  children,
  right,
}: {
  title: ReactNode;
  children: ReactNode;
  right?: ReactNode;
}) {
  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-xs">
      <header className="flex flex-col gap-2 border-b border-border px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:px-4">
        <h2 className="min-w-0 flex-1 text-sm font-semibold break-words [overflow-wrap:anywhere]">
          {title}
        </h2>
        {right ? (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 sm:shrink-0 sm:justify-end">
            {right}
          </div>
        ) : null}
      </header>
      <div className="min-w-0 px-3 py-3 sm:px-4">{children}</div>
    </section>
  );
}

const SHIP_PAGES = [
  { path: "/plugins/ship/ship", label: "Ship · запуски", shortLabel: "Запуски", id: "ship" },
  { path: "/plugins/ship/tasks", label: "Задачи Ship", shortLabel: "Задачи", id: "tasks" },
  { path: "/plugins/ship/pult", label: "Пульт Ship", shortLabel: "Пульт", id: "pult" },
] as const;

function ShipNav({ active }: { active: "ship" | "tasks" | "pult" }) {
  return (
    <nav
      aria-label="Навигация Ship"
      className="grid w-full min-w-0 grid-cols-3 gap-1 rounded-xl border border-border bg-card p-1 shadow-xs sm:inline-flex sm:w-auto sm:flex-wrap sm:items-center"
    >
      {SHIP_PAGES.map((page) => (
        <a
          key={page.id}
          href={page.path}
          aria-current={active === page.id ? "page" : undefined}
          className={
            active === page.id
              ? "flex min-h-9 items-center justify-center rounded-lg bg-accent px-2 py-1.5 text-center text-xs font-semibold text-foreground shadow-xs transition-colors sm:min-h-8 sm:px-3"
              : "flex min-h-9 items-center justify-center rounded-lg px-2 py-1.5 text-center text-xs font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground sm:min-h-8 sm:px-3"
          }
        >
          <span className="sm:hidden">{page.shortLabel}</span>
          <span className="hidden sm:inline">{page.label}</span>
        </a>
      ))}
    </nav>
  );
}

const STAGE_LABELS: Record<string, string> = {
  prepare: "Подготовка",
  design: "Дизайн",
  design_gate: "Гейт дизайна · ждёт вас",
  plan: "Техплан",
  plan_review: "Ревью плана",
  plan_gate: "Разбор плана · ждёт вас",
  question_gate: "Вопрос команды · ждёт вас",
  wave: "Волна частей",
  part_gate: "Разбор части · ждёт вас",
  final_review: "Итоговое ревью",
  final_gate: "Финальный гейт · ждёт вас",
  blocked: "Блокер · ждёт вас",
  stop_requested: "Остановка",
  done: "Готово",
  stopped: "Остановлено",
};

function StageBadge({ stage }: { stage: string }) {
  const active = [
    "prepare",
    "design",
    "plan",
    "plan_review",
    "wave",
    "final_review",
  ].includes(stage);
  const waiting =
    stage === "design_gate" ||
    stage === "plan_gate" ||
    stage === "question_gate" ||
    stage === "part_gate" ||
    stage === "final_gate" ||
    stage === "blocked";
  return (
    <span
      title={stage}
      className={
        stage === "done"
          ? "inline-flex max-w-full flex-wrap items-center gap-x-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-xs font-medium leading-snug text-emerald-600 dark:text-emerald-400"
          : stage === "blocked" || stage === "stopped"
            ? "inline-flex max-w-full flex-wrap items-center gap-x-1 rounded bg-destructive/15 px-1.5 py-0.5 text-xs font-medium leading-snug text-destructive"
            : waiting
              ? "inline-flex max-w-full flex-wrap items-center gap-x-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-xs font-medium leading-snug text-amber-700 dark:text-amber-400"
              : active
                ? "inline-flex max-w-full flex-wrap items-center gap-x-1 rounded bg-blue-500/15 px-1.5 py-0.5 text-xs font-medium leading-snug text-blue-600 dark:text-blue-400"
                : "inline-flex max-w-full flex-wrap items-center gap-x-1 rounded bg-muted px-1.5 py-0.5 text-xs font-medium leading-snug text-muted-foreground"
      }
    >
      <span>{STAGE_LABELS[stage] ?? stage}</span>
      <span className="font-mono text-[10px] opacity-60">{stage}</span>
    </span>
  );
}

const QUESTION_OPTION_LINE =
  /^\s*(?:[-*]\s*)?([A-Z\u0410-\u042f\u0401])\s*(?:\([^)]{0,80}\))?\s*(?:\u2014|\u2013|[:.)])\s+.+$/u;

function payloadQuestionOptions(payload: Record<string, unknown>): QuestionOption[] {
  if (!Array.isArray(payload.options)) return [];
  return payload.options
    .filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null,
    )
    .map((item) => {
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (id === "" || text === "") return null;
      return {
        id,
        text,
        ...(item.recommended === true ? { recommended: true } : {}),
      };
    })
    .filter((option): option is QuestionOption => option !== null);
}

function questionTextWithoutOptions(
  question: string,
  options: QuestionOption[],
): string {
  if (options.length === 0) return question;
  const result = question
    .split(/\r?\n/u)
    .filter((line) => !QUESTION_OPTION_LINE.test(line))
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return result === "" ? question : result;
}

function optionAnswer(option: QuestionOption): string {
  return `${option.id}${option.recommended ? " (рекомендую)" : ""} — ${option.text}`;
}

function QuestionOptionsList({
  options,
  pending,
  onPick,
}: {
  options: QuestionOption[];
  pending: boolean;
  onPick: (option: QuestionOption) => void;
}) {
  if (options.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      {options.map((option) => (
        <Button
          key={option.id}
          type="button"
          size="sm"
          variant={option.recommended ? "default" : "outline"}
          disabled={pending}
          className={WRAP_BUTTON_CLASS}
          onClick={() => onPick(option)}
        >
          <span className="shrink-0 font-semibold">
            {option.id}
            {option.recommended ? " · рекомендую" : ""}
          </span>
          <span className="min-w-0">{option.text}</span>
        </Button>
      ))}
    </div>
  );
}

type PartImpasseFinding = {
  text?: string;
  file?: string;
  line?: number;
  severity?: string;
  effect?: string;
  required?: boolean;
  external?: boolean;
};

function PartImpasseBody({
  payload,
  findings,
}: {
  payload: Record<string, unknown>;
  findings: PartImpasseFinding[];
}) {
  const externalFlags = Array.isArray(payload.findingExternal)
    ? (payload.findingExternal as boolean[])
    : [];
  const task = typeof payload.task === "string" ? payload.task : "";
  const headline = typeof payload.headline === "string" ? payload.headline : "";
  const summary = typeof payload.summary === "string" ? payload.summary : "";
  const reason = typeof payload.reason === "string" ? payload.reason : "";
  const reasonShort =
    typeof payload.reasonShort === "string"
      ? payload.reasonShort
      : (reason.split(" · ")[0] ?? reason);
  return (
    <div className={`mt-2 space-y-1.5 ${ANYWHERE_CLASS}`}>
      {task ? <p className="text-sm font-medium text-foreground">{task}</p> : null}
      {headline ? <p className="text-sm font-semibold">{headline}</p> : null}
      {summary ? <p className="text-xs text-muted-foreground">{summary}</p> : null}
      {reasonShort ? <p className="text-sm">{reasonShort}</p> : null}
      {reason && reason !== reasonShort ? (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Подробности ревью</summary>
          <p className={`mt-1 whitespace-pre-wrap ${ANYWHERE_CLASS}`}>{reason}</p>
        </details>
      ) : null}
      {findings.length > 0 ? (
        <ul className="space-y-1 text-xs">
          {findings.map((finding, index) => (
            <li
              key={index}
              className={`${ANYWHERE_CLASS} ${finding.external || externalFlags[index] ? "text-muted-foreground" : ""}`}
            >
              {finding.external || externalFlags[index] ? "зависимость · " : ""}
              {finding.file
                ? `${finding.file}${typeof finding.line === "number" ? `:${finding.line}` : ""} — `
                : ""}
              {finding.severity ? `${finding.severity} ` : ""}
              {finding.text ?? ""}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function GateCard({
  gate,
  runId,
  assignments,
  rpc,
  report,
  refetch,
}: {
  gate: GateView;
  runId: string;
  assignments?: RunView["assignments"];
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>;
  report: (cause: unknown) => void;
  refetch: () => void;
}) {
  const [comment, setComment] = useState("");
  const [pending, setPending] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const payload = (gate.payload ?? {}) as Record<string, unknown>;
  const questionOptions = payloadQuestionOptions(payload);
  const payloadRoles = (payload.roles ?? {}) as Record<
    string,
    { provider?: string; model?: string; reasoningLevel?: string } | undefined
  >;
  const [providers, setProviders] = useState<ProviderCatalogEntry[] | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [providersNonce, setProvidersNonce] = useState(0);
  const providersAttempted = useRef("");
  const [pendingAction, setPendingAction] = useState<
    "CHANGE_WRITER" | "CHANGE_REVIEWER" | "REPLAN" | null
  >(null);
  const [writerPick, setWriterPick] = useState<RolePick>(() =>
    rolePickFromAssignment(assignments?.writer ?? payloadRoles.writer),
  );
  const [reviewPick, setReviewPick] = useState<RolePick>(() =>
    rolePickFromAssignment(assignments?.review ?? payloadRoles.review),
  );
  useEffect(() => {
    if (!providers || providers.length === 0) return;
    setWriterPick((prev) => normalizeRolePick(prev, providers));
    setReviewPick((prev) => normalizeRolePick(prev, providers));
  }, [providers]);
  useEffect(() => {
    if (
      gate.kind !== "part_impasse" ||
      gate.status !== "pending" ||
      providers !== null
    )
      return;
    const attempt = String(providersNonce);
    if (providersAttempted.current === attempt) return;
    providersAttempted.current = attempt;
    let cancelled = false;
    setProvidersError(null);
    rpc.call("ship_providers").then(
      (result) => {
        if (!cancelled) {
          setProviders(result.providers);
          setProvidersError(null);
        }
      },
      (cause) => {
        if (!cancelled) {
          const message = cause instanceof Error ? cause.message : String(cause);
          setProvidersError(message);
          report(cause);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gate.kind, gate.status, providers, providersNonce, rpc, report]);
  const proposals = Array.isArray(payload.proposals)
    ? (payload.proposals as Array<{ title?: string; text?: string }>)
    : [];
  const findings = Array.isArray(payload.findings)
    ? (payload.findings as PartImpasseFinding[])
    : [];
  const planHasBlockers = findings.some(
    (f) => f.required === true || f.severity === "P0" || f.severity === "P1",
  );
  const resolve = (
    decision: GateDecision,
    nextAssignments?: Assignments,
    answerOverride?: string,
  ) => {
    setPending(true);
    setLocalError(null);
    const answer = (answerOverride ?? comment).trim();
    rpc
      .call("ship_gate_resolve", {
        runId,
        gateId: gate.id,
        decision,
        ...(answer !== "" ? { comment: answer } : {}),
        ...(nextAssignments !== undefined
          ? { assignments: nextAssignments }
          : {}),
      })
      .then(() => {
        setComment("");
        setPendingAction(null);
        refetch();
      }, (cause) => {
        const message = cause instanceof Error ? cause.message : String(cause);
        setLocalError(message);
        report(cause);
      })
      .finally(() => setPending(false));
  };
  if (gate.status !== "pending") {
    return (
      <div className={`rounded border border-border px-3 py-2 text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
        {gate.kind} · <span className="break-all font-mono">{gate.id}</span> ·{" "}
        {gate.response
          ? `${gate.response.decision}${gate.response.comment ? `: ${gate.response.comment}` : ""}`
          : "закрыт"}
      </div>
    );
  }
  if(pendingAction==="REPLAN") return <ReplanPanel catalog={providers} catalogError={providersError} retryCatalog={()=>{setProvidersError(null);setProvidersNonce((value)=>value+1);}} initialPlanner={normalizeRolePick(rolePickFromAssignment(assignments?.architect ?? payloadRoles.architect), providers)}
    writer={writerPick} setWriter={setWriterPick} busy={pending} error={localError} reason={payload.reason} comment={comment}
    back={()=>setPendingAction(null)} submit={a=>void resolve("REPLAN",a)}/>;
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-blue-500/40 bg-blue-500/5 px-3 py-3">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-sm font-semibold">Ждёт вашего решения: {gate.kind}</span>
        <code className="break-all text-xs text-muted-foreground">{gate.id}</code>
      </div>
      {gate.kind === "part_impasse" ? (
        <PartImpasseBody payload={payload} findings={findings} />
      ) : (
        <>
          {typeof payload.task === "string" ? (
            <p className={`mt-2 whitespace-pre-wrap text-sm text-muted-foreground ${ANYWHERE_CLASS}`}>
              {payload.task}
            </p>
          ) : null}
          {typeof payload.reason === "string" ? (
            <p className={`mt-2 whitespace-pre-wrap text-sm ${ANYWHERE_CLASS}`}>{payload.reason}</p>
          ) : null}
          {typeof payload.summary === "string" && payload.summary !== "" ? (
            <p className={`mt-2 whitespace-pre-wrap text-sm ${ANYWHERE_CLASS}`}>{payload.summary}</p>
          ) : null}
          {typeof payload.question === "string" && payload.question !== "" ? (
            <p className={`mt-2 whitespace-pre-wrap rounded border border-amber-500/30 bg-background px-2.5 py-1.5 text-sm ${ANYWHERE_CLASS}`}>
              Вопрос: {questionTextWithoutOptions(payload.question, questionOptions)}
            </p>
          ) : null}
          <QuestionOptionsList
            options={questionOptions}
            pending={pending}
            onPick={(option) =>
              resolve("approve", undefined, optionAnswer(option))
            }
          />
          {proposals.length > 0 ? (
            <div className="mt-3 space-y-2">
              {proposals.map((proposal, index) => (
                <details
                  key={index}
                  className="min-w-0 overflow-hidden rounded border border-border bg-background px-3 py-2"
                >
                  <summary className={`cursor-pointer text-sm font-medium ${ANYWHERE_CLASS}`}>
                    {proposal.title ?? `Предложение ${index + 1}`}
                  </summary>
                  <pre className="mt-2 max-h-64 max-w-full overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded bg-muted/40 p-2 text-xs">
                    {proposal.text}
                  </pre>
                </details>
              ))}
            </div>
          ) : null}
          {findings.length > 0 ? (
            <ul className={`mt-2 list-disc space-y-1 pl-5 text-sm ${ANYWHERE_CLASS}`}>
              {findings.map((finding, index) => (
                <li key={index}>
                  {finding.file ? `${finding.file}: ` : ""}
                  {finding.severity} {finding.text} {finding.effect}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
      {gate.kind === "plan_impasse" && planHasBlockers ? (
        <p className="mt-3 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-800 dark:text-amber-300">
          В плане есть обязательные или P0/P1-замечания. Можно вернуть техплан на
          доработку или принять их как обязательные требования к первым частям и
          выйти из планирования в реализацию — решение и список замечаний
          сохранятся в аудите.
        </p>
      ) : null}
      {gate.kind === "final_review_changes" ? (
        <p className="mt-3 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-800 dark:text-amber-300">
          {payload.allowApproval === true
            ? "Обязательных замечаний P0/P1 нет: можно принять с замечаниями или отправить на исправление."
            : "В итоговом ревью есть обязательное замечание, поэтому принять его нельзя. Нажмите «Исправить замечания» — Ship передаст замечания исполнителю и повторит проверку. Комментарий писать не обязательно."}
        </p>
      ) : null}
      <div className="mt-3 flex flex-col gap-2">
        {gate.kind==="part_impasse" ? <GateComment key={gate.id} gateId={gate.id} rpc={rpc} value={comment} disabled={pending} change={v=>{setComment(v);setLocalError(null)}}/> : <Input
          value={comment}
          onChange={(event) => setComment(event.target.value)}
          placeholder={
            gate.kind === "question" || gate.kind === "advice_question"
              ? "Ответ владельца (пусто — согласовано продолжение)"
              : gate.kind === "plan_impasse"
                ? "Что исправить в плане (комментарий для планировщика)"
                : gate.kind === "part_impasse"
                  ? "Комментарий для выбранного действия"
                  : gate.kind === "final_review_changes"
                    ? "Комментарий к исправлению (необязательно)"
                    : "Комментарий (необязательно)"
          }
          aria-label="Комментарий к решению"
        />}
        {localError !== null ? (
          <p role="alert" className={`rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive ${ANYWHERE_CLASS}`}>
            {localError}
          </p>
        ) : null}
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {gate.kind==="part_impasse" ? ((payload.actions??[{id:"PAUSE",title:"Обновить решение",effect:"Пауза"},{id:"stop",title:"Остановить"}]) as Array<{id:GateDecision;title:string;effect:string;paid?:boolean;recommended?:boolean}>).map(a=>
 <Button key={a.id} className={`${WRAP_BUTTON_CLASS} w-full sm:w-auto`} disabled={pending} onClick={()=>{
   if(a.id==="CHANGE_APPROACH" && comment.trim()===""){setLocalError("Для «Изменить подход» заполните поле «Комментарий»: опишите новый подход.");return;}
   if(a.id==="REPLAN"||a.id==="CHANGE_WRITER"||a.id==="CHANGE_REVIEWER"){setPendingAction(a.id);return;}
   void resolve(a.id);
 }}>{a.title} · {a.id==="REPLAN" ? "Выбрать модели" : a.effect}{a.recommended?" · рекомендую":""}</Button>) : <>
          {gate.kind === "plan_impasse" ? (
            <>
              <Button
                size="sm"
                className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
                variant={planHasBlockers ? "default" : "outline"}
                disabled={pending}
                onClick={() => resolve("approve")}
              >
                <Icon name="Check" className="size-4 shrink-0" />
                <span>
                  {planHasBlockers
                    ? "Выйти из планирования и начать реализацию"
                    : "Утвердить план и начать волну"}
                </span>
              </Button>
              <Button
                size="sm"
                className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
                variant="secondary"
                disabled={pending}
                onClick={() => resolve("reject")}
              >
                {planHasBlockers ? "Вернуть техплан на доработку" : "Вернуть на доработку"}
              </Button>
            </>
          ) : gate.kind === "final_review_changes" ? (
            <>
              {payload.allowApproval === true ? (
                <Button
                  size="sm"
                  className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
                  disabled={pending}
                  onClick={() => resolve("approve")}
                >
                  <Icon name="Check" className="size-4 shrink-0" />
                  <span>Принять с замечаниями</span>
                </Button>
              ) : null}
              <Button
                size="sm"
                className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
                variant={payload.allowApproval === true ? "secondary" : "default"}
                disabled={pending}
                onClick={() => resolve("reject")}
              >
                <span>Исправить замечания</span>
              </Button>
            </>
          ) : (
            <Button size="sm" className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`} disabled={pending || gate.kind==="final_verify_failed"} onClick={() => resolve("approve")}>
            <Icon name="Check" className="size-4 shrink-0" />
            <span>
              {gate.kind === "design"
                ? "Утвердить дизайн"
                : gate.kind === "question" || gate.kind === "advice_question"
                  ? "Ответить и продолжить"
                  : "Вернуть в работу / одобрить"}
            </span>
          </Button>
          )}
          {gate.kind === "design" ? (
            <Button
              size="sm"
              className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto"
              variant="secondary"
              disabled={pending}
              onClick={() => resolve("reject")}
            >
              Нужны правки
            </Button>
          ) : null}
          <Button
            size="sm"
            className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto"
            variant="outline"
            disabled={pending}
            onClick={() => resolve("stop")}
          >
            Остановить
          </Button></>}
        </div>
        {gate.kind === "part_impasse" && pendingAction !== null ? (
          <div className="min-w-0 overflow-hidden rounded-md border border-border bg-background p-2.5 text-xs">
            <div className="mb-1 font-semibold">
              {pendingAction !== "CHANGE_REVIEWER"
                ? (payload.limitChip ? "Выберите провайдера и модель для этой части. Ветка и незавершённые правки сохранятся." : "Выберите нового исполнителя")
                : "Выберите нового ревьюера"}
            </div>
            {providers === null ? (
              providersError !== null ? (
                <div className="space-y-1">
                  <p role="alert" className={`text-destructive ${ANYWHERE_CLASS}`}>
                    Не удалось загрузить каталог агентов: {providersError}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => {
                      setProvidersError(null);
                      setProvidersNonce((value) => value + 1);
                    }}
                  >
                    Повторить загрузку моделей
                  </Button>
                </div>
              ) : (
                <p className="text-muted-foreground">Загружаю каталог агентов…</p>
              )
            ) : providers.length === 0 ? (
              <p role="alert" className={`text-destructive ${ANYWHERE_CLASS}`}>
                Каталог агентов BB пуст — проверьте плагины провайдеров.
              </p>
            ) : (
              <RoleSelectRow
                roleLabel={pendingAction !== "CHANGE_REVIEWER" ? "Исполнитель" : "Ревьюер"}
                pick={pendingAction !== "CHANGE_REVIEWER" ? writerPick : reviewPick}
                catalog={providers}
                onChange={(pick) => {
                  if (pendingAction !== "CHANGE_REVIEWER") setWriterPick(pick);
                  else setReviewPick(pick);
                }}
              />
            )}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
                disabled={
                  pending ||
                  providers === null ||
                  providers.length === 0 ||
                  (pendingAction !== "CHANGE_REVIEWER"
                    ? writerPick.provider
                    : reviewPick.provider) === ""
                }
                onClick={() => {
                  const role = pendingAction !== "CHANGE_REVIEWER" ? "writer" : "review";
                  const pick = role === "writer" ? writerPick : reviewPick;
                  void resolve(pendingAction, assignmentOverride(role, pick));
                }}
              >
                {pendingAction !== "CHANGE_REVIEWER"
                  ? (payload.limitChip ? "Передать и продолжить" : "Подтвердить смену исполнителя")
                  : "Подтвердить смену ревьюера"}
              </Button>

              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => setPendingAction(null)}
              >
                Отмена
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

const ROLES = [
  { key: "conductor", label: "Экономичный дирижёр" },
  { key: "architect", label: "Архитектор" },
  { key: "co-pilot", label: "Второй пилот" },
  { key: "writer", label: "Исполнитель" },
  { key: "review", label: "Ревьюер" },
  { key: "senior", label: "Стратегический" },
] as const;
type RoleKey = (typeof ROLES)[number]["key"];
type RolePick = { provider: string; model: string; reasoningLevel: string };
type RolePicks = Record<RoleKey, RolePick>;

const EFFORT_FALLBACK = ["none", "low", "medium", "high", "xhigh", "max"];

const SELECT_CLASS =
  "w-full min-w-0 max-w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:pointer-coarse:min-h-10 max-md:pointer-coarse:text-base";

function initialPicks(defaults: ShipStateOutput["defaults"]): RolePicks {
  const picks = {} as RolePicks;
  for (const role of ROLES) {
    const assignment = (defaults.roles as Record<string, RolePick | undefined>)[
      role.key
    ];
    picks[role.key] = {
      provider: assignment?.provider ?? "",
      model: assignment?.model ?? "",
      reasoningLevel: assignment?.reasoningLevel ?? "",
    };
  }
  return picks;
}

function normalizeRolePick(
  pick: RolePick,
  providers: ProviderCatalogEntry[] | null,
): RolePick {
  if (!providers || providers.length === 0) return pick;
  const entry =
    providers.find((candidate) => candidate.providerId === pick.provider) ??
    providers[0];
  if (!entry) return pick;
  const model =
    entry.models.find((candidate) => candidate.id === pick.model) ??
    entry.models.find((candidate) => candidate.isDefault) ??
    entry.models[0];
  if (!model) return { ...pick, provider: entry.providerId };
  const levels = model.reasoningLevels ?? [];
  const level =
    pick.reasoningLevel && levels.includes(pick.reasoningLevel)
      ? pick.reasoningLevel
      : model.defaultReasoning && levels.includes(model.defaultReasoning)
        ? model.defaultReasoning
        : levels.includes("medium")
          ? "medium"
          : levels[0] ?? "";
  return {
    provider: entry.providerId,
    model: model.id,
    reasoningLevel: level,
  };
}

function normalizePicks(
  picks: RolePicks,
  providers: ProviderCatalogEntry[],
): RolePicks {
  const next = {} as RolePicks;
  for (const role of ROLES) {
    next[role.key] = normalizeRolePick(picks[role.key], providers);
  }
  return next;
}

function rolePickFromAssignment(
  assignment?: {
    provider?: string;
    model?: string;
    reasoningLevel?: string;
  } | null,
): RolePick {
  return {
    provider: assignment?.provider ?? "",
    model: assignment?.model ?? "",
    reasoningLevel: assignment?.reasoningLevel ?? "",
  };
}

function assignmentOverride(
  role: "writer" | "review" | "architect",
  pick: RolePick,
): Assignments {
  return {
    [role]: {
      provider: pick.provider,
      ...(pick.model !== "" ? { model: pick.model } : {}),
      ...(pick.reasoningLevel !== ""
        ? { reasoningLevel: pick.reasoningLevel }
        : {}),
    },
  };
}

function ReplanPanel({catalog,catalogError,retryCatalog,initialPlanner,initialBoth,writer,setWriter,busy,error,reason,comment,back,submit}:{
 catalog:ProviderCatalogEntry[]|null;catalogError?:string|null;retryCatalog?:()=>void;initialPlanner:RolePick;initialBoth?:RolePick;writer:RolePick;setWriter:(v:RolePick)=>void;
 busy:boolean;error:string|null;reason:unknown;comment:string;back:()=>void;submit:(a:Assignments)=>void
}){
 const [planner,setPlanner]=useState<RolePick|null>(null);
 const [edit,setEdit]=useState<"architect"|"writer"|null>(null);
 const [keep,setKeep]=useState(false);
 const failed=String(reason).startsWith("Техплан не принят") || String(reason).includes("пустой ответ");
 const empty=String(reason).includes("пустой ответ");
 const [linked,setLinked]=useState(empty);
 const [both,setBoth]=useState<RolePick>(() => initialBoth ?? {provider:"",model:"",reasoningLevel:""});
 const current=planner??initialPlanner;
 const flash=catalog?.find(p=>p.providerId==="pi")?.models.find(m=>m.id==="deepseek/deepseek-flash"&&m.reasoningLevels?.includes("high"));
 const ready=linked ? !!(both.provider&&both.model) : ((!empty||!!planner?.provider)&&(keep||!!writer.provider));
 const summary=(pick:RolePick)=>{
   const entry=catalog?.find(x=>x.providerId===pick.provider);
   return [entry?.displayName??pick.provider,entry?.models.find(m=>m.id===pick.model)?.displayName??pick.model,pick.reasoningLevel].filter(Boolean).join(" · ")||"По настройкам запуска";
 };
 return <section className="min-w-0 space-y-2 rounded-lg bg-background p-2 text-sm" aria-label="Пересмотр техплана">
   <div className="flex items-center justify-between gap-2">
    <strong className="text-base">Пересмотр техплана</strong>
    <button type="button" disabled={busy} onClick={back} className="min-h-11 px-2 text-muted-foreground underline">Назад</button>
   </div>
   {empty && <p role="status" className="rounded-md border-l-2 border-amber-500 bg-amber-500/10 px-3 py-2 text-sm">Планировщик не ответил. Выберите модель для плана и исполнения.</p>}
   {empty && flash && <button type="button" disabled={busy} translate="no" className="min-h-12 w-full rounded-lg border border-blue-500/50 bg-blue-500/10 p-2 text-sm font-semibold text-blue-700 dark:text-blue-300"
      onClick={()=>{setLinked(true);setBoth({provider:"pi",model:flash.id,reasoningLevel:"high"})}}>Pi · DeepSeek Flash · High</button>}
   {empty && <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={linked} disabled={busy} onChange={e=>setLinked(e.target.checked)}/>Одна модель для обеих ролей</label>}
   {linked && <fieldset disabled={busy} className="min-w-0">
    {catalog ? <RoleSelectRow compact roleLabel="Планировщик и исполнитель" pick={both} catalog={catalog} onChange={setBoth}/> : catalogError ? <div className="space-y-1">
      <p role="alert" className="text-sm text-red-500 [overflow-wrap:anywhere]">Не удалось загрузить каталог: {catalogError}</p>
      {retryCatalog ? <button type="button" disabled={busy} className="min-h-11 rounded-md border border-border px-3 text-sm" onClick={retryCatalog}>Повторить загрузку моделей</button> : null}
    </div> : <p>Загрузка моделей…</p>}
   </fieldset>}
   {!linked && failed && <p className="rounded-md border-l-2 border-amber-500 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed">Прошлый план не принят. Исполнитель ещё не запускался. Проверьте планировщика.</p>}
   {!linked && (["architect","writer"] as const).map((role,i)=>{
    const first=role==="architect", pick=first?current:writer;
    const title=first?"Планировщик":"Исполнитель";
    return <div key={role} className="min-w-0 rounded-lg border border-border">
     <button type="button" aria-expanded={edit===role} disabled={busy} onClick={()=>setEdit(edit===role?null:role)}
       className="flex min-h-14 w-full items-center gap-2 px-2 py-2 text-left">
       <span className="rounded bg-blue-500/10 px-1.5 py-1 font-mono text-xs text-blue-600 dark:text-blue-300">0{i+1}</span>
       <span className="min-w-0 flex-1"><strong className="block">{title}</strong>
       <span translate="no" className="block text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{!first&&keep?"Прежний исполнитель":summary(pick)}</span></span>
       <span className="text-xl" aria-hidden>{edit===role?"−":"+"}</span>
     </button>
     {edit===role && <fieldset disabled={busy} className="min-w-0 px-2 pb-2">
       {!first&&<label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={keep} onChange={e=>setKeep(e.target.checked)}/>Оставить прежнего</label>}
       {(first||!keep)&&(catalog?<RoleSelectRow compact roleLabel={title} pick={pick} catalog={catalog} onChange={first?setPlanner:setWriter}/>:catalogError?<div className="space-y-1">
         <p role="alert" className="text-sm text-red-500 [overflow-wrap:anywhere]">Не удалось загрузить каталог: {catalogError}</p>
         {retryCatalog ? <button type="button" disabled={busy} className="min-h-11 rounded-md border border-border px-3 text-sm" onClick={retryCatalog}>Повторить загрузку моделей</button> : null}
       </div>:<p>Загрузка моделей…</p>)}
       <button type="button" className="mt-1 min-h-11 w-full rounded-md bg-muted font-medium" onClick={()=>setEdit(null)}>Готово</button>
     </fieldset>}
    </div>
   })}
   {comment.trim()&&<details className="text-xs text-muted-foreground"><summary className="cursor-pointer py-2">Комментарий приложен</summary><p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{comment}</p></details>}
   {error&&<p role="alert" className="text-sm text-red-500 [overflow-wrap:anywhere]">{error}</p>}
   {empty && !linked && !planner && <p role="status">Укажите планировщика в строке 01.</p>}
   {linked && ready && <p translate="no" className="text-sm [overflow-wrap:anywhere]">План и исполнение · {summary(both)}</p>}
   <p className="text-xs text-muted-foreground">Сначала план, затем работа и ревью. Платный запуск.</p>
   <Button className="min-h-12 w-full text-base" disabled={busy||!ready}
     onClick={()=>submit(linked ? {...assignmentOverride("architect",both),...assignmentOverride("writer",both)} : {...(!keep?assignmentOverride("writer",writer):{}),...(planner?assignmentOverride("architect",planner):{})})}>
     {busy?"Отправляем…":"Запустить пересмотр"}
   </Button>
 </section>
}

function RoleSelectRow({
  compact=false,
  roleLabel,
  pick,
  onChange,
  catalog,
}: {
  compact?:boolean;
  roleLabel: string;
  pick: RolePick;
  onChange: (pick: RolePick) => void;
  catalog: ProviderCatalogEntry[];
}) {
  const entry = catalog.find(
    (candidate) => candidate.providerId === pick.provider,
  );
  const models = entry?.models ?? [];
  const model = models.find((candidate) => candidate.id === pick.model);
  const levels = model?.reasoningLevels ?? [];
  return (
    <div className={compact?"grid min-w-0 gap-1":"grid grid-cols-1 gap-2 rounded-lg border border-border/60 bg-background/40 p-2.5 sm:grid-cols-[120px_minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,95px)] sm:items-center sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0"}>
      {!compact&&<span className="text-sm font-medium">{roleLabel}</span>}
      {compact&&<span className="text-xs text-muted-foreground">Провайдер</span>}
      <select translate="no"
        aria-label={`Агент для роли ${roleLabel}`}
        className={compact?"min-h-11 w-full min-w-0 max-w-full rounded-md border border-border bg-background px-2 text-base":SELECT_CLASS}
        value={pick.provider}
        onChange={(event) => {
          const providerId = event.target.value;
          const nextEntry = catalog.find(
            (candidate) => candidate.providerId === providerId,
          );
          const nextModel =
            nextEntry?.models.find((candidate) => candidate.isDefault) ??
            nextEntry?.models[0];
          const nextLevels = nextModel?.reasoningLevels ?? [];
          const nextLevel =
            nextLevels.length === 0
              ? ""
              : nextModel?.defaultReasoning &&
                  nextLevels.includes(nextModel.defaultReasoning)
                ? nextModel.defaultReasoning
                : nextLevels.includes("medium")
                  ? "medium"
                  : nextLevels[0];
          onChange({
            provider: providerId,
            model: nextModel?.id ?? "",
            reasoningLevel: nextLevel ?? "",
          });
        }}
      >
        {entry === undefined ? (
          <option value={pick.provider}>{pick.provider || "—"}</option>
        ) : null}
        {catalog.map((candidate) => (
          <option key={candidate.providerId} value={candidate.providerId}>
            {candidate.displayName}
          </option>
        ))}
      </select>
      {compact&&<span className="text-xs text-muted-foreground">Модель</span>}
      <select translate="no"
        aria-label={`Модель для роли ${roleLabel}`}
        className={compact?"min-h-11 w-full min-w-0 max-w-full rounded-md border border-border bg-background px-2 text-base":SELECT_CLASS}
        value={pick.model}
        onChange={(event) => {
          const modelId = event.target.value;
          const nextModel = models.find(
            (candidate) => candidate.id === modelId,
          );
          const nextLevels = nextModel?.reasoningLevels ?? [];
          const prevLevel = pick.reasoningLevel;
          const level =
            nextLevels.length === 0
              ? ""
              : nextLevels.includes(prevLevel)
                ? prevLevel
                : nextModel?.defaultReasoning &&
                    nextLevels.includes(nextModel.defaultReasoning)
                  ? nextModel.defaultReasoning
                  : nextLevels.includes("medium")
                    ? "medium"
                    : nextLevels[0];
          onChange({
            provider: pick.provider,
            model: modelId,
            reasoningLevel: level ?? "",
          });
        }}
      >
        {model === undefined ? (
          <option value={pick.model}>{pick.model || "—"}</option>
        ) : null}
        {models.map((candidate) => (
          <option key={candidate.id} value={candidate.id}>
            {candidate.displayName}
          </option>
        ))}
      </select>
      {compact&&<span className="text-xs text-muted-foreground">Усилие</span>}
      <select translate="no"
        aria-label={`Усилие для роли ${roleLabel}`}
        className={compact?"min-h-11 w-full min-w-0 max-w-full rounded-md border border-border bg-background px-2 text-base":SELECT_CLASS}
        value={pick.reasoningLevel}
        disabled={levels.length === 0}
        onChange={(event) => {
          onChange({ ...pick, reasoningLevel: event.target.value });
        }}
      >
        {!!pick.reasoningLevel && !levels.includes(pick.reasoningLevel) &&
          <option value={pick.reasoningLevel}>{pick.reasoningLevel} · недоступно</option>}
        {levels.length === 0 ? (
          <option value="">по умолчанию</option>
        ) : (
          levels.map((level) => (
            <option key={level} value={level}>
              {level}
            </option>
          ))
        )}
      </select>
    </div>
  );
}

function RoleSelects({
  picks,
  setPicks,
  providers,
  hideConductor = false,
}: {
  picks: RolePicks;
  hideConductor?: boolean;
  setPicks: (updater: (prev: RolePicks) => RolePicks) => void;
  providers: ProviderCatalogEntry[] | null;
}) {
  const catalog = providers ?? [];
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-1 sm:grid-cols-[120px_minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,95px)]">
        <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Роль
        </span>
        <span className="hidden text-xs text-muted-foreground sm:block">Агент</span>
        <span className="hidden text-xs text-muted-foreground sm:block">Модель</span>
        <span className="hidden text-xs text-muted-foreground sm:block">Усилие</span>
      </div>
      {ROLES.filter((role) => !hideConductor || role.key !== "conductor").map(
        (role) => (
          <RoleSelectRow
            key={role.key}
            roleLabel={role.label}
            pick={picks[role.key]}
            catalog={catalog}
            onChange={(pick) =>
              setPicks((prev) => ({ ...prev, [role.key]: pick }))
            }
          />
        ),
      )}
    </div>
  );
}

type UploadedAttachment = {
  path: string;
  name: string;
  sizeBytes?: number;
  mimeType?: string;
  type?: "localFile" | "localImage";
  sourceProjectId?: string;
  relativePath: string;
  previewUrl?: string;
};

const MAX_ATTACHMENT_BYTES = 35 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_TASK_CHARS = 100_000;
const START_DRAFT_KEY = "ship.startDraft.v1";

type SavedAttachment = Omit<UploadedAttachment, "previewUrl">;
type StartDraft = {
  task: string;
  projectId: string;
  slug: string;
  baseBranch: string;
  verify: string;
  picks: Partial<Record<string, { provider?: string; model?: string; reasoningLevel?: string }>>;
  attachments: SavedAttachment[];
  savedAt: number;
};

function loadStartDraft(): StartDraft | null {
  try {
    const raw = window.localStorage.getItem(START_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const attachments = Array.isArray(record.attachments)
      ? record.attachments
          .filter(
            (item): item is Record<string, unknown> =>
              typeof item === "object" && item !== null,
          )
          .filter(
            (item) =>
              typeof item.path === "string" &&
              item.path !== "" &&
              typeof item.name === "string" &&
              typeof item.relativePath === "string" &&
              item.relativePath !== "",
          )
          .map((item): SavedAttachment => {
            const kind =
              item.type === "localFile" || item.type === "localImage"
                ? item.type
                : undefined;
            return {
              path: item.path as string,
              name: item.name as string,
              relativePath: item.relativePath as string,
              ...(typeof item.mimeType === "string"
                ? { mimeType: item.mimeType }
                : {}),
              ...(typeof item.sizeBytes === "number"
                ? { sizeBytes: item.sizeBytes }
                : {}),
              ...(kind ? { type: kind } : {}),
              ...(typeof item.sourceProjectId === "string"
                ? { sourceProjectId: item.sourceProjectId }
                : {}),
            };
          })
      : [];
    const picks =
      typeof record.picks === "object" &&
      record.picks !== null &&
      !Array.isArray(record.picks)
        ? (record.picks as StartDraft["picks"])
        : {};
    return {
      task: typeof record.task === "string" ? record.task : "",
      projectId:
        typeof record.projectId === "string" ? record.projectId : "",
      slug: typeof record.slug === "string" ? record.slug : "",
      baseBranch:
        typeof record.baseBranch === "string" ? record.baseBranch : "",
      verify: typeof record.verify === "string" ? record.verify : "",
      picks,
      attachments,
      savedAt: typeof record.savedAt === "number" ? record.savedAt : 0,
    };
  } catch {
    return null;
  }
}

function saveStartDraft(draft: StartDraft): void {
  try {
    window.localStorage.setItem(START_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // черновик не критичен: форма продолжит работать без localStorage
  }
}

function clearStartDraft(): void {
  try {
    window.localStorage.removeItem(START_DRAFT_KEY);
  } catch {
    // ignore
  }
}

function fmtBytes(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  if (value < 1024) return `${value} Б`;
  if (value < 1024 * 1024) return `${Math.round(value / 102.4) / 10} КБ`;
  return `${Math.round(value / 1024 / 102.4) / 10} МБ`;
}

function RoutePicker({
  mode,
  setMode,
  message,
}: {
  mode: Mode | "";
  setMode: (m: Mode | "") => void;
  message: string;
}) {
  return (
    <div className="min-w-0 space-y-1 text-sm">
      <label className="block space-y-1">
        <span>Режим исполнения</span>
        <select
          aria-label="Режим исполнения"
          className={SELECT_CLASS}
          value={mode}
          onChange={(e) => setMode(e.target.value as Mode)}
        >
          <option value="">По умолчанию · штатный Ship при выключенном Auto</option>
          {modes.map((m) => (
            <option key={m} value={m}>
              {labels[m]}
            </option>
          ))}
        </select>
      </label>
      <p className={`text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>{message}</p>
    </div>
  );
}
function StartForm({
  rpc,
  defaults,
  providers,
  projects,
  report,
  onStarted,
}: {
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>;
  defaults: ShipStateOutput["defaults"];
  providers: ProviderCatalogEntry[] | null;
  projects: ProjectOption[];
  report: (cause: unknown) => void;
  onStarted: () => void;
}) {
  const sdk = useSdk();
  const [initialDraft] = useState<StartDraft | null>(() => loadStartDraft());
  const [task, setTask] = useState(initialDraft?.task ?? "");
  const [executionMode, setMode] = useState<Mode | "">("");
  const [interactiveSolo, setInteractiveSolo] = useState(false);
  const [soloPaths, setSoloPaths] = useState("");
  const [confirmAuto, setConfirmAuto] = useState(false);
  const [useSavedFullRoles, setUseSavedFullRoles] = useState(true);
  const [fullShipSinglePass, setFullShipSinglePass] = useState(false);
  const [soloPick, setSoloPick] = useState<RolePick>({provider:"",model:"",reasoningLevel:""});

  const soloAvailable = executionMode === "solo" || executionMode === "auto";
  const [approved, setApproved] = useState("");
  const [controls, setControls] = useState("");
  const [projectId, setProjectId] = useState(() => {
    if (initialDraft?.projectId) return initialDraft.projectId;
    if (defaults.projectId) return defaults.projectId;
    try {
      return window.localStorage.getItem("ship.projectId") ?? "";
    } catch {
      return "";
    }
  });
  const scopedSolo = soloAvailable && defaults.routeProjects?.[projectId]?.interactiveSoloProfile;
  const projectAuto = defaults.routeProjects?.[projectId]?.interactiveAuto === true;
  const autoAvailable = projectAuto || (defaults.autoEnabled && defaults.adaptiveRoutesEnabled);
  const conductor = scopedSolo || defaults.roles.conductor;
  const needsSoloProfile = interactiveSolo && soloAvailable && !scopedSolo;
  const proposedProfile = {...soloPick, permissionMode:"accept-edits" as const};
  const soloPermission = conductor?.permissionMode;
  const modeMessage = !executionMode
    ? "Штатный Ship при выключенном Auto и отсутствии обязательной политики."
    : executionMode === "solo"
      ? (scopedSolo ? "Для исполнения в одном чате включите интерактивный Solo."
        : "Включите интерактивный Solo и подтвердите профиль выбранного проекта.")
      : executionMode === "auto"
        ? (autoAvailable
          ? "Режим ещё не выбран. Интерактивный Auto может выдать Solo после проверки профиля."
          : "Для интерактивного Auto включите профиль Solo и Auto в этом проекте.")
        : executionMode === "full_ship"
          ? "Штатный цикл дизайна, плана и ревью. При обязательной политике проекта нужен защищённый профиль."
          : !defaults.adaptiveRoutesEnabled
            ? "Защищённые маршруты выключены в настройках Ship."
            : executionMode === "solo_review"
              ? "Для независимого ревью требуется ограниченный профиль ревьюера с подтверждённой изоляцией."
              : executionMode === "team"
                ? "Для команды требуются подтверждённые ограниченные профили исполнителя и ревьюера."
                : "Для Research требуется подтверждённый профиль корня только для чтения.";
  const [slug, setSlug] = useState(initialDraft?.slug ?? "");
  const [picks, setPicks] = useState<RolePicks>(() => {
    const base = initialPicks(defaults);
    const saved = initialDraft?.picks;
    if (!saved) return base;
    const merged = {} as RolePicks;
    for (const role of ROLES) {
      const pick = saved[role.key];
      merged[role.key] =
        pick && typeof pick.provider === "string" && pick.provider !== ""
          ? {
              provider: pick.provider,
              model: typeof pick.model === "string" ? pick.model : "",
              reasoningLevel:
                typeof pick.reasoningLevel === "string"
                  ? pick.reasoningLevel
                  : "",
            }
          : base[role.key];
    }
    return merged;
  });
  const [verify, setVerify] = useState(
    initialDraft?.verify !== undefined
      ? initialDraft.verify
      : defaults.verifyCommands.join("\n"),
  );
  const [baseBranch, setBaseBranch] = useState(
    initialDraft?.baseBranch ?? "",
  );
  const [uploaded, setUploaded] = useState<UploadedAttachment[]>(() =>
    (initialDraft?.attachments ?? []).map((item) => ({ ...item })),
  );
  const [uploading, setUploading] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const draft: StartDraft = {
      task,
      projectId,
      slug,
      baseBranch,
      verify,
      picks,
      attachments: uploaded.map(({ previewUrl: _previewUrl, ...rest }) => rest),
      savedAt: Date.now(),
    };
    saveStartDraft(draft);
    return () => saveStartDraft(draft);
  }, [task, projectId, slug, baseBranch, verify, picks, uploaded]);
  useEffect(() => {
    if (projectId === "" && defaults.projectId) setProjectId(defaults.projectId);
  }, [defaults.projectId, projectId]);
  useEffect(() => {
    if (
      projects.length > 0 &&
      projectId !== "" &&
      !projects.some((project) => project.id === projectId)
    ) {
      setProjectId("");
    }
  }, [projects, projectId]);
  useEffect(() => {
    const input = folderInputRef.current;
    if (input) {
      input.setAttribute("webkitdirectory", "");
      input.setAttribute("directory", "");
    }
  }, []);
  useEffect(() => {
    if (providers !== null && providers.length > 0) {
      setPicks((prev) => normalizePicks(prev, providers));
    }
  }, [providers]);
  const clearUploaded = () => {
    setUploaded((prev) => {
      for (const item of prev) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      return [];
    });
  };
  const pickProject = (nextId: string) => {
    setProjectId(nextId);
    try {
      if (nextId !== "") window.localStorage.setItem("ship.projectId", nextId);
    } catch {
      // localStorage может быть недоступен — проект запомнится в форме
    }
    if (nextId !== projectId) {
      setConfirmAuto(false);
      clearUploaded();
      setAttachmentError(null);
    }
  };
  const handlePicked = async (
    files: FileList | null,
    preserveFolders: boolean,
  ) => {
    const list = Array.from(files ?? []);
    if (list.length === 0) return;
    if (projectId === "") {
      setAttachmentError(
        "Сначала выберите проект: вложения загружаются в выбранный проект BB.",
      );
      return;
    }
    if (uploaded.length + list.length > 100) {
      setAttachmentError("Не больше 100 файлов-вложений на одну задачу.");
      return;
    }
    const currentTotal = uploaded.reduce(
      (sum, item) => sum + (item.sizeBytes ?? 0),
      0,
    );
    const incomingTotal = list.reduce((sum, file) => sum + file.size, 0);
    if (currentTotal + incomingTotal > MAX_ATTACHMENT_TOTAL_BYTES) {
      setAttachmentError(
        `Вложения больше ${fmtBytes(MAX_ATTACHMENT_TOTAL_BYTES)} на задачу не принимаются.`,
      );
      return;
    }
    setUploading(true);
    setAttachmentError(null);
    const added: UploadedAttachment[] = [];
    try {
      for (const file of list) {
        if (file.size > MAX_ATTACHMENT_BYTES) {
          setAttachmentError(
            `Файл «${file.name}» больше 35 МБ и не был добавлен.`,
          );
          continue;
        }
        try {
          const result = await sdk.projects.attachments.upload({
            projectId,
            clientFile: file,
            filename: file.name,
          });
          const relativePath = preserveFolders
            ? (file as File & { webkitRelativePath?: string })
                .webkitRelativePath || file.name
            : file.name;
          added.push({
            ...result,
            relativePath,
            sourceProjectId: result.sourceProjectId ?? projectId,
            ...(file.type.startsWith("image/")
              ? { previewUrl: URL.createObjectURL(file) }
              : {}),
          });
        } catch (cause) {
          setAttachmentError(
            `Не удалось загрузить «${file.name}»: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
      }
    } finally {
      setUploading(false);
    }
    if (added.length > 0) setUploaded((prev) => [...prev, ...added]);
  };
  const removeUploaded = (path: string, relativePath: string) => {
    setUploaded((prev) => {
      const removed = prev.find(
        (item) => item.path === path && item.relativePath === relativePath,
      );
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return prev.filter(
        (item) => !(item.path === path && item.relativePath === relativePath),
      );
    });
  };
  async function enableSoloProfile() {
    if (!projectId || !needsSoloProfile || pending) return;
    setPending(true);
    setLocalError(null);
    try {
      await rpc.call("ship_enable_solo_profile", {projectId, profile:proposedProfile, confirm:true});
      await onStarted();
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  const setProjectAuto = async (enabled: boolean) => {
    setPending(true);
    setLocalError(null);
    setConfirmAuto(false);
    try {
      await rpc.call("ship_set_project_auto",{projectId,enabled,confirm:true});
      await onStarted();
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (task.trim() === "" || pending || uploading || needsSoloProfile) return;
    if (task.trim().length > MAX_TASK_CHARS) {
      setLocalError(
        `Текст задачи слишком длинный: ${task.trim().length} символов. Максимум — ${MAX_TASK_CHARS.toLocaleString("ru-RU")}.`,
      );
      return;
    }
    if (projectId === "") {
      setLocalError("Выберите проект — без него Ship не знает, в каком репозитории работать.");
      return;
    }
    setPending(true);
    setLocalError(null);
    try {
      const assignments: Record<
        string,
        { provider: string; model?: string; reasoningLevel?: string }
      > = {};
      for (const role of executionMode === "full_ship" && useSavedFullRoles ? [] : ROLES) {
        const pick = picks[role.key];
        if ((soloAvailable && interactiveSolo && role.key === "conductor") || pick.provider === "") continue;
        assignments[role.key] = {
          provider: pick.provider,
          ...(pick.model !== "" ? { model: pick.model } : {}),
          ...(pick.reasoningLevel !== ""
            ? { reasoningLevel: pick.reasoningLevel }
            : {}),
        };
      }
      const verifyCommands = verify
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
      const input = {
        ...(!executionMode?{}:{executionMode}),...(approved.trim()?{approvedPlan:JSON.parse(approved)}:{}),...(controls.trim()?{controls:JSON.parse(controls)}:{}),
        task: task.trim(),
        projectId,
        ...(executionMode === "full_ship" && fullShipSinglePass ? {fullShipSinglePass:true as const} : {}),
        ...(slug.trim() !== "" ? { slug: slug.trim() } : {}),
        ...(Object.keys(assignments).length > 0
          ? {
              assignments:
                assignments as ShipStateOutput["defaults"]["roles"],
            }
          : {}),
        ...(verifyCommands.length > 0 ? { verifyCommands } : {}),
        ...(baseBranch.trim() !== "" ? { baseBranch: baseBranch.trim() } : {}),
        ...(uploaded.length > 0
          ? {
              attachments: uploaded.map((item) => ({
                path: item.path,
                name: item.name,
                relativePath: item.relativePath,
                ...(item.type ? { type: item.type } : {}),
                ...(item.mimeType ? { mimeType: item.mimeType } : {}),
                ...(item.sizeBytes !== undefined
                  ? { sizeBytes: item.sizeBytes }
                  : {}),
                ...(item.sourceProjectId
                  ? { sourceProjectId: item.sourceProjectId }
                  : {}),
              })),
            }
          : {}),
      };
      if (soloAvailable && interactiveSolo) {
        if (!soloPermission) throw Error("Сохраните разрешения дирижёра в настройках Ship");
        await rpc.call("ship_start_interactive", {input, solo: {
          consent:"ordinary-bb-session", complex:false, permissionMode:soloPermission,
          paths:soloPaths.split("\n").map(path=>path.trim()).filter(Boolean),
        }, ...(executionMode === "auto" && confirmAuto ? {confirmAuto:true as const} : {})});
      } else {
        await rpc.call("ship_start", input);
      }
      setInteractiveSolo(false);
      setConfirmAuto(false);
      setSoloPaths("");
      setConfirmAuto(false);
      clearStartDraft();
      setApproved("");setControls("");setMode("");
      setTask("");
      setSlug("");
      clearUploaded();
      onStarted();
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };
  const selectedProject =
    projects.find((project) => project.id === projectId) ?? null;
  return (
    <form onSubmit={submit} className="min-w-0 space-y-3">
      <RoutePicker mode={executionMode} setMode={mode => {setMode(mode); setConfirmAuto(false);}} message={modeMessage} />
      {soloAvailable && (
        <div className={`space-y-2 rounded-lg border border-border p-3 text-sm ${ANYWHERE_CLASS}`}>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1 shrink-0" checked={interactiveSolo}
              onChange={event=>{setInteractiveSolo(event.target.checked); setConfirmAuto(false);}} />
            <span>Интерактивный Solo в корневом чате</span>
          </label>
          {interactiveSolo && <>
            <p>Ship использует обычную сессию bb с выбранными разрешениями и подтверждениями провайдера.
              Права сохраняются при выборе режима, паузе и после приёмки. Роль Ship сама их не отзывает.
              Для Auto выдача исполнителей по другим маршрутам через это разрешение закрыта.</p>
            {executionMode === "auto" && <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-1 shrink-0" checked={confirmAuto} onChange={event=>setConfirmAuto(event.target.checked)} />
              <span>Разрешить дирижёру выбрать режим для этого запуска Auto</span>
            </label>}
            {needsSoloProfile ? (
              <div className="space-y-1">
                <p>Профиль для проекта {selectedProject?.name ?? (projectId || "—")}</p>
                <RoleSelectRow roleLabel="Корень Solo" pick={soloPick} onChange={setSoloPick} catalog={providers ?? []}/>
                <p>Права профиля · accept-edits</p>
                <Button type="button" variant="outline" size="sm"
                  className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
                  disabled={!projectId || pending || !soloPick.provider || !soloPick.model || !soloPick.reasoningLevel}
                  onClick={()=>void enableSoloProfile()}>
                  Включить Solo для этого проекта
                </Button>
              </div>
            ) : (
              <p className={ANYWHERE_CLASS}>Сохранённый профиль дирижёра · {
                [conductor?.provider, conductor?.model, conductor?.reasoningLevel, soloPermission].filter(Boolean).join(" · ")
              }</p>
            )}
            {executionMode === "auto" && scopedSolo &&
              <Button type="button" variant="outline" size="sm"
                className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
                disabled={pending}
                onClick={()=>void setProjectAuto(!projectAuto)}>
                {projectAuto ? "Выключить Auto в этом проекте" : "Включить Auto в этом проекте"}
              </Button>}
            <label className="block space-y-1">
              <span>Допустимые пути для проверки результата, по одному на строку</span>
              <textarea className={TEXTAREA_CLASS} value={soloPaths}
                onChange={event=>setSoloPaths(event.target.value)} />
            </label>
          </>}
        </div>
      )}
      {!executionMode && <p className={`text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>Auto {defaults.autoEnabled?"включён":"выключен"}. Политика проекта обязательна.</p>}
      {defaults.routeProjects?.[projectId] && (
        <p className="break-all text-xs text-muted-foreground">
          Политика проекта · {JSON.stringify(defaults.routeProjects[projectId])}
        </p>
      )}
      <details className="min-w-0 rounded-md border border-border px-3 py-2">
        <summary className="cursor-pointer text-sm text-muted-foreground">Готовый план и критерии</summary>
        <div className="mt-2 space-y-2">
          <textarea
            aria-label="Готовый план JSON"
            className={`${TEXTAREA_CLASS} font-mono text-xs`}
            rows={3}
            value={approved}
            onChange={(e) => setApproved(e.target.value)}
            placeholder="Утверждённый план JSON с parts и ownedPaths"
          />
          <textarea
            aria-label="Контроли JSON"
            className={`${TEXTAREA_CLASS} font-mono text-xs`}
            rows={3}
            value={controls}
            onChange={(e) => setControls(e.target.value)}
            placeholder="Массив проверок CSS, текста или логики"
          />
        </div>
      </details>
      <textarea
        value={task}
        onChange={(event) => setTask(event.target.value)}
        placeholder="Задача владельца: что нужно сделать, критерии приёмки…"
        aria-label="Задача Ship"
        rows={3}
        className={TEXTAREA_CLASS}
      />
      <p className="text-xs text-muted-foreground">
        Черновик сохраняется автоматически в этом браузере (текст, проект,
        роли, Verify и список вложений) и очищается после запуска Ship.{" "}
        {task.length > 0 ? (
          <span
            className={
              task.trim().length > MAX_TASK_CHARS
                ? "font-medium text-destructive"
                : ""
            }
          >
            Символов: {task.length.toLocaleString("ru-RU")} /{" "}
            {MAX_TASK_CHARS.toLocaleString("ru-RU")}.
          </span>
        ) : null}
      </p>
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <label className="block text-xs text-muted-foreground">
          Проект (репозиторий и рабочая копия)
          <select
            aria-label="Проект Ship"
            className={`${SELECT_CLASS} mt-1`}
            value={projectId}
            onChange={(event) => pickProject(event.target.value)}
          >
            <option value="">Выберите проект…</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
        <span className={`pb-1 text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
          {projects.length === 0
            ? "Загружаю проекты BB…"
            : selectedProject
              ? `Куда пойдёт ветка: ship/<slug> в ${selectedProject.name}`
              : "Без проекта запуск недоступен"}
        </span>
      </div>
      {projectId === "" ? (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          Выберите проект — прошлый выбор запоминается, а проект по умолчанию
          можно задать в настройках плагина Ship.
        </p>
      ) : null}
      <div
        className="min-w-0 rounded-md border border-dashed border-border px-3 py-3"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          void handlePicked(event.dataTransfer.files, false);
        }}
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-sm font-medium">Вложения задачи</span>
            <span className="text-xs text-muted-foreground">
              файлы, изображения и папки — до 35 МБ каждый
            </span>
          </div>
          <span className="flex flex-wrap gap-1.5 sm:ml-auto">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={uploading || pending || projectId === ""}
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="Plus" className="size-4" />
              Файлы
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={uploading || pending || projectId === ""}
              onClick={() => folderInputRef.current?.click()}
            >
              <Icon name="Plus" className="size-4" />
              Папка
            </Button>
          </span>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            void handlePicked(event.target.files, false);
            event.target.value = "";
          }}
        />
        <input
          ref={folderInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            void handlePicked(event.target.files, true);
            event.target.value = "";
          }}
        />
        {uploading ? (
          <p className="mt-2 text-xs text-muted-foreground">Загружаю вложения…</p>
        ) : null}
        {attachmentError !== null ? (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {attachmentError}
          </p>
        ) : null}
        {uploaded.length > 0 ? (
          <ul className="mt-2 space-y-1.5">
            {uploaded.map((item) => (
              <li
                key={`${item.path}:${item.relativePath}`}
                className="flex min-w-0 items-center gap-2 rounded border border-border bg-background px-2 py-1.5 text-xs"
              >
                {item.previewUrl ? (
                  <img
                    src={item.previewUrl}
                    alt={item.name}
                    className="size-8 rounded object-cover"
                  />
                ) : (
                  <Icon name="FileText" className="size-4 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block break-words [overflow-wrap:anywhere] font-medium">
                    {item.relativePath}
                  </span>
                  <span className="block break-words [overflow-wrap:anywhere] text-muted-foreground">
                    {item.mimeType ?? "файл"}
                    {item.sizeBytes !== undefined
                      ? ` · ${fmtBytes(item.sizeBytes)}`
                      : ""}
                  </span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  className="shrink-0"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => removeUploaded(item.path, item.relativePath)}
                >
                  Убрать
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">
            Перетащите файлы сюда или выберите «Файлы» / «Папка». Вложения
            попадут в ветку среза и в первое сообщение всем ролям Ship.
          </p>
        )}
      </div>
      {executionMode === "full_ship" && <div className="min-w-0 space-y-2 text-sm">
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1 shrink-0" checked={useSavedFullRoles} onChange={e=>setUseSavedFullRoles(e.target.checked)} />
          <span>Использовать сохранённые назначения Ship</span>
        </label>
        {useSavedFullRoles && <ul className={`space-y-1 text-xs ${ANYWHERE_CLASS}`}>{ROLES.map(role=>{
          const assignment = defaults.roles[role.key];
          return <li key={role.key}>{role.label} · {assignment
            ? [assignment.provider,assignment.model,assignment.reasoningLevel,assignment.permissionMode].filter(Boolean).join(" · ")
            : "нет назначения"}</li>;
        })}</ul>}
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1 shrink-0" checked={fullShipSinglePass} onChange={e=>setFullShipSinglePass(e.target.checked)} />
          <span>Один проход · одна часть и по одному ревью на этап</span>
        </label>
      </div>}
      {executionMode === "full_ship" && useSavedFullRoles ? null : providers === null ? (
        <p className="text-xs text-muted-foreground">Загружаю каталог агентов BB…</p>
      ) : providers.length === 0 ? (
        <p className="text-xs text-destructive">
          Каталог агентов BB пуст — проверьте плагины провайдеров.
        </p>
      ) : (
        <RoleSelects picks={picks} setPicks={setPicks} providers={providers}
          hideConductor={soloAvailable && interactiveSolo} />
      )}
      {defaults.modelRatings && defaults.modelRatings.length > 0 ? (
        <details className="rounded-md border border-border px-3 py-2 text-xs">
          <summary className="cursor-pointer text-muted-foreground">
            Рейтинг выбранных моделей
          </summary>
          <div className="mt-2 space-y-1.5">
            {ROLES.map((role) => {
              const ratings = defaults.modelRatings
                .filter((item) => item.role === role.key)
                .slice(0, 3);
              if (ratings.length === 0) return null;
              return (
                <div key={role.key} className={ANYWHERE_CLASS}>
                  <span className="font-medium">{role.label}:</span>{" "}
                  {ratings
                    .map(
                      (item) =>
                        `${item.provider}${item.model ? " · " + item.model : ""}${item.reasoningLevel ? " · " + item.reasoningLevel : ""} (${item.picks})`,
                    )
                    .join(", ")}
                </div>
              );
            })}
          </div>
        </details>
      ) : null}
      <details className="rounded-md border border-border px-3 py-2">
        <summary className="cursor-pointer text-sm text-muted-foreground">
          Настройки задачи: Verify, ветка, slug
        </summary>
        <div className="mt-3 space-y-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="text-xs text-muted-foreground">
              Slug (пусто — из задачи)
              <Input
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                placeholder="мой-ship"
              />
            </label>
            <label className="text-xs text-muted-foreground">
              Базовая ветка (пусто — текущая)
              <Input
                value={baseBranch}
                onChange={(event) => setBaseBranch(event.target.value)}
                placeholder="main"
              />
            </label>
          </div>
          <label className="block text-xs text-muted-foreground">
            Команды Verify (по одной в строке)
            <textarea
              value={verify}
              onChange={(event) => setVerify(event.target.value)}
              rows={3}
              spellCheck={false}
              className="mt-1 w-full min-w-0 max-w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:pointer-coarse:text-base"
            />
          </label>
        </div>
      </details>
      {localError !== null ? (
        <p role="alert" className={`text-sm text-destructive ${ANYWHERE_CLASS}`}>
          {localError}
        </p>
      ) : null}
      <Button
        type="submit"
        className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto"
        disabled={
          pending || uploading || task.trim() === "" || projectId === "" || needsSoloProfile || (executionMode === "auto" && interactiveSolo && (!autoAvailable || !confirmAuto))
        }
      >
        <Icon name="Play" className="size-4" />
        {uploading ? "Загружаю вложения…" : "Запустить Ship"}
      </Button>
    </form>
  );
}

function ShipSoloTextForm({interaction, submit, cancel}: PluginPendingInteractionProps) {
  const data = interaction.payload as {
    operationId?:string; runId?:string; request?:string; base?:string; model?:string;
    reasoning?:string; canConfirm?:boolean; edit?:{path:string; before:string; after:string};
  } | null;
  if (!data?.edit) return <p>Предложение Solo недоступно.</p>;
  return (
    <div className={`space-y-2 text-sm ${ANYWHERE_CLASS}`}>
      <p>{data.runId} · {data.model} · {data.reasoning}</p>
      <p>Версия предложения <code className="break-all">{data.request}</code></p>
      <p>База <code className="break-all">{data.base}</code></p>
      <p>Файл <code className="break-all">{data.edit.path}</code></p>
      <div><strong>Было</strong><pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded bg-muted/40 p-2 text-xs">{data.edit.before}</pre></div>
      <div><strong>Станет</strong><pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded bg-muted/40 p-2 text-xs">{data.edit.after}</pre></div>
      {!data.canConfirm && <p role="status">SDK не подтверждает происхождение ответа владельца. Публикация закрыта.</p>}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <Button className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`} disabled={!data.canConfirm} onClick={()=>void submit({operationId:data.operationId ?? "",decision:"approve"})}>
          Подтвердить точную замену
        </Button>
        <Button variant="outline" className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto" disabled={!data.canConfirm}
          onClick={()=>void submit({operationId:data.operationId ?? "",decision:"decline"})}>Отклонить замену</Button>
        <Button variant="outline" className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto" onClick={()=>void cancel()}>Закрыть форму</Button>
      </div>
    </div>
  );
}

function GateComment({rpc,gateId,value,change,disabled}:{
  rpc:ReturnType<typeof useRpc<typeof rpcContract>>;
  gateId:string; value:string; change:(v:string)=>void; disabled:boolean;
}) {
  const [loading,setLoading]=useState(false);
  const [hint,setHint]=useState("");
  const [inserted,setInserted]=useState("");
  const active=useRef(true);
  useEffect(()=>{active.current=true;return ()=>{active.current=false}},[]);
  async function insert(){
    if(value || loading || disabled)return;
    setLoading(true);
    setHint("");
    try {
      const {draft}=await rpc.call("ship_gate_comment",{gateId});
      if(!active.current)return;
      if(!draft){setHint("У этого решения пока нет готового текста. Попросите дирижёра предложить комментарий.");return}
      setInserted(draft);
      change(draft);
    }catch{setHint("Не удалось получить текст. Попробуйте ещё раз.")}
    finally{if(active.current)setLoading(false)}
  }
  return <div className="flex min-w-0 flex-col gap-2">
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span>Комментарий</span>
      {value && value===inserted ? <Button type="button" variant="outline" disabled={disabled}
        onClick={()=>{change("");setInserted("")}}>Отменить вставку</Button> : null}
    </div>
    {!value ? <Button type="button" variant="outline" className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
      disabled={loading||disabled} onClick={()=>void insert()}>{loading?"Получаю текст…":"Вставить предложение дирижёра"}</Button> : null}
    <textarea aria-label="Комментарий к решению Ship" rows={value?6:2} maxLength={4000}
      className="w-full min-w-0 max-w-full resize-y rounded-md border border-input bg-transparent p-2 text-base"
      disabled={disabled||loading} value={value}
      onChange={event=>{setHint("");change(event.target.value)}}
      placeholder="Комментарий для выбранного действия"/>
    {hint && !value ? <span role="status" className="text-xs">{hint}</span>:null}
  </div>
}

function ShipGateForm({
  interaction,
  submit,
  cancel,
}: PluginPendingInteractionProps) {
  const payload = (interaction.payload ?? {}) as Record<string, unknown>;
  const questionOptions = payloadQuestionOptions(payload);
  const rpc = useRpc<typeof rpcContract>();
  const payloadRoles = (payload.roles ?? {}) as Record<
    string,
    { provider?: string; model?: string; reasoningLevel?: string } | undefined
  >;
  const payloadProviders = Array.isArray(payload.providers)
    ? (payload.providers as ProviderCatalogEntry[])
    : null;
  const formError =
    typeof payload.formError === "string" && payload.formError !== ""
      ? payload.formError
      : null;
  const draft = (payload.formDraft && typeof payload.formDraft === "object"
    ? payload.formDraft
    : null) as
    | { decision?: GateDecision; comment?: string; assignments?: Assignments }
    | null;
  const [remoteProviders, setRemoteProviders] = useState<ProviderCatalogEntry[] | null>(
    null,
  );
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [providersNonce, setProvidersNonce] = useState(0);
  const providersAttempted = useRef("");
  const rolesAttempted = useRef(false);
  const providers = payloadProviders ?? remoteProviders;
  const [comment, setComment] = useState(draft?.comment ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<
    "CHANGE_WRITER" | "CHANGE_REVIEWER" | "REPLAN" | null
  >(() => {
    if (payload.kind !== "part_impasse") return null;
    return draft?.decision === "CHANGE_WRITER" ||
      draft?.decision === "CHANGE_REVIEWER" ||
      draft?.decision === "REPLAN"
      ? draft.decision
      : null;
  });
  const [remoteAssignments, setRemoteAssignments] = useState<
    RunView["assignments"] | undefined
  >(undefined);
  const [writerPick, setWriterPick] = useState<RolePick>(() =>
    rolePickFromAssignment(draft?.assignments?.writer ?? payloadRoles.writer),
  );
  const [reviewPick, setReviewPick] = useState<RolePick>(() =>
    rolePickFromAssignment(draft?.assignments?.review ?? payloadRoles.review),
  );
  useEffect(() => {
    if (!providers || providers.length === 0) return;
    setWriterPick((prev) => normalizeRolePick(prev, providers));
    setReviewPick((prev) => normalizeRolePick(prev, providers));
  }, [providers]);
  useEffect(() => {
    if (
      payload.kind !== "part_impasse" ||
      payloadProviders !== null ||
      remoteProviders !== null
    )
      return;
    const attempt = String(providersNonce);
    if (providersAttempted.current === attempt) return;
    providersAttempted.current = attempt;
    let cancelled = false;
    setProvidersError(null);
    rpc.call("ship_providers").then(
      (result) => {
        if (!cancelled) {
          setRemoteProviders(result.providers);
          setProvidersError(null);
        }
      },
      (cause) => {
        if (!cancelled) {
          setProvidersError(cause instanceof Error ? cause.message : String(cause));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [payload.kind, payloadProviders, remoteProviders, providersNonce, rpc]);
  useEffect(() => {
    if (
      payload.kind !== "part_impasse" ||
      rolesAttempted.current ||
      typeof payload.runId !== "string"
    )
      return;
    rolesAttempted.current = true;
    let cancelled = false;
    rpc.call("ship_state").then(
      (result) => {
        if (cancelled) return;
        const run = result.runs.find((item) => item.id === payload.runId);
        if (run?.assignments) {
          setRemoteAssignments(run.assignments);
          if (!draft?.assignments?.writer)
            setWriterPick(rolePickFromAssignment(run.assignments.writer));
          if (!draft?.assignments?.review)
            setReviewPick(rolePickFromAssignment(run.assignments.review));
        }
      },
      (cause) => {
        if (!cancelled)
          setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [payload.kind, payload.runId, draft?.assignments?.writer, draft?.assignments?.review, rpc]);
  const proposals = Array.isArray(payload.proposals)
    ? (payload.proposals as Array<{ title?: string; text?: string }>)
    : [];
  const findings = Array.isArray(payload.findings)
    ? (payload.findings as PartImpasseFinding[])
    : [];
  const send = async (
    decision: GateDecision,
    nextAssignments?: Assignments,
    answerOverride?: string,
  ) => {
    setPending(true);
    setError(null);
    const answer = (answerOverride ?? comment).trim();
    try {
      await submit({
        decision,
        ...(answer !== "" ? { comment: answer } : {}),
        ...(nextAssignments !== undefined
          ? { assignments: nextAssignments }
          : {}),
      });
      setComment("");
      setPendingAction(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };
  if(pendingAction==="REPLAN") return <ReplanPanel catalog={providers} catalogError={providersError} retryCatalog={()=>{setProvidersError(null);setProvidersNonce((value)=>value+1);}} initialPlanner={normalizeRolePick(rolePickFromAssignment(draft?.assignments?.architect ?? remoteAssignments?.architect ?? payloadRoles.architect), providers)}
    initialBoth={draft?.assignments?.architect || draft?.assignments?.writer ? rolePickFromAssignment(draft.assignments.architect ?? draft.assignments.writer) : undefined}
    writer={writerPick} setWriter={setWriterPick} busy={pending} error={error} reason={payload.reason} comment={comment}
    back={()=>setPendingAction(null)} submit={a=>void send("REPLAN",a)}/>;
  return (
    <div className="min-w-0 overflow-hidden space-y-3 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-semibold break-words">{interaction.title}</span>
        <code className="break-all text-xs text-muted-foreground">
          {String(payload.gateId ?? "")}
        </code>
      </div>
      {(typeof payload.slug === "string" && payload.slug !== "") ||
      (typeof payload.partId === "string" && payload.partId !== "") ? (
        <p className={`text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
          {typeof payload.slug === "string" && payload.slug !== "" ? payload.slug : ""}
          {typeof payload.partId === "string" && payload.partId !== "" ? ` · часть ${payload.partId}` : ""}
          {" · ответ относится именно к этой части и гейту"}
        </p>
      ) : null}
      {formError !== null ? (
        <p role="alert" className={`rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive ${ANYWHERE_CLASS}`}>
          Прошлый выбор не применён: {formError}. Проверьте модель и отправьте снова.
        </p>
      ) : null}
      {payload.kind === "part_impasse" ? (
        <PartImpasseBody payload={payload} findings={findings} />
      ) : (
        <>
          {typeof payload.task === "string" ? (
            <p className={`whitespace-pre-wrap text-muted-foreground ${ANYWHERE_CLASS}`}>{payload.task}</p>
          ) : null}
          {typeof payload.reason === "string" ? (
            <p className={`whitespace-pre-wrap ${ANYWHERE_CLASS}`}>{payload.reason}</p>
          ) : null}
          {typeof payload.summary === "string" && payload.summary !== "" ? (
            <p className={`whitespace-pre-wrap ${ANYWHERE_CLASS}`}>{payload.summary}</p>
          ) : null}
          {typeof payload.question === "string" && payload.question !== "" ? (
            <p className={`whitespace-pre-wrap rounded border border-amber-500/30 bg-background px-2.5 py-1.5 ${ANYWHERE_CLASS}`}>
              Вопрос: {questionTextWithoutOptions(payload.question, questionOptions)}
            </p>
          ) : null}
          <QuestionOptionsList
            options={questionOptions}
            pending={pending}
            onPick={(option) =>
              void send("approve", undefined, optionAnswer(option))
            }
          />
          {proposals.length > 0 ? (
            <div className="space-y-2">
              {proposals.map((proposal, index) => (
                <details
                  key={index}
                  className="min-w-0 overflow-hidden rounded border border-border bg-background px-3 py-2"
                >
                  <summary className={`cursor-pointer text-xs font-medium ${ANYWHERE_CLASS}`}>
                    {proposal.title ?? `Предложение ${index + 1}`}
                  </summary>
                  <pre className="mt-2 max-h-56 max-w-full overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded bg-muted/40 p-2 text-xs">
                    {proposal.text}
                  </pre>
                </details>
              ))}
            </div>
          ) : null}
          {findings.length > 0 ? (
            <ul className={`list-disc space-y-1 pl-5 text-xs ${ANYWHERE_CLASS}`}>
              {findings.map((finding, index) => (
                <li key={index}>
                  {finding.file ? `${finding.file}: ` : ""}
                  {finding.severity} {finding.text} {finding.effect}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
      {payload.kind === "final_review_changes" ? (
        <p className="rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-800 dark:text-amber-300">
          {payload.allowApproval === true
            ? "Обязательных замечаний P0/P1 нет: можно принять с замечаниями или отправить на исправление."
            : "В итоговом ревью есть обязательное замечание, поэтому принять его нельзя. Нажмите «Исправить замечания» — Ship передаст замечания исполнителю и повторит проверку. Комментарий писать не обязательно."}
        </p>
      ) : null}
      {payload.kind==="part_impasse" ? <GateComment key={String(payload.gateId)} gateId={String(payload.gateId)} rpc={rpc} value={comment} disabled={pending} change={v=>{setComment(v);setError(null)}}/> : <Input
        value={comment}
        onChange={(event) => setComment(event.target.value)}
        placeholder={
          payload.kind === "question" || payload.kind === "advice_question"
            ? "Ответ владельца (пусто — согласовано продолжение)"
            : payload.kind === "part_impasse"
              ? "Комментарий для выбранного действия"
              : payload.kind === "final_review_changes"
                ? "Комментарий к исправлению (необязательно)"
                : "Комментарий (необязательно)"
        }
        aria-label="Комментарий к решению Ship"
      />}
      {error !== null ? (
        <p role="alert" className={`text-xs text-destructive ${ANYWHERE_CLASS}`}>
          {error}
        </p>
      ) : null}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {payload.kind==="part_impasse" ? ((payload.actions??[{id:"PAUSE",title:"Обновить решение",effect:"Пауза"},{id:"stop",title:"Остановить"}]) as Array<{id:GateDecision;title:string;effect:string;paid?:boolean;recommended?:boolean}>).map(a=>
 <Button key={a.id} className={`${WRAP_BUTTON_CLASS} w-full sm:w-auto`} disabled={pending} onClick={()=>{
   if(a.id==="CHANGE_APPROACH" && comment.trim()===""){setError("Для «Изменить подход» заполните поле «Комментарий»: опишите новый подход.");return;}
   if(a.id==="REPLAN"||a.id==="CHANGE_WRITER"||a.id==="CHANGE_REVIEWER"){setPendingAction(a.id);return;}
   void send(a.id);
 }}>{a.title} · {a.id==="REPLAN" ? "Выбрать модели" : a.effect}{a.recommended?" · рекомендую":""}</Button>) : payload.kind === "final_review_changes" ? (
          <>
            {payload.allowApproval === true ? (
              <Button
                size="sm"
                className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
                disabled={pending}
                onClick={() => void send("approve")}
              >
                <Icon name="Check" className="size-4 shrink-0" />
                <span>Принять с замечаниями</span>
              </Button>
            ) : null}
            <Button
              size="sm"
              className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`}
              variant={payload.allowApproval === true ? "secondary" : "default"}
              disabled={pending}
              onClick={() => void send("reject")}
            >
              <span>Исправить замечания</span>
            </Button>
            <Button
              size="sm"
              className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto"
              variant="outline"
              disabled={pending}
              onClick={() => void send("stop")}
            >
              Остановить
            </Button>
          </>
        ) : (
          <>
        <Button size="sm" className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`} disabled={pending || payload.kind==="final_verify_failed"} onClick={() => void send("approve")}>
          <Icon name="Check" className="size-4 shrink-0" />
          <span>
            {payload.kind === "design"
              ? "Утвердить дизайн"
              : payload.kind === "question" || payload.kind === "advice_question"
                ? "Ответить и продолжить"
                : "Одобрить / повторить"}
          </span>
        </Button>
        {payload.kind === "design" ? (
          <Button
            size="sm"
            className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto"
            variant="secondary"
            disabled={pending}
            onClick={() => void send("reject")}
          >
            Нужны правки
          </Button>
        ) : null}
        <Button
          size="sm"
          className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto"
          variant="outline"
          disabled={pending}
          onClick={() => void send("stop")}
        >
          Остановить
        </Button>
          </>
        )}
        <Button
          size="sm"
          className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto"
          variant="ghost"
          disabled={pending}
          onClick={() => void cancel()}
        >
          Скрыть форму
        </Button>
      </div>
      {payload.kind === "part_impasse" && pendingAction !== null ? (
        <div className="min-w-0 overflow-hidden rounded-md border border-border bg-background p-2.5 text-xs">
          <div className="mb-1 font-semibold">
            {pendingAction !== "CHANGE_REVIEWER"
              ? (payload.limitChip ? "Выберите провайдера и модель для этой части. Ветка и незавершённые правки сохранятся." : "Выберите нового исполнителя")
              : "Выберите нового ревьюера"}
          </div>
          {providers === null ? (
            providersError !== null ? (
              <div className="space-y-1">
                <p role="alert" className={`text-destructive ${ANYWHERE_CLASS}`}>
                  Не удалось загрузить каталог агентов: {providersError}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => {
                    setProvidersError(null);
                    setProvidersNonce((value) => value + 1);
                  }}
                >
                  Повторить загрузку моделей
                </Button>
              </div>
            ) : (
              <p className="text-muted-foreground">Загружаю каталог агентов…</p>
            )
          ) : providers.length === 0 ? (
            <p role="alert" className={`text-destructive ${ANYWHERE_CLASS}`}>
              Каталог агентов BB пуст — проверьте плагины провайдеров.
            </p>
          ) : (
            <RoleSelectRow
              roleLabel={pendingAction !== "CHANGE_REVIEWER" ? "Исполнитель" : "Ревьюер"}
              pick={pendingAction !== "CHANGE_REVIEWER" ? writerPick : reviewPick}
              catalog={providers}
              onChange={(pick) => {
                if (pendingAction !== "CHANGE_REVIEWER") setWriterPick(pick);
                else setReviewPick(pick);
              }}
            />
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className={WRAP_BUTTON_CLASS}
              disabled={
                pending ||
                providers === null ||
                providers.length === 0 ||
                (pendingAction !== "CHANGE_REVIEWER"
                  ? writerPick.provider
                  : reviewPick.provider) === ""
              }
              onClick={() => {
                const role = pendingAction !== "CHANGE_REVIEWER" ? "writer" : "review";
                const pick = role === "writer" ? writerPick : reviewPick;
                void send(pendingAction, assignmentOverride(role, pick));
              }}
            >
              {pendingAction !== "CHANGE_REVIEWER"
                ? (payload.limitChip ? "Передать и продолжить" : "Подтвердить смену исполнителя")
                : "Подтвердить смену ревьюера"}
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => setPendingAction(null)}
            >
              Отмена
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function CodexArchiveCandidate({candidate,runId,rpc,report,refetch}: {
  candidate:NonNullable<RunView["codexArchiveCandidates"]>[number];
  runId:string;
  rpc:ReturnType<typeof useRpc<typeof rpcContract>>;
  report:(cause:unknown)=>void;
  refetch:()=>void;
}) {
  const [proof,setProof] = useState<string>();
  const [pending,setPending] = useState(false);
  const [message,setMessage] = useState("");
  const check = async (confirm?:string) => {
    setPending(true);
    setProof(undefined);
    setMessage("");
    try {
      const result = await rpc.call("ship_codex_archive_candidate",
        {runId,chipId:candidate.chipId,...(confirm ? {confirm} : {})});
      if (result.status === "ready") setProof(result.proof);
      else setMessage(result.status === "already" ? "Сессия уже в архиве Codex" : "Архив Codex подтверждён");
    } catch (cause) {
      report(cause);
    } finally {
      setPending(false);
      if (confirm) refetch();
    }
  };
  return <li className="space-y-1">
    <p className="break-all">{candidate.threadId} · {candidate.path}</p>
    <p className="text-muted-foreground">Доступно после {new Date(candidate.eligibleAt).toLocaleString()}</p>
    {proof ? (
      <div className="space-y-1.5">
        <p>Архивировать один чат в Codex? Чат и история в bb сохранятся.</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={pending} onClick={()=>void check(proof)}>Архивировать в Codex</Button>
          <Button size="sm" variant="ghost" onClick={()=>setProof(undefined)}>Отмена</Button>
        </div>
      </div>
    ) : <Button size="sm" variant="outline" disabled={pending || candidate.eligibleAt>Date.now() || !!message}
      onClick={()=>void check()}>Проверить сессию</Button>}
    {message && <p role="status">{message}</p>}
  </li>;
}

function ChipSpeed({id,live}:{id:string;live:boolean}){
  const rpc=useRpc<typeof rpcContract>();
  const [value,setValue]=useState<Speed|null>(null);
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const client=useRef(rpc);
  client.current=rpc;
  useEffect(()=>{
    if(!live && !open)return;
    let closed=false;
    let timer:ReturnType<typeof setTimeout>|undefined;
    async function read(){
      if(closed)return;
      if(typeof document==="undefined" || !document.hidden){
        setBusy(true);
        try{
          const data=await client.current.call("ship_chip_speed",{id});
          if(!closed)setValue(data.speed);
        }catch{if(!closed)setValue(null)}
        finally{if(!closed)setBusy(false)}
      }
      if(!closed && live)timer=setTimeout(read,15000);
    }
    void read();
    return ()=>{closed=true;clearTimeout(timer)};
  },[id,live,open]);
  const rate=value?(value.estimated?"≈ ":"")+value.tps.toLocaleString("ru-RU",{maximumFractionDigits:1})+" ток/с":busy?"…":"Скорость";
  return <div className="min-w-0 max-w-full text-xs">
    <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}
      className="max-w-full rounded-md border border-border bg-muted/60 px-2 py-1 text-left font-mono tabular-nums break-words hover:bg-muted">
      {rate}{value?.ttft!=null?" · TTFT "+value.ttft.toFixed(1)+" с":""} {open?"▴":"▾"}
    </button>
    {open && <div className={`mt-1 w-full max-w-full rounded-lg border bg-card p-3 text-card-foreground sm:max-w-sm ${ANYWHERE_CLASS}`}>
      {value ? <>
        <div className="font-semibold">{value.model} · {value.estimated?"Оценка по потоку":"Статистика ZCode"}</div>
        <div className="mt-1">{value.estimated?"Фрагментов":"Запросов"} {value.requests} · {value.estimated?"≈":""}{value.tokens.toLocaleString("ru-RU")} вых. токенов</div>
        <div>Генерация {value.seconds<60?value.seconds.toFixed(1)+" с":(value.seconds/60).toFixed(1)+" мин"}</div>
        {value.latest!=null && <div>Последний запрос {value.latest.toFixed(1)} ток/с</div>}
        {value.slowest!=null && <div>Самый медленный запрос {value.slowest.toFixed(1)} ток/с</div>}
        {value.ttft!=null && <div>До первого токена в среднем {value.ttft.toFixed(2)} с</div>}
        <div className="mt-1 text-muted-foreground">{value.estimated?"Приблизительно по длине текста и рассуждений в последних событиях.":"Среднее по завершённым запросам модели в сессии без ожидания первого токена и работы инструментов."} Последнее измерение {new Date(value.last).toLocaleTimeString("ru-RU")}</div>
      </>:busy?"Получаю статистику…":"Пока недостаточно данных о генерации."}
    </div>}
  </div>;
}

function RunStage({run}:{run:RunView}){
  if(!run.waitReason || run.archivedAt || ["done","stopped"].includes(run.stage))
    return <StageBadge stage={run.stage} />;
  const disk=run.waitReason==="Мало свободного диска";
  const event=disk ? [...run.events].reverse().find(e=>e.type==="disk_wait") : undefined;
  const data=event?.data as {freeGb?:number;minGb?:number}|undefined;
  return <span className={`inline-flex max-w-full flex-col gap-1 rounded-md bg-amber-500/10 px-2 py-1 text-xs text-amber-900 dark:text-amber-200 ${ANYWHERE_CLASS}`}>
    <span className="font-semibold">{disk?"Ожидание места на диске":run.waitReason}</span>
    {typeof data?.freeGb==="number" && typeof data.minGb==="number" &&
      <span>При остановке свободно {data.freeGb.toLocaleString("ru-RU")} ГБ · нужно {data.minGb} ГБ</span>}
    <span>{STAGE_LABELS[run.stage]??run.stage}{run.stage==="prepare" && !run.rootThreadId?" · чат появится после подготовки":""}</span>
  </span>;
}

function RunDetail({
  run,
  rpc,
  report,
  refetch,
}: {
  run: RunView;
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>;
  report: (cause: unknown) => void;
  refetch: () => void;
}) {
  const navigate = useBbNavigate();
  const pendingGates = run.gates.filter((gate) => gate.status === "pending");
  const sortedGates = useMemo(
    () =>
      [...run.gates].sort((a, b) =>
        a.status === b.status ? b.createdAt - a.createdAt : a.status === "pending" ? -1 : 1,
      ),
    [run.gates],
  );
  const [rootAnswer, setRootAnswer] = useState("");
  const [addingDebt,setAddingDebt]=useState(false);
  const [archiving, setArchiving] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stop = () => {
    if (stopping) return;
    setStopping(true);
    rpc
      .call("ship_stop", { runId: run.id })
      .then(refetch, report)
      .finally(() => setStopping(false));
  };
  const resume = () => {
    setResuming(true);
    rpc
      .call("ship_resume_run", { runId: run.id })
      .then(refetch, report)
      .finally(() => setResuming(false));
  };
  const archive = () => {
    setArchiving(true);
    rpc
      .call("ship_archive_run", { runId: run.id })
      .then(refetch, report)
      .finally(() => setArchiving(false));
  };
  const terminal = ["done", "stopped"].includes(run.stage);
  return (
    <Card
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <RunStage run={run} />
          {run.archivedAt ? (
            <span
              title="Worktrees удалены; ветка среза, досье и история сохранены"
              className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground"
            >
              Архив
            </span>
          ) : null}
          <span className="min-w-0 break-all font-mono text-xs sm:text-sm">{run.slug}</span>
        </span>
      }
      right={
        <span className="flex w-full min-w-0 flex-wrap items-center gap-1.5 sm:w-auto sm:justify-end">
          <a
            href="/plugins/agent-graph/graph"
            className={LINK_PILL_CLASS}
            title="Открыть Agent Graph в боковой панели"
          >
            Граф агентов
          </a>
          <a
            href="/plugins/agent-board/operations"
            className={LINK_PILL_CLASS}
            title="Открыть Agent Board (Needs attention, active work, recent results)"
          >
            Agent Board
          </a>
          {run.rootThreadId ? (
            <span title="Корневой поток-дирижёр: спросите его о ходе задачи и управляйте запуском">
              <Button
                size="sm"
                variant="outline"
                onClick={() => navigate.toThread(run.rootThreadId!)}
              >
                Дирижёр
              </Button>
            </span>
          ) : null}
          {(run.stage === "stopped" || (run.stage==="blocked" && run.route?.blocked)) && !run.archivedAt && !run.route?.closedUnknown && !run.route?.interactiveSolo && !run.route?.uncertain.length ? (
            <Button
              size="sm"
              className={WRAP_BUTTON_CLASS}
              variant="outline"
              disabled={resuming}
              onClick={resume}
            >
              {resuming ? "Продолжаю…" : run.route?.integration ? "Сверить срез и повторить Verify" : "Продолжить"}
            </Button>
          ) : null}
          {terminal && !run.archivedAt && !run.route?.closedUnknown ? (
            <span title="Убрать worktrees запуска; ветка среза и история сохранятся">
              <Button
                size="sm"
                variant="outline"
                disabled={archiving}
                onClick={archive}
              >
                {archiving ? "Архивирую…" : "В архив"}
              </Button>
            </span>
          ) : null}
          {terminal ? null : (
            <Button size="sm" variant="outline" disabled={stopping} onClick={stop}>
              {stopping ? "Останавливаю…" : "Остановить"}
            </Button>
          )}
        </span>
      }
    >
      <div className="min-w-0 space-y-4">
        {run.route&&(run.route.closedUnknown || run.route.interactiveSolo || ["blocked","stop_requested"].includes(run.stage))&&run.route.uncertain.map(effectId=>
          <div key={effectId} className={`space-y-2 rounded-md border border-border p-3 text-sm ${ANYWHERE_CLASS}`}>
            <p>{run.route!.closedUnknown
              ? "Запуск закрыт. До подтверждения завершения и снятия брони слот занят."
              : "Исход неизвестен. Закрытие не означает отмену и сохраняет резерв."}
              {" "}Повторная отправка запрещена · <span className="break-all font-mono text-xs">{effectId}</span></p>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              {(run.route!.closedUnknown ? ["RECHECK"] as const : ["RECHECK","HOLD","CLOSE_UNKNOWN"] as const).map(action=>
                <Button key={action} size="sm" className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`} disabled={resuming} onClick={()=>{
                  setResuming(true);
                  rpc.call("ship_reconcile_effect",{runId:run.id,effectId,revision:run.route!.revision,action})
                    .then(refetch,report).finally(()=>setResuming(false));
                }}>{run.route!.closedUnknown?"Сверить повторно":action==="RECHECK"?(run.route!.interactiveSolo ? "Сверить исход хода" : "Сверить и привязать подтверждённый поток"):action==="HOLD"?"Отложить сверку":"Закрыть с неопределённостью"}</Button>)}
            </div>
          </div>)}
        {run.route && (
          <section className={`space-y-2 rounded-md border border-border p-3 text-sm ${ANYWHERE_CLASS}`}>
            <strong>
              {labels[run.route.requested]} → {run.route.rootChoice ? "режим ещё не выбран" : labels[run.route.mode]}
            </strong>
            <p>{run.route.reason}</p>
            {run.route.interactiveSolo && (
              <div className="space-y-2">
                <p>Корневой чат сохраняет разрешения провайдера ({run.route.interactiveSolo.permissionMode}).
                  Пауза останавливает выдачу Ship. Сообщениями в обычном чате управляете вы.</p>
                {run.route.interactiveSolo.canRecoverAutoChoice && (
                  <Button size="sm" className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`} disabled={resuming} onClick={()=>{
                    setResuming(true);
                    rpc.call("ship_recover_auto_choice",{runId:run.id,revision:run.route!.revision})
                      .then(refetch,report).finally(()=>setResuming(false));
                  }}>Перечитать сохранённый выбор Auto</Button>
                )}
                {run.route.interactiveSolo.canRevokeAuto && (
                  <Button size="sm" className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`} disabled={resuming} onClick={()=>{
                    setResuming(true);
                    rpc.call("ship_revoke_auto",{runId:run.id,revision:run.route!.revision})
                      .then(refetch,report).finally(()=>setResuming(false));
                  }}>Отозвать согласие Auto</Button>
                )}
                {!!run.route.verificationNotes?.length && (
                  <ul className="list-disc space-y-1 pl-4">{run.route.verificationNotes.map((note,index)=>
                    <li key={index} className={ANYWHERE_CLASS}>{note}</li>)}</ul>
                )}
                {run.route.interactiveSolo.candidate && (
                  <div className="space-y-1">
                    <p className="break-all">SHA кандидата <code>{run.route.interactiveSolo.candidate}</code></p>
                    <p>Проверьте результат работы и тесты в чате перед приёмкой.</p>
                  </div>
                )}
                {run.route.interactiveSolo.canAccept && run.route.interactiveSolo.candidate && (
                  <Button size="sm" className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`} disabled={resuming} onClick={()=>{
                    setResuming(true);
                    rpc.call("ship_accept_interactive",{runId:run.id,revision:run.route!.revision,
                      head:run.route!.interactiveSolo!.candidate!})
                      .then(refetch,report).finally(()=>setResuming(false));
                  }}>Принять этот SHA</Button>
                )}
                {run.stage === "blocked" && run.route.mode === "solo" && run.route.interactiveSolo.candidate && (
                  run.route.interactiveSolo.reviewBlocked
                    ? <p>Независимое ревью недоступно. {run.route.interactiveSolo.reviewBlocked}.</p>
                    : <Button size="sm" className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`} disabled={resuming} onClick={()=>{
                      setResuming(true);
                      rpc.call("ship_review_interactive",{runId:run.id,revision:run.route!.revision,
                        head:run.route!.interactiveSolo!.candidate!})
                        .then(refetch,report).finally(()=>setResuming(false));
                    }}>Передать этот SHA на независимое ревью</Button>
                )}
                {(run.route.interactiveSolo.interrupted || run.route.interactiveSolo.notSent || run.route.interactiveSolo.retryWithoutChanges) && run.stage === "blocked" && (
                  <Button size="sm" className={`${WRAP_BUTTON_CLASS} w-full justify-center text-center sm:w-auto`} disabled={resuming} onClick={()=>{
                    setResuming(true);
                    rpc.call("ship_continue_interactive",{runId:run.id,revision:run.route!.revision})
                      .then(refetch,report).finally(()=>setResuming(false));
                  }}>{run.route.interactiveSolo.retryWithoutChanges ? "Дополнительный ход в том же чате"
                    : run.rootThreadId ? "Продолжить в том же чате" : "Повторить допуск Solo"}</Button>
                )}
              </div>
            )}
            {run.route.rootChoice && run.stage === "blocked" && !run.route.uncertain.length && (
              <div className="flex flex-wrap gap-2">
                {run.route.rootQuestion && (
                  <div className="w-full space-y-2">
                    <p className={ANYWHERE_CLASS}>{run.route.rootQuestion}</p>
                    <textarea className={TEXTAREA_CLASS} aria-label="Ответ владельца" value={rootAnswer} maxLength={2000}
                      onChange={event=>setRootAnswer(event.target.value)} />
                    <Button size="sm" className="w-full sm:w-auto" disabled={resuming || !rootAnswer.trim()} onClick={()=>{
                      setResuming(true);
                      rpc.call("ship_answer_root",{runId:run.id,revision:run.route!.revision,answer:rootAnswer.trim()})
                        .then(()=>{setRootAnswer(""); return refetch();},report).finally(()=>setResuming(false));
                    }}>Ответить</Button>
                  </div>
                )}
                {modes.filter(mode => mode !== "auto").filter(mode => !run.route?.interactiveSolo || mode === "solo").map(mode => (
                  <Button key={mode} variant="outline" size="sm" disabled={resuming} onClick={() => {
                    setResuming(true);
                    rpc.call("ship_choose_mode", {runId:run.id,revision:run.route!.revision,mode})
                      .then(refetch,report).finally(()=>setResuming(false));
                  }}>{labels[mode]}</Button>
                ))}
              </div>
            )}

            <p className={ANYWHERE_CLASS}>
              Риск {run.route.risk} · {run.route.rules} · до {run.route.limit} раундов · вызовы{" "}
              {run.route.calls}/{run.route.maxCalls} ·{" "}
              {run.route.cost === null ? "стоимость неизвестна" : "$" + run.route.cost}
            </p>
            {run.route.blocked && <p role="alert" className={ANYWHERE_CLASS}>{run.route.blocked}</p>}
            {run.route.report && <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded bg-muted/40 p-2 text-xs">{run.route.report}</pre>}
          </section>
        )}
        {run.debtTasks?.length ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {run.debtTasks.map(({ existing, ...task }) => (
              <Button
                key={task.title}
                size="sm"
                className={`${WRAP_BUTTON_CLASS} w-full sm:w-auto`}
                disabled={existing || addingDebt}
                onClick={() => {
                  setAddingDebt(true);
                  rpc
                    .call("ship_tasks_create", { ...task, priority: "P2" })
                    .then(() => refetch(), report)
                    .finally(() => setAddingDebt(false));
                }}
              >
                {existing ? "На доске" : "На доску для создания BD"} · {task.title}
              </Button>
            ))}
          </div>
        ) : null}
        {run.reviewReport && (
          <details className="min-w-0">
            <summary className="cursor-pointer text-sm font-medium break-words">Долг, решения и затраты по чипам · null означает нет данных</summary>
            <pre className="mt-2 max-h-80 max-w-full overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded bg-muted/40 p-2 text-xs">
              {run.reviewReport}
            </pre>
          </details>
        )}
        {run.pricing ? (() => {
          const p = run.pricing!;
          const est = (100000 * p.prices.cacheMiss + 8000 * p.prices.output) / 1e6;
          return (
            <p className={`text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
              DeepSeek Flash ({p.version}): <strong>{p.tier}</strong> · вход ${p.prices.cacheMiss}/1M (cache hit ${p.prices.cacheHit}) · выход ${p.prices.output}/1M
              {" "}· оценка 100k входа + 8k выхода ≈ ${est.toFixed(4)} · peak: {p.peakHoursUtc.join(" и ")} UTC, {p.peakDaysUtc}
            </p>
          );
        })() : null}
        <p className={`whitespace-pre-wrap text-sm text-muted-foreground ${ANYWHERE_CLASS}`}>{run.task}</p>
        <dl className="grid min-w-0 grid-cols-1 gap-1.5 text-xs sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="inline text-muted-foreground">Ветка среза: </dt>
            <dd className="inline break-all font-mono">{run.sliceBranch}</dd>
          </div>
          <div className="min-w-0">
            <dt className="inline text-muted-foreground">Копия: </dt>
            <dd className="inline break-all font-mono">
              {run.archivedAt
                ? "worktrees удалены (архив); ветка и досье сохранены"
                : run.slicePath}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="inline text-muted-foreground">База: </dt>
            <dd className="inline font-mono">{run.baseSha.slice(0, 12) || "—"}</dd>
          </div>
          <div className="min-w-0">
            <dt className="inline text-muted-foreground">Создано: </dt>
            <dd className="inline">
              {new Date(run.createdAt).toLocaleString("ru-RU")}
            </dd>
          </div>
          {run.waitReason ? (
            <div className="min-w-0">
              <dt className="inline text-muted-foreground">Ожидание: </dt>
              <dd className={`inline ${ANYWHERE_CLASS}`}>{run.waitReason}</dd>
            </div>
          ) : null}
          {run.summary ? (
            <div className="min-w-0">
              <dt className="inline text-muted-foreground">Итог: </dt>
              <dd className={`inline ${ANYWHERE_CLASS}`}>{run.summary}</dd>
            </div>
          ) : null}
          {run.archive ? (
            <div className="min-w-0 sm:col-span-2">
              <dt className="inline text-muted-foreground">Архив: </dt>
              <dd className={`inline ${ANYWHERE_CLASS}`}>
                {new Date(run.archive.at).toLocaleString("ru-RU")} · удалено worktrees{" "}
                {run.archive.worktreesRemoved} · освобождено {run.archive.freedMb} МБ · ветка{" "}
                <span className="break-all font-mono">{run.archive.keptBranch}</span> сохранена
                {run.archive.errors && run.archive.errors.length > 0
                  ? ` · ошибок удаления: ${run.archive.errors.length}`
                  : ""}
              </dd>
            </div>
          ) : null}
        </dl>
        {run.error ? (
          <p className={`rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive ${ANYWHERE_CLASS}`}>
            {run.error}
          </p>
        ) : null}

        {sortedGates.length > 0 ? (
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Гейты владельца
            </h3>
            {sortedGates.map((gate) => (
              <GateCard
                key={gate.id}
                gate={gate}
                runId={run.id}
                assignments={run.assignments}
                rpc={rpc}
                report={report}
                refetch={refetch}
              />
            ))}
          </div>
        ) : null}
        {pendingGates.length === 0 && run.stage === "design_gate" ? (
          <p className="text-sm text-muted-foreground">Открываю гейт дизайна…</p>
        ) : null}

        {run.parts.length > 0 ? (
          <div className="min-w-0">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Части
            </h3>
            <ul className="mt-2 divide-y divide-border overflow-hidden rounded-md border border-border">
              {run.parts.map((part) => {
                const {label,current}=partActivity(part,run.chips);
                return (
                <li
                  key={part.id}
                  className="flex min-w-0 flex-col gap-1.5 px-3 py-2.5 text-sm sm:flex-row sm:flex-wrap sm:items-center sm:gap-2"
                >
                  <div className="flex min-w-0 flex-1 items-baseline gap-2">
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      {part.id}
                    </span>
                    <span className={`text-sm leading-snug ${ANYWHERE_CLASS}`}>
                      {part.title}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                      {label}
                    </span>
                    <span className="text-muted-foreground">
                      попыток {part.attempts}
                    </span>
                    {current?.threadId ? (
                      <button type="button" className="text-blue-600 underline" onClick={()=>navigate.toThread(current.threadId!)}>
                        {current.purpose==="plan" ? "Чат планировщика" : "Чат исполнителя"}
                      </button>
                    ) : part.status!=="writing" && part.writerThreadId ? (
                      <button
                        type="button"
                        className="text-blue-600 underline-offset-2 hover:underline dark:text-blue-400"
                        onClick={() => navigate.toThread(part.writerThreadId!)}
                      >
                        исполнитель
                      </button>
                    ) : null}
                    {part.status!=="writing" && part.reviewThreadId ? (
                      <button
                        type="button"
                        className="text-blue-600 underline-offset-2 hover:underline dark:text-blue-400"
                        onClick={() => navigate.toThread(part.reviewThreadId!)}
                      >
                        ревью
                      </button>
                    ) : null}
                  </div>
                </li>
              );})}
            </ul>
          </div>
        ) : null}

        {run.chips.length > 0 ? (
          <div className="min-w-0">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Чипы (потоки BB · дерево видно в Agent Graph)
            </h3>
            <ul className="mt-2 space-y-2 sm:space-y-1.5">
              {run.chips.map((chip) => (
                <li
                  key={chip.id}
                  className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border/70 bg-background/40 px-2.5 py-2 text-xs sm:flex-row sm:flex-wrap sm:items-center sm:gap-2 sm:rounded-none sm:border-0 sm:bg-transparent sm:px-0 sm:py-0.5"
                >
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono">
                      {CHIP_PURPOSES[chip.purpose] ?? chip.purpose} · {chip.role}
                    </span>
                    <span className={`text-muted-foreground ${ANYWHERE_CLASS}`}>
                      {chip.title}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <span className="font-mono">{chip.status}</span>
                    {chip.threadId && <ChipSpeed id={chip.id} live={chip.status==="running"}/>}
                    {chip.threadId ? (
                      <button
                        type="button"
                        className="text-blue-600 underline-offset-2 hover:underline dark:text-blue-400"
                        onClick={() => navigate.toThread(chip.threadId!)}
                      >
                        открыть
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {!!run.codexArchiveCandidates?.length && (
          <details className="space-y-2">
            <summary className="cursor-pointer text-sm font-medium">Сессии для архива Codex</summary>
            <ul className="space-y-2 text-xs">
              {run.codexArchiveCandidates.map(candidate=><CodexArchiveCandidate key={candidate.chipId}
                candidate={candidate} runId={run.id} rpc={rpc} report={report} refetch={refetch}/>)}
            </ul>
          </details>
        )}

        <details className="min-w-0">
          <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Журнал ({run.events.length})
          </summary>
          <ul className="mt-2 space-y-1.5 font-mono text-xs text-muted-foreground">
            {[...run.events].reverse().map((event) => (
              <li key={event.seq} className={ANYWHERE_CLASS}>
                {new Date(event.at).toLocaleTimeString()} · {event.type}{" "}
                {JSON.stringify(event.data).slice(0, 160)}
              </li>
            ))}
          </ul>
        </details>
      </div>
    </Card>
  );
}

function ShipPage() {
  const { rpc, state, error, report, refetch } = useShipState();
  const [selected, setSelected] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderCatalogEntry[] | null>(
    null,
  );
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  useEffect(() => {
    rpc.call("ship_providers").then(
      (result) => setProviders(result.providers),
      report,
    );
    rpc.call("ship_projects").then(
      (result) => setProjects(result.projects),
      report,
    );
  }, [rpc, report]);
  const runs = state?.runs ?? [];
  const activeRuns = runs.filter(
    (run) => !["done", "stopped"].includes(run.stage) && !run.archivedAt,
  );
  const completedRuns = runs.filter(
    (run) => ["done", "stopped"].includes(run.stage) && !run.archivedAt,
  );
  const archivedRuns = runs.filter((run) => Boolean(run.archivedAt));
  const current =
    runs.find((run) => run.id === selected) ??
    activeRuns[0] ??
    completedRuns[0] ??
    archivedRuns[0] ??
    null;
  const runButton = (run: RunView) => (
    <button
      key={run.id}
      type="button"
      onClick={() => setSelected(run.id)}
      className={
        current?.id === run.id
          ? "w-full min-w-0 max-w-full rounded-lg border border-ring bg-accent px-3 py-2 text-left text-xs transition-colors sm:w-auto sm:py-1.5"
          : "w-full min-w-0 max-w-full rounded-lg border border-border px-3 py-2 text-left text-xs transition-colors hover:bg-accent/50 sm:w-auto sm:py-1.5"
      }
    >
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <RunStage run={run} />
        <span className="min-w-0 break-all font-mono font-medium">{run.slug}</span>
        {run.archivedAt ? (
          <span className="text-[10px] text-muted-foreground">архив</span>
        ) : null}
      </span>
    </button>
  );
  return (
    <div className={PAGE_SHELL_CLASS}>
      <div className={PAGE_CONTAINER_CLASS}>
        <ShipNav active="ship" />
        <p className={`text-sm text-muted-foreground ${ANYWHERE_CLASS}`}>
          Запуски Ship: активные — здесь, завершённые и архив — ниже в
          сворачиваемых разделах. Задачи по проектам — на странице «Задачи Ship».
        </p>
        {error !== null ? (
          <p role="alert" className={`rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive ${ANYWHERE_CLASS}`}>
            {error}
          </p>
        ) : null}
        {state === null ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            Загрузка…
          </div>
        ) : (
          <>
            <Card title="Новая задача Ship">
              <StartForm
                rpc={rpc}
                defaults={state.defaults}
                providers={providers}
                projects={projects}
                report={report}
                onStarted={refetch}
              />
            </Card>
            {runs.length === 0 ? (
              <div className={`rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground ${ANYWHERE_CLASS}`}>
                Задач Ship пока нет. Опишите задачу выше или запустите{" "}
                <code className="break-all">bb ship start --task "…"</code>.
              </div>
            ) : (
              <>
                <Card title={`Активные запуски (${activeRuns.length})`}>
                  {activeRuns.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      Активных запусков нет.
                    </p>
                  ) : (
                    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                      {activeRuns.map(runButton)}
                    </div>
                  )}
                </Card>
                {completedRuns.length > 0 ? (
                  <details
                    open={current !== null && completedRuns.some((run) => run.id === current.id)}
                    className="min-w-0 overflow-hidden rounded-xl border border-border bg-card px-3 py-3 sm:px-4"
                  >
                    <summary className={`cursor-pointer text-sm font-medium ${ANYWHERE_CLASS}`}>
                      Завершённые ({completedRuns.length}) — в архив, чтобы освободить место
                    </summary>
                    <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                      {completedRuns.map(runButton)}
                    </div>
                  </details>
                ) : null}
                {archivedRuns.length > 0 ? (
                  <details
                    open={current !== null && archivedRuns.some((run) => run.id === current.id)}
                    className="min-w-0 overflow-hidden rounded-xl border border-border bg-card px-3 py-3 sm:px-4"
                  >
                    <summary className={`cursor-pointer text-sm font-medium ${ANYWHERE_CLASS}`}>
                      Архив ({archivedRuns.length}) — worktrees удалены, ветки и досье сохранены
                    </summary>
                    <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                      {archivedRuns.map(runButton)}
                    </div>
                  </details>
                ) : null}
                {current ? (
                  <RunDetail
                    key={current.id}
                    run={current}
                    rpc={rpc}
                    report={report}
                    refetch={refetch}
                  />
                ) : null}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ задачи Ship

type TaskStatus = TaskView["status"];
type TaskPriority = TaskView["priority"];

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  backlog: "Бэклог",
  queued: "В очереди",
  running: "Выполняется",
  waiting_gate: "Ждёт гейта",
  done: "Готово",
  stopped: "Остановлено",
  failed: "Ошибка",
};

const TASK_STATUSES = Object.keys(TASK_STATUS_LABELS) as TaskStatus[];

const TASK_PRIORITIES: TaskPriority[] = ["P0", "P1", "P2", "P3", "P4"];

const TEXTAREA_CLASS =
  "w-full min-w-0 max-w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:pointer-coarse:text-base";

function TaskStatusBadge({ status }: { status: TaskStatus }) {
  const cls =
    status === "done"
      ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
      : status === "failed" || status === "stopped"
        ? "bg-destructive/15 text-destructive"
        : status === "waiting_gate"
          ? "bg-amber-500/20 text-amber-700 dark:text-amber-400"
          : status === "running"
            ? "bg-blue-500/15 text-blue-600 dark:text-blue-400"
            : status === "queued"
              ? "bg-violet-500/15 text-violet-600 dark:text-violet-400"
              : "bg-muted text-muted-foreground";
  return (
    <span title={status} className={`rounded px-1.5 py-0.5 text-xs font-medium ${cls}`}>
      {TASK_STATUS_LABELS[status]}
    </span>
  );
}

function PriorityBadge({ priority }: { priority: TaskPriority }) {
  const cls =
    priority === "P0"
      ? "bg-destructive/15 text-destructive"
      : priority === "P1"
        ? "bg-amber-500/20 text-amber-700 dark:text-amber-400"
        : "bg-muted text-muted-foreground";
  return (
    <span
      title={`Приоритет ${priority}`}
      className={`rounded px-1.5 py-0.5 font-mono text-xs font-medium ${cls}`}
    >
      {priority}
    </span>
  );
}

function fmtGb(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${Math.round(value * 10) / 10} ГБ`;
}

// memory.pressure_level из mac-ram-lease: 1 nominal, 2 warning, 3 critical.
function pressureLabel(level: number | undefined): string {
  if (typeof level !== "number") return "—";
  if (level === 1) return "норма";
  if (level === 2) return "предупреждение";
  if (level === 3) return "критично";
  return String(level);
}

type TaskFormRpc = ReturnType<typeof useRpc<typeof rpcContract>>;

function TaskForm({
  projects,
  defaultProjectId,
  rpc,
  onCreated,
}: {
  projects: ProjectOption[];
  defaultProjectId: string | null;
  rpc: TaskFormRpc;
  onCreated: () => void;
}) {
  const [executionMode,setMode]=useState<Mode | "">("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [projectId, setProjectId] = useState("");
  const [bdId, setBdId] = useState("");
  const [priority, setPriority] = useState<TaskPriority>("P2");
  const [verify, setVerify] = useState("");
  const [baseBranch, setBaseBranch] = useState("");
  const [pending, setPending] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  useEffect(() => {
    if (projectId !== "") return;
    const next = defaultProjectId ?? projects[0]?.id ?? "";
    if (next !== "") setProjectId(next);
  }, [projectId, defaultProjectId, projects]);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (title.trim() === "" || projectId === "" || pending) return;
    setPending(true);
    setLocalError(null);
    try {
      const verifyCommands = verify
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
      await rpc.call("ship_tasks_create", {
        ...(!executionMode?{}:{executionMode}),
        title: title.trim(),
        projectId,
        priority,
        ...(description.trim() !== ""
          ? { description: description.trim() }
          : {}),
        ...(bdId.trim() !== "" ? { bdId: bdId.trim() } : {}),
        ...(verifyCommands.length > 0 ? { verifyCommands } : {}),
        ...(baseBranch.trim() !== "" ? { baseBranch: baseBranch.trim() } : {}),
      });
      setTitle("");
      setDescription("");
      setBdId("");
      setVerify("");
      setBaseBranch("");
      onCreated();
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <RoutePicker mode={executionMode} setMode={setMode} message={executionMode
        ? "Задача сохранит выбранный режим. Допуск проверяется при запуске. Интерактивный Solo доступен в форме нового запуска."
        : "Режим по умолчанию учитывает настройки Ship и политику проекта."}/>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block text-xs text-muted-foreground sm:col-span-2">
          Название
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Что нужно сделать"
          />
        </label>
        <label className="block text-xs text-muted-foreground">
          Проект
          <select
            aria-label="Проект задачи"
            className={SELECT_CLASS}
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          >
            {projects.length === 0 ? (
              <option value="">— нет проектов —</option>
            ) : null}
            {projects.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-muted-foreground">
          Приоритет
          <select
            aria-label="Приоритет задачи"
            className={SELECT_CLASS}
            value={priority}
            onChange={(event) =>
              setPriority(event.target.value as TaskPriority)
            }
          >
            {TASK_PRIORITIES.map((candidate) => (
              <option key={candidate} value={candidate}>
                {candidate}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-muted-foreground">
          Задача в BD (необязательно)
          <Input
            value={bdId}
            onChange={(event) => setBdId(event.target.value)}
            placeholder="bd-123"
          />
        </label>
        <label className="block text-xs text-muted-foreground">
          Базовая ветка (пусто — текущая)
          <Input
            value={baseBranch}
            onChange={(event) => setBaseBranch(event.target.value)}
            placeholder="main"
          />
        </label>
        <label className="block text-xs text-muted-foreground sm:col-span-2">
          Описание / текст задачи для Ship
          <textarea
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={3}
            className={TEXTAREA_CLASS}
          />
        </label>
        <label className="block text-xs text-muted-foreground sm:col-span-2">
          Команды Verify (по одной в строке)
          <textarea
            value={verify}
            onChange={(event) => setVerify(event.target.value)}
            rows={2}
            spellCheck={false}
            className={`${TEXTAREA_CLASS} font-mono text-xs`}
          />
        </label>
      </div>
      {localError !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {localError}
        </p>
      ) : null}
      <Button
        type="submit"
        className="w-full max-md:pointer-coarse:min-h-10 sm:w-auto"
        disabled={pending || title.trim() === "" || projectId === ""}
      >
        <Icon name="Plus" className="size-4" />
        Создать задачу
      </Button>
    </form>
  );
}

function TasksPage() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [query, setQuery] = useState("");

  const report = useCallback((cause: unknown) => {
    setNotice(null);
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);
  const refetch = useCallback(() => {
    rpc.call("ship_projects").then(
      (result) => setProjects(result.projects),
      report,
    );
    rpc.call("ship_tasks_list", {}).then((result) => {
      setTasks(result.tasks);
      setError(null);
    }, report);
  }, [rpc, report]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime(CHANGED, refetch);

  const act = useCallback(
    (key: string, run: () => Promise<unknown>) => {
      if (busy !== null) return;
      setBusy(key);
      setError(null);
      setNotice(null);
      run()
        .then(() => refetch(), report)
        .finally(() => setBusy(null));
    },
    [busy, refetch, report],
  );

  const importBdFor = (projectId: string) => {
    if (projectId === "" || projectId === "all") return;
    act(`import:${projectId}`, async () => {
      const result = await rpc.call("ship_tasks_import_bd", {
        projectId,
      });
      setNotice(
        `Импортировано из BD: ${result.imported} · уже были в списке: ${result.skipped}`,
      );
    });
  };
  const queueTask = (task: TaskView) =>
    act(`queue:${task.id}`, () =>
      rpc.call("ship_tasks_queue", { taskId: task.id }),
    );
  const unqueueTask = (task: TaskView) =>
    act(`unqueue:${task.id}`, () =>
      rpc.call("ship_tasks_unqueue", { taskId: task.id }),
    );
  const startTask = (task: TaskView) =>
    act(`start:${task.id}`, () =>
      rpc.call("ship_tasks_start", { taskId: task.id }),
    );
  const createBd = (task: TaskView) =>
    act(`bd:${task.id}`, async () => {
      const result = await rpc.call("ship_tasks_bd_create", {
        taskId: task.id,
      });
      setNotice(`Создана задача BD ${result.bdId} для «${task.title}»`);
    });
  const deleteTask = (task: TaskView) =>
    act(`delete:${task.id}`, () =>
      rpc.call("ship_tasks_delete", { taskId: task.id }),
    );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((task) => {
      if (projectFilter !== "all" && task.projectId !== projectFilter)
        return false;
      if (statusFilter !== "all" && task.status !== statusFilter) return false;
      if (
        q !== "" &&
        !task.title.toLowerCase().includes(q) &&
        !task.description.toLowerCase().includes(q)
      )
        return false;
      return true;
    });
  }, [tasks, projectFilter, statusFilter, query]);

  const projectGroups = useMemo(() => {
    const map = new Map<
      string,
      { id: string; name: string; tasks: TaskView[] }
    >();
    for (const project of projects) {
      map.set(project.id, { id: project.id, name: project.name, tasks: [] });
    }
    for (const task of filtered) {
      const group = map.get(task.projectId) ?? {
        id: task.projectId,
        name: task.projectName ?? task.projectId,
        tasks: [],
      };
      group.tasks.push(task);
      map.set(task.projectId, group);
    }
    return [...map.values()].sort(
      (a, b) =>
        b.tasks.length - a.tasks.length ||
        a.name.localeCompare(b.name, "ru"),
    );
  }, [projects, filtered]);
  const hasTaskFilter = statusFilter !== "all" || query.trim() !== "";
  const renderTaskList = (items: TaskView[]) => (
    <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
      {items.map((task) => {
        const isActive =
          task.status === "running" || task.status === "waiting_gate";
        const canQueue = ["backlog", "failed", "stopped"].includes(
          task.status,
        );
        const canStart = ["backlog", "queued", "failed", "stopped"].includes(
          task.status,
        );
        return (
          <li
            key={task.id}
            className="flex min-w-0 flex-col gap-2 px-3 py-3 text-sm md:flex-row md:flex-wrap md:items-center md:gap-2 md:py-2.5"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2 md:min-w-56">
              <span className="mt-0.5 shrink-0">
                <PriorityBadge priority={task.priority} />
              </span>
              <span className="min-w-0 flex-1">
                <span className={`block font-medium leading-snug ${ANYWHERE_CLASS}`}>
                  {task.title}
                </span>
                <span className={`mt-0.5 block text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
                  {task.projectName ?? task.projectId}
                  {task.bdId ? ` · BD ${task.bdId}` : " · нет в BD"}
                  {task.error ? ` · ${task.error}` : ""}
                </span>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground">
                {task.executionMode ? labels[task.executionMode] : "Ship"}
              </span>
              <TaskStatusBadge status={task.status} />
            </div>
            <span className="flex flex-wrap gap-1.5">
              {canQueue ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => queueTask(task)}
                >
                  В очередь
                </Button>
              ) : null}
              {task.status === "queued" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => unqueueTask(task)}
                >
                  Снять
                </Button>
              ) : null}
              {canStart ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() => startTask(task)}
                >
                  Запустить
                </Button>
              ) : null}
              {task.bdId === null ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => createBd(task)}
                >
                  Создать в BD
                </Button>
              ) : null}
              {task.rootThreadId ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => navigate.toThread(task.rootThreadId!)}
                >
                  Открыть запуск
                </Button>
              ) : null}
              {!isActive ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => deleteTask(task)}
                >
                  Удалить
                </Button>
              ) : null}
            </span>
          </li>
        );
      })}
    </ul>
  );

  return (
    <div className={PAGE_SHELL_CLASS}>
      <div className={PAGE_CONTAINER_CLASS}>
        <ShipNav active="tasks" />
        <p className={`text-sm text-muted-foreground ${ANYWHERE_CLASS}`}>
          Доска задач по проектам: при «Все проекты» задачи сгруппированы по
          проектам; создавайте вручную или импортируйте открытые из BD, ставьте
          в очередь — дирижёр запустит их, пока есть слоты и память (лимит и
          пауза — на Пульте).
        </p>
        {error !== null ? (
          <p role="alert" className={`rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive ${ANYWHERE_CLASS}`}>
            {error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className={`rounded-md border border-emerald-500/40 bg-emerald-500/5 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-400 ${ANYWHERE_CLASS}`}>
            {notice}
          </p>
        ) : null}
        <div className="grid min-w-0 grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          <select
            aria-label="Фильтр проекта"
            className={`${SELECT_CLASS} sm:w-auto sm:max-w-xs`}
            value={projectFilter}
            onChange={(event) => setProjectFilter(event.target.value)}
          >
            <option value="all">Все проекты</option>
            {projects.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Фильтр статуса"
            className={`${SELECT_CLASS} sm:w-auto`}
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value)}
          >
            <option value="all">Все статусы</option>
            {TASK_STATUSES.map((status) => (
              <option key={status} value={status}>
                {TASK_STATUS_LABELS[status]}
              </option>
            ))}
          </select>
          <div className="col-span-2 min-w-0 sm:min-w-48 sm:flex-1">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Поиск по названию и описанию…"
              aria-label="Поиск задач"
            />
          </div>
          {projectFilter !== "all" ? (
            <Button
              size="sm"
              className={`${WRAP_BUTTON_CLASS} col-span-2 w-full justify-center text-center sm:w-auto`}
              variant="outline"
              disabled={busy !== null}
              onClick={() => importBdFor(projectFilter)}
            >
              <Icon name="Download" className="size-4 shrink-0" />
              <span>Импортировать открытые из BD</span>
            </Button>
          ) : null}
        </div>
        {projectFilter === "all" ? (
          <p className="text-xs text-muted-foreground">
            Проектов: {projects.length} · с задачами:{" "}
            {projectGroups.filter((group) => group.tasks.length > 0).length}.
            Импорт из BD — кнопкой в карточке нужного проекта.
          </p>
        ) : null}
        <Card title="Новая задача">
          {projects.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Нет проектов для задач — проверьте настройки проекта Ship.
            </p>
          ) : (
            <TaskForm
              projects={projects}
              defaultProjectId={projectFilter === "all" ? null : projectFilter}
              rpc={rpc}
              onCreated={refetch}
            />
          )}
        </Card>
        {projectFilter === "all" && !hasTaskFilter ? (
          <div className="space-y-4">
            {projectGroups.map((group) => (
              <Card
                key={group.id}
                title={
                  <span>
                    {group.name}{" "}
                    <span className="font-normal text-muted-foreground">
                      · {group.tasks.length} задач
                    </span>
                  </span>
                }
                right={
                  <span className="flex flex-wrap items-center gap-1.5">
                    <a
                      href={`/plugins/ship/tasks`}
                      className="text-xs text-muted-foreground underline-offset-2 hover:underline"
                      onClick={(event) => {
                        event.preventDefault();
                        setProjectFilter(group.id);
                      }}
                    >
                      Только этот проект
                    </a>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy !== null}
                      onClick={() => importBdFor(group.id)}
                    >
                      <Icon name="Download" className="size-4" />
                      Из BD
                    </Button>
                  </span>
                }
              >
                {group.tasks.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    Задач пока нет — импортируйте открытые из BD этого проекта.
                  </p>
                ) : (
                  renderTaskList(group.tasks)
                )}
              </Card>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            Задач нет. Создайте вручную или импортируйте открытые из BD.
          </div>
        ) : (
          renderTaskList(filtered)
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Пульт Ship

function cleanRunTitle(title: string, slug: string): string {
  const lines = title
    .split(/\r?\n/u)
    .map((line) => line.replace(/^#+\s*/u, "").trim())
    .filter((line) => line.length > 0);
  const first =
    lines.find((line) => !/^Приоритет\b/iu.test(line)) ?? lines[0] ?? slug;
  return first.length > 110 ? `${first.slice(0, 107)}…` : first;
}

function relativeTime(ts: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 60) return "только что";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} мин назад`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} ч назад`;
  return `${Math.round(hours / 24)} дн назад`;
}

const GATE_LABELS: Record<string, string> = {
  design: "Утверждение дизайна",
  plan_impasse: "Разбор техплана",
  part_impasse: "Разбор части",
  final_review_changes: "Итоговое ревью с замечаниями",
  final_verify_failed: "Финальная проверка не прошла",
  failure: "Сбой роли",
  question: "Вопрос команды",
  advice_question: "Вопрос советника",
};

const CHIP_PURPOSES: Record<string, string> = {
  design: "дизайн",
  plan: "планировщик",
  plan_review: "ревью плана",
  writer: "исполнитель",
  part_review: "ревью части",
  final_review: "итоговое ревью",
  advice: "советник",
};

function chipSummary(chip: { purpose: string; partId: string | null; status: string }): string {
  const label = CHIP_PURPOSES[chip.purpose] ?? chip.purpose;
  return `${label}${chip.partId ? ` ${chip.partId}` : ""}${chip.status === "paused" ? " (пауза)" : ""}`;
}

function runStatusMeta(
  run: RunView,
  systemPaused: boolean,
): {
  label: string;
  tone: "blue" | "amber" | "red" | "green" | "muted";
  detail: string;
} {
  if (systemPaused) {
    return {
      label: "Пауза Ship",
      tone: "amber",
      detail: "Работа приостановлена. Нажмите «Продолжить Ship» — потоки вернутся к работе с того же места.",
    };
  }
  const pending = run.gates.find((gate) => gate.status === "pending");
  if (pending) {
    return {
      label: "Нужно ваше решение",
      tone: "amber",
      detail: `Гейт «${GATE_LABELS[pending.kind] ?? pending.kind}» (${pending.kind}) — форма решения ниже.`,
    };
  }
  if (run.stage === "done") {
    return { label: "Готово", tone: "green", detail: run.summary ?? "Запуск завершён." };
  }
  if (run.stage === "stopped") {
    return { label: "Остановлено", tone: "muted", detail: run.error ?? "Запуск остановлен." };
  }
  if (run.error) {
    return { label: "Ошибка запуска", tone: "red", detail: run.error };
  }
  if (run.waitReason) {
    return {
      label: run.waitReason,
      tone: "amber",
      detail: `Этап: ${STAGE_LABELS[run.stage] ?? run.stage}.`,
    };
  }
  return {
    label: STAGE_LABELS[run.stage] ?? run.stage,
    tone: "blue",
    detail: "Работа идёт, вмешательство не требуется.",
  };
}

function toneChip(tone: "blue" | "amber" | "red" | "green" | "muted"): string {
  if (tone === "green") return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400";
  if (tone === "amber") return "bg-amber-500/20 text-amber-700 dark:text-amber-400";
  if (tone === "red") return "bg-destructive/15 text-destructive";
  if (tone === "muted") return "bg-muted text-muted-foreground";
  return "bg-blue-500/15 text-blue-700 dark:text-blue-400";
}

function toneDot(tone: "blue" | "amber" | "red" | "green" | "muted"): string {
  if (tone === "green") return "bg-emerald-500";
  if (tone === "amber") return "bg-amber-500";
  if (tone === "red") return "bg-destructive";
  if (tone === "muted") return "bg-muted-foreground/50";
  return "bg-blue-500";
}

function partChipClass(status: string): string {
  if (status === "integrated") return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400";
  if (status === "blocked") return "bg-amber-500/20 text-amber-700 dark:text-amber-400";
  if (status === "pending") return "bg-muted text-muted-foreground";
  return "bg-blue-500/12 text-blue-700 dark:text-blue-400";
}

const PART_STATUS_LABELS: Record<string, string> = {
  pending: "ожидает",
  writing: "в работе",
  verifying: "проверка",
  reviewing: "ревью",
  integrated: "готова",
  blocked: "блокер",
};

function roadmapPartStatus(
  part: RunView["parts"][number],
  chips: RunView["chips"],
): string {
  if (part.status === "writing") return partActivity(part, chips).label;
  return PART_STATUS_LABELS[part.status] ?? part.status;
}

function RunRoadmap({ run }: { run: RunView }) {
  const activeChips = run.chips.filter((chip) =>
    ["running", "spawning", "paused"].includes(chip.status),
  );
  const pendingGate = run.gates.find((gate) => gate.status === "pending");
  const steps = roadmapSteps(run.stage, {
    hasParts: run.parts.length > 0,
    ...(pendingGate ? { gateKind: pendingGate.kind } : {}),
  });
  const waves = partWaves(run.parts);
  const total = run.parts.length;
  const integrated = run.parts.filter(
    (part) => part.status === "integrated",
  ).length;
  const progress = total > 0 ? Math.round((integrated / total) * 100) : 0;
  const activeParts = run.parts.filter((part) =>
    ["writing", "verifying", "reviewing", "blocked"].includes(part.status),
  );
  const ahead = run.parts
    .filter((part) => part.status === "pending")
    .map((part) => part.id);
  const current =
    pendingGate !== undefined
      ? `Ждёт решения: ${GATE_LABELS[pendingGate.kind] ?? pendingGate.kind}`
      : activeParts.length > 0
        ? activeParts
            .map(
              (part) =>
                `${part.id}: ${roadmapPartStatus(part, activeChips)}`,
            )
            .join(" · ")
        : run.waitReason ?? STAGE_LABELS[run.stage] ?? run.stage;
  return (
    <article className="min-w-0 overflow-hidden rounded-xl border border-border bg-card p-3.5 shadow-sm sm:p-4">
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            Роудмап
          </div>
          <h3 className={`mt-0.5 text-sm font-semibold leading-snug ${ANYWHERE_CLASS}`}>
            {run.route ? labels[run.route.mode] + " · " : ""}
            {cleanRunTitle(run.title, run.slug)}
          </h3>
        </div>
        <span
          className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${
            total > 0 && integrated === total
              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
              : "bg-blue-500/15 text-blue-700 dark:text-blue-400"
          }`}
        >
          <span className="sm:hidden">{progress}%</span>
          <span className="hidden sm:inline">
            {integrated} / {total} частей · {progress}%
          </span>
        </span>
      </header>
      <div className="mt-3 grid grid-cols-5 gap-1.5 sm:gap-2">
        {steps.map((step) => (
          <div key={step.id} className="min-w-0">
            <div
              className={`h-1.5 rounded-full ${
                step.state === "done"
                  ? "bg-emerald-500"
                  : step.state === "current"
                    ? pendingGate !== undefined
                      ? "bg-amber-500"
                      : "bg-blue-500"
                    : "bg-muted"
              }`}
            />
            <div
              className={`mt-1 text-[10px] font-medium leading-tight ${
                step.state === "done"
                  ? "text-emerald-700 dark:text-emerald-400"
                  : step.state === "current"
                    ? pendingGate !== undefined
                      ? "text-amber-700 dark:text-amber-400"
                      : "text-foreground"
                    : "text-muted-foreground"
              }`}
            >
              {step.label}
            </div>
          </div>
        ))}
      </div>
      <details className="group mt-2 min-w-0">
        <summary className="flex min-h-10 cursor-pointer list-none items-center justify-between gap-2 rounded-lg border border-border bg-background/50 px-2.5 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent max-md:pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
          <span className="min-w-0">Сейчас и карта частей{total > 0 ? ` (${total})` : ""}</span>
          <span
            aria-hidden="true"
            className="shrink-0 transition-transform group-open:rotate-90"
          >
            ▸
          </span>
        </summary>
        <div className="mt-2 min-w-0 space-y-2">
          <div className="flex flex-wrap gap-x-2 gap-y-0.5 font-mono text-[10px] text-muted-foreground">
            <span className="break-all">{run.id}</span>
            <span className="break-all">{run.slug}</span>
          </div>
      <p className={`mt-2 text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
        <span className="font-medium text-foreground">Сейчас:</span> {current}
        {ahead.length > 0 ? (
          <>
            {" "}
            · <span className="font-medium text-foreground">Впереди:</span>{" "}
            {ahead.join(", ")}
          </>
        ) : null}
      </p>
      {total === 0 ? (
        <p className="mt-3 rounded-lg border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
          Карта частей появится после техплана.
        </p>
      ) : (
        <div className="mt-3 space-y-2">
          {waves.map((wave, index) => (
            <div
              key={index}
              className="grid min-w-0 gap-1.5 sm:grid-cols-[64px_minmax(0,1fr)]"
            >
              <div className="pt-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                Этап {index + 1}
              </div>
              <div className="grid min-w-0 gap-1.5 md:grid-cols-2">
                {wave.map((part) => {
                  const statusLabel = roadmapPartStatus(part, activeChips);
                  const findings = part.findings?.length ?? 0;
                  return (
                    <div
                      key={part.id}
                      className={`min-w-0 rounded-lg border px-2.5 py-2 ${
                        part.status === "integrated"
                          ? "border-emerald-500/25 bg-emerald-500/[0.04]"
                          : part.status === "blocked"
                            ? "border-amber-500/40 bg-amber-500/[0.05]"
                            : part.status === "pending"
                              ? "border-border bg-background/40"
                              : "border-blue-500/30 bg-blue-500/[0.04]"
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${partChipClass(
                            part.status,
                          )}`}
                        >
                          {statusLabel}
                        </span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {part.id}
                        </span>
                        {part.attempts > 0 ? (
                          <span className="text-[10px] text-muted-foreground">
                            · попыток {part.attempts}
                          </span>
                        ) : null}
                      </div>
                      <div className={`mt-1 text-xs font-medium leading-snug ${ANYWHERE_CLASS}`}>
                        {part.title}
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
                        <span>
                          {part.dependsOn.length > 0
                            ? `← ${part.dependsOn.join(", ")}`
                            : "стартовая часть"}
                        </span>
                        {part.status === "blocked" && findings > 0 ? (
                          <span>· {findings} зам.</span>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
        </div>
      </details>
    </article>
  );
}

function PultPage() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [pult, setPult] = useState<PultState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const report = useCallback((cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);
  const refetch = useCallback(() => {
    rpc.call("ship_pult_state").then((result) => {
      setPult(result);
      setError(null);
    }, report);
  }, [rpc, report]);
  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime(CHANGED, refetch);

  const act = useCallback(
    (key: string, run: () => Promise<unknown>) => {
      if (busy !== null) return;
      setBusy(key);
      setError(null);
      run()
        .then(() => refetch(), report)
        .finally(() => setBusy(null));
    },
    [busy, refetch, report],
  );

  const setQueuePaused = (paused: boolean) =>
    act("queuePaused", () => rpc.call("ship_pult_set", { queuePaused: paused }));
  const setLimit = (limit: number) =>
    act("maxActiveRuns", () => rpc.call("ship_pult_set", { maxActiveRuns: limit }));
  const stopRun = (runId: string) =>
    act(`stop:${runId}`, () => rpc.call("ship_stop", { runId }));
  const startTask = (task: TaskView) =>
    act(`start:${task.id}`, () =>
      rpc.call("ship_tasks_start", { taskId: task.id }),
    );
  const unqueueTask = (task: TaskView) =>
    act(`unqueue:${task.id}`, () =>
      rpc.call("ship_tasks_unqueue", { taskId: task.id }),
    );
  const freeSpace = () => {
    if (busy !== null) return;
    setBusy("freeSpace");
    setError(null);
    setNotice(null);
    rpc
      .call("ship_free_space")
      .then((result) => {
        setNotice(
          `Освобождено ${result.freedMb} МБ: worktrees ${result.worktreesRemoved}, архив ${result.archived}, снято броней ${result.releasedLeases}. Свободно ${result.diskFreeGb === null ? "?" : fmtGb(result.diskFreeGb)}.`,
        );
        refetch();
      }, report)
      .finally(() => setBusy(null));
  };
  const watchdogCheck = () => {
    if (busy !== null) return;
    setBusy("watchdog");
    setError(null);
    rpc
      .call("ship_watchdog_check")
      .then(() => refetch(), report)
      .finally(() => setBusy(null));
  };
  const toggleSystemPause = () => {
    if (busy !== null) return;
    const paused = pult?.systemPaused === true;
    setBusy("systemPause");
    setError(null);
    setNotice(null);
    const run = paused
      ? rpc.call("ship_system_resume")
      : rpc.call("ship_system_pause");
    run
      .then((result) => {
        if ("stoppedChips" in result) {
          setNotice(
            `Ship на паузе: остановлено чипов ${result.stoppedChips}, снято броней памяти ${result.releasedLeases}. Состояние и worktrees сохранены.`,
          );
        } else {
          setNotice(
            "Общая пауза Ship снята: активные потоки и очередь продолжают работу.",
          );
        }
        refetch();
      }, report)
      .finally(() => setBusy(null));
  };

  const queue = pult?.queue ?? null;
  const disk = pult?.disk ?? null;
  const waiting = pult?.waiting ?? [];
  const memory = pult?.memory ?? null;
  const runs = pult?.runs ?? [];
  const activeRuns = runs.filter(
    (run) => !["done", "stopped"].includes(run.stage),
  );
  const recentRuns = runs
    .filter((run) => ["done", "stopped"].includes(run.stage))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 6);
  const queuedTasks = (pult?.tasks ?? []).filter(
    (task) => task.status === "queued",
  );
  const gatePairs = activeRuns.flatMap((run) =>
    run.gates
      .filter((gate) => gate.status === "pending")
      .map((gate) => ({ run, gate })),
  );
  const systemWaiting = waiting.filter((item) => item.kind !== "run");
  const projectNameByRun = useMemo(() => {
    const map = new Map<string, string>();
    for (const task of pult?.tasks ?? []) {
      if (task.runId && task.projectName && !map.has(task.runId)) {
        map.set(task.runId, task.projectName);
      }
    }
    return map;
  }, [pult]);
  const watchdog = pult?.watchdog ?? null;
  const watchdogTone =
    watchdog === null
      ? "muted"
      : watchdog.outcome === "ok" || watchdog.outcome === "idle"
        ? "green"
        : watchdog.outcome === "error"
          ? "red"
          : "amber";
  const watchdogLabel =
    watchdog === null
      ? "ещё не проверял"
      : watchdog.outcome === "idle"
        ? "нет работы"
        : watchdog.outcome === "ok"
          ? "всё идёт"
          : watchdog.outcome === "attention"
            ? "нужно внимание"
            : watchdog.outcome === "stuck"
              ? "застой"
              : watchdog.outcome === "disabled"
                ? "выключен"
                : "ошибка сторожа";

  return (
    <div className={`${PAGE_SHELL_CLASS} bg-gradient-to-b from-muted/40 via-background to-background`}>
      <div className="mx-auto box-border w-full min-w-0 max-w-5xl space-y-4 px-3 pb-10 pt-3 sm:space-y-5 sm:px-4 md:px-6 md:pt-4">
        <ShipNav active="pult" />
        {error !== null ? (
          <p
            role="alert"
            className={`rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive ${ANYWHERE_CLASS}`}
          >
            {error}
          </p>
        ) : null}
        {notice !== null ? (
          <p className={`rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400 ${ANYWHERE_CLASS}`}>
            {notice}
          </p>
        ) : null}
        {pult === null ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
            Загрузка пульта…
          </div>
        ) : (
          <>
            {/* Шапка: состояние, пауза, ключевые цифры */}
            <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-sm">
              <div className="relative px-4 py-4 sm:px-5 sm:py-5 md:px-6">
                <div className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-r from-blue-500/10 via-cyan-500/5 to-transparent" />
                <div className="relative flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.22em] text-muted-foreground">
                      Ship · операторский пульт
                    </div>
                    <h1 className="mt-1 text-xl font-semibold tracking-tight sm:text-2xl md:text-3xl">
                      Пульт запусков
                    </h1>
                    <p className={`mt-1 max-w-xl text-sm text-muted-foreground ${ANYWHERE_CLASS}`}>
                      Что идёт, что ждёт вашего решения и хватает ли машине
                      ресурсов — в одном месте. Пауза Ship останавливает всех
                      агентов перед выключением компьютера.
                    </p>
                  </div>
                  <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:shrink-0">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${toneChip(
                        pult.systemPaused
                          ? "amber"
                          : activeRuns.length > 0
                            ? "green"
                            : "muted",
                      )}`}
                    >
                      <span
                        className={`size-1.5 shrink-0 rounded-full ${toneDot(
                          pult.systemPaused
                            ? "amber"
                            : activeRuns.length > 0
                              ? "green"
                              : "muted",
                        )}`}
                      />
                      {pult.systemPaused
                        ? "На паузе"
                        : activeRuns.length > 0
                          ? "В работе"
                          : "Простой"}
                    </span>
                    <Button
                      size="sm"
                      className="max-md:pointer-coarse:min-h-9"
                      variant={pult.systemPaused ? "default" : "outline"}
                      disabled={busy !== null}
                      onClick={toggleSystemPause}
                    >
                      {busy === "systemPause"
                        ? "Останавливаю…"
                        : pult.systemPaused
                          ? "Продолжить Ship"
                          : "Пауза Ship"}
                    </Button>
                  </div>
                </div>
                <div className="relative mt-4 grid min-w-0 grid-cols-2 gap-2 sm:mt-5 sm:grid-cols-4">
                  <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-background/70 px-3 py-2.5">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                      Активные
                    </div>
                    <div className="mt-0.5 text-xl font-semibold tabular-nums">
                      {activeRuns.length}
                      <span className="text-sm font-normal text-muted-foreground">
                        {" "}
                        / {queue?.maxActiveRuns ?? "—"}
                      </span>
                    </div>
                    <div className={`text-[11px] leading-snug text-muted-foreground ${ANYWHERE_CLASS}`}>
                      {gatePairs.length > 0
                        ? `${gatePairs.length} ждут решения`
                        : "всё штатно"}
                    </div>
                  </div>
                  <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-background/70 px-3 py-2.5">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                      Очередь
                    </div>
                    <div className="mt-0.5 text-xl font-semibold tabular-nums">
                      {queuedTasks.length}
                    </div>
                    <div className={`text-[11px] leading-snug text-muted-foreground ${ANYWHERE_CLASS}`}>
                      {queue?.paused
                        ? "очередь на паузе"
                        : queuedTasks.length > 0
                          ? queue?.waitReason ?? "ожидает слота"
                          : "пусто"}
                    </div>
                  </div>
                  <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-background/70 px-3 py-2.5">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                      Память
                    </div>
                    <div className="mt-0.5 text-xl font-semibold tabular-nums">
                      {fmtGb(memory?.availableGb)}
                    </div>
                    <div className={`text-[11px] leading-snug text-muted-foreground ${ANYWHERE_CLASS}`}>
                      свободно · бронь {fmtGb(memory?.bookedGb)}
                    </div>
                  </div>
                  <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-background/70 px-3 py-2.5">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                      Диск
                    </div>
                    <div
                      className={`mt-0.5 text-xl font-semibold tabular-nums ${
                        disk && !disk.ok
                          ? "text-amber-700 dark:text-amber-400"
                          : ""
                      }`}
                    >
                      {disk?.freeGb === null || disk?.freeGb === undefined
                        ? "—"
                        : `${Math.round(disk.freeGb * 10) / 10} ГБ`}
                    </div>
                    <div className={`text-[11px] leading-snug text-muted-foreground ${ANYWHERE_CLASS}`}>
                      {disk?.ok === false
                        ? `нужно ≥ ${disk.minFreeGb} ГиБ`
                        : `порог ${disk?.minFreeGb ?? 15} ГиБ`}
                    </div>
                  </div>
                </div>
                {pult.systemPaused ? (
                  <div className={`relative mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 ${ANYWHERE_CLASS}`}>
                    <span className="font-semibold">Ship на общей паузе.</span>
                    <span>
                      Активные ходы остановлены, бронь памяти снята; состояние и
                      worktrees сохранены. После включения компьютера нажмите
                      «Продолжить Ship».
                    </span>
                  </div>
                ) : null}
              </div>
            </section>

            {/* Требует решения владельца */}
            {gatePairs.length > 0 ? (
              <section className="min-w-0 overflow-hidden rounded-xl border border-amber-500/40 bg-amber-500/[0.04] p-3 sm:p-4 md:p-5">
                <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold uppercase tracking-[0.18em] text-amber-700 dark:text-amber-400">
                      Требует вашего решения
                    </div>
                    <h2 className="mt-0.5 text-lg font-semibold tracking-tight">
                      {gatePairs.length === 1
                        ? "Один запуск ждёт ответа"
                        : `${gatePairs.length} запуска ждут ответа`}
                    </h2>
                  </div>
                  <a
                    href="/plugins/agent-board/operations"
                    className="shrink-0 text-xs text-muted-foreground underline-offset-2 hover:underline"
                  >
                    Agent Board →
                  </a>
                </div>
                <div className="space-y-3">
                  {gatePairs.map(({ run, gate }) => (
                    <div key={gate.id} className="min-w-0">
                      <div className={`mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
                        <span className="font-medium text-foreground">
                          {run.route?labels[run.route.mode]+" · ":""}{cleanRunTitle(run.title, run.slug)}
                        </span>
                        <span className="break-all font-mono text-[10px]">{run.slug}</span>
                      </div>
                      <GateCard
                        gate={gate}
                        runId={run.id}
                        assignments={run.assignments}
                        rpc={rpc}
                        report={report}
                        refetch={refetch}
                      />
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {/* Роудмап по карте частей */}
            {activeRuns.length > 0 ? (
              <section className="min-w-0 space-y-2.5">
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
                    Карта и роудмап
                  </div>
                  <h2 className="mt-0.5 text-lg font-semibold tracking-tight">
                    Роудмап по карте частей
                  </h2>
                  <p className={`text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
                    Этапы запуска, зависимости частей и что уже принято — видно,
                    где мы и что осталось.
                  </p>
                </div>
                <div className="space-y-2.5">
                  {activeRuns.map((run) => (
                    <RunRoadmap key={run.id} run={run} />
                  ))}
                </div>
              </section>
            ) : null}

            {/* Активные запуски */}
            <section className="min-w-0 space-y-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
                    Сейчас в работе
                  </div>
                  <h2 className="mt-0.5 text-lg font-semibold tracking-tight">
                    Активные запуски{" "}
                    <span className="font-normal text-muted-foreground">
                      ({activeRuns.length})
                    </span>
                  </h2>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <a
                    href="/plugins/agent-graph/graph"
                    className={`${LINK_PILL_CLASS} bg-card`}
                    title="Открыть Agent Graph"
                  >
                    Граф агентов
                  </a>
                  <a
                    href="/plugins/agent-board/operations"
                    className={`${LINK_PILL_CLASS} bg-card`}
                    title="Открыть Agent Board"
                  >
                    Agent Board
                  </a>
                </div>
              </div>
              {activeRuns.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-card px-4 py-8 text-center">
                  <p className="text-sm font-medium">Активных запусков нет</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Запустите задачу на странице Ship или поставьте её в
                    очередь — здесь появится её статус и прогресс.
                  </p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {activeRuns.map((run) => {
                    const status = runStatusMeta(run, pult.systemPaused);
                    const projectName = projectNameByRun.get(run.id);
                    const totalParts = run.parts.length;
                    const integratedParts = run.parts.filter(
                      (part) => part.status === "integrated",
                    ).length;
                    const activeChips = run.chips.filter((chip) =>
                      ["running", "spawning", "paused"].includes(chip.status),
                    );
                    const progress =
                      totalParts > 0
                        ? Math.round((integratedParts / totalParts) * 100)
                        : 0;
                    return (
                      <article
                        key={run.id}
                        className={`min-w-0 overflow-hidden rounded-xl border bg-card p-3.5 shadow-sm sm:p-4 ${
                          status.tone === "amber"
                            ? "border-amber-500/35"
                            : status.tone === "red"
                              ? "border-destructive/35"
                              : "border-border"
                        }`}
                      >
                        <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-3">
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span
                                className={`inline-flex max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ${toneChip(status.tone)}`}
                              >
                                <span
                                  className={`size-1.5 shrink-0 rounded-full ${toneDot(status.tone)}`}
                                />
                                <span className="break-words">{status.label}</span>
                              </span>
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {run.stage}
                              </span>
                              {projectName ? (
                                <span className="text-[11px] text-muted-foreground">
                                  · {projectName}
                                </span>
                              ) : null}
                              <span className="text-[11px] text-muted-foreground">
                                · {relativeTime(run.updatedAt)}
                              </span>
                            </div>
                            <h3 className={`text-[15px] font-semibold leading-snug ${ANYWHERE_CLASS}`}>
                              {run.route?labels[run.route.mode]+" · ":""}{cleanRunTitle(run.title, run.slug)}
                            </h3>
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                              <span className="break-all">{run.id}</span>
                              <span className="break-all">{run.slug}</span>
                            </div>
                            <p className={`text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
                              {status.detail}
                            </p>
                          </div>
                          <div className="flex w-full shrink-0 flex-wrap items-center gap-1.5 sm:w-auto">
                            {run.rootThreadId ? (
                              <Button
                                size="sm"
                                className="max-md:pointer-coarse:min-h-9"
                                variant="outline"
                                onClick={() =>
                                  navigate.toThread(run.rootThreadId!)
                                }
                              >
                                Поток команды
                              </Button>
                            ) : null}
                            <Button
                              size="sm"
                              className="max-md:pointer-coarse:min-h-9"
                              variant="ghost"
                              disabled={busy !== null}
                              onClick={() => stopRun(run.id)}
                            >
                              Остановить
                            </Button>
                          </div>
                        </div>
                        {activeChips.filter(c=>c.threadId).map(c=><div key={c.id} className={`mt-2 flex flex-wrap items-center gap-2 text-xs ${ANYWHERE_CLASS}`}>
                          <span className="font-mono text-[11px] text-muted-foreground">{c.partId??c.role} · {CHIP_PURPOSES[c.purpose] ?? c.purpose}</span><ChipSpeed id={c.id} live={c.status==="running"}/>
                        </div>)}
                        {totalParts > 0 ? (
                          <div className="mt-4 space-y-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                              <span className={ANYWHERE_CLASS}>
                                Части: {integratedParts} из {totalParts} принято
                                {activeChips.length > 0
                                  ? ` · в работе: ${activeChips
                                      .map(chipSummary)
                                      .join(", ")}`
                                  : ""}
                              </span>
                              <span className="shrink-0 font-mono">{progress}%</span>
                            </div>
                            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                              <div
                                className="h-full rounded-full bg-blue-500 transition-all"
                                style={{ width: `${progress}%` }}
                              />
                            </div>
                            <div className="flex flex-wrap gap-1 pt-1">
                              {run.parts.map((part) => (
                                <span
                                  key={part.id}
                                  title={`${part.id}: ${partActivity(part,activeChips).label}${
                                    part.attempts > 0
                                      ? ` · попыток ${part.attempts}`
                                      : ""
                                  }`}
                                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${partChipClass(
                                    part.status,
                                  )}`}
                                >
                                  {part.id}{part.status==="writing" ? " · "+partActivity(part,activeChips).label : ""}
                                </span>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Системные блокеры (диск, очередь, общая пауза) */}
            {systemWaiting.length > 0 ? (
              <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card p-3.5 sm:p-4">
                <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
                  Что ещё блокирует работу
                </div>
                <ul className="space-y-1.5 text-xs">
                  {systemWaiting.map((item, index) => (
                    <li
                      key={`${item.kind}:${index}`}
                      className="flex min-w-0 items-start gap-2"
                    >
                      <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500" />
                      <span className={ANYWHERE_CLASS}>
                        <span className="font-medium">{item.reason}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <div className="grid min-w-0 gap-4 lg:grid-cols-2">
              {/* Очередь */}
              <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-3 sm:px-4">
                  <div className="min-w-0">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                      Планировщик
                    </div>
                    <h2 className="text-sm font-semibold">Очередь задач</h2>
                  </div>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ${toneChip(
                      queue?.paused ? "amber" : "green",
                    )}`}
                  >
                    <span
                      className={`size-1.5 shrink-0 rounded-full ${toneDot(
                        queue?.paused ? "amber" : "green",
                      )}`}
                    />
                    {queue?.paused ? "На паузе" : "Работает"}
                  </span>
                </header>
                <div className="min-w-0 space-y-3 px-3.5 py-3 sm:px-4">
                  {queue === null ? null : (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          size="sm"
                          className="max-md:pointer-coarse:min-h-9"
                          variant="outline"
                          disabled={busy !== null}
                          onClick={() => setQueuePaused(!queue.paused)}
                        >
                          {queue.paused
                            ? "Возобновить очередь"
                            : "Пауза очереди"}
                        </Button>
                        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          Слотов
                          <select
                            aria-label="Одновременных Ship-запусков"
                            className="w-auto rounded-md border border-border bg-background px-2 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:pointer-coarse:min-h-9 max-md:pointer-coarse:text-base"
                            value={queue.maxActiveRuns}
                            onChange={(event) =>
                              setLimit(Number(event.target.value))
                            }
                          >
                            {[1, 2, 3, 4, 5, 6].map((limit) => (
                              <option key={limit} value={limit}>
                                {limit}
                              </option>
                            ))}
                          </select>
                        </label>
                        <span className="w-full text-xs text-muted-foreground sm:ml-auto sm:w-auto">
                          активно {queue.activeCount} · ждёт{" "}
                          {queue.queuedCount}
                        </span>
                      </div>
                      {queue.waitReason && queue.queuedCount > 0 ? (
                        <p className={`text-xs text-amber-700 dark:text-amber-400 ${ANYWHERE_CLASS}`}>
                          Очередь ждёт: {queue.waitReason}
                        </p>
                      ) : null}
                      {queue.nextTaskTitle ? (
                        <p className={`text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
                          Следующая:{" "}
                          <span className="text-foreground">
                            {queue.nextTaskTitle}
                          </span>
                          {queue.nextReason ? ` — ${queue.nextReason}` : ""}
                        </p>
                      ) : null}
                      {queuedTasks.length === 0 ? (
                        <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                          Очередь пуста — задачи со статусом «В очереди»
                          появятся здесь.
                        </p>
                      ) : (
                        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                          {queuedTasks.map((task) => (
                            <li
                              key={task.id}
                              className="flex min-w-0 flex-col gap-2 px-3 py-2.5 text-sm"
                            >
                              <div className="flex min-w-0 flex-1 items-start gap-2">
                                <span className="mt-0.5 shrink-0">
                                  <PriorityBadge priority={task.priority} />
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className={`block font-medium leading-snug ${ANYWHERE_CLASS}`}>
                                    {task.executionMode?labels[task.executionMode]:"Ship"} · {task.title}
                                  </span>
                                  {task.projectName ? (
                                    <span className={`block text-[11px] text-muted-foreground ${ANYWHERE_CLASS}`}>
                                      {task.projectName}
                                    </span>
                                  ) : null}
                                </span>
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={busy !== null}
                                  onClick={() => startTask(task)}
                                >
                                  Запустить
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busy !== null}
                                  onClick={() => unqueueTask(task)}
                                >
                                  Убрать
                                </Button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                </div>
              </section>

              {/* Ресурсы */}
              <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-3 sm:px-4">
                  <div className="min-w-0">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                      Машина
                    </div>
                    <h2 className="text-sm font-semibold">Память и диск</h2>
                  </div>
                  <Button
                    size="sm"
                    className="shrink-0 max-md:pointer-coarse:min-h-9"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={freeSpace}
                  >
                    {busy === "freeSpace"
                      ? "Освобождаю…"
                      : "Освободить место"}
                  </Button>
                </header>
                <div className="min-w-0 space-y-3 px-3.5 py-3 sm:px-4">
                  {memory === null || !memory.available ? (
                    <p className={`text-xs text-destructive ${ANYWHERE_CLASS}`}>
                      {memory?.error ?? "mac-ram-lease недоступен."}
                    </p>
                  ) : (
                    <>
                      <dl className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-2.5 text-sm sm:grid-cols-4 lg:grid-cols-2">
                        <div className="min-w-0">
                          <dt className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
                            Свободно
                          </dt>
                          <dd className="font-semibold tabular-nums">
                            {fmtGb(memory.availableGb)}
                          </dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
                            В брони
                          </dt>
                          <dd className="font-semibold tabular-nums">
                            {fmtGb(memory.bookedGb)}
                          </dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
                            Бюджет
                          </dt>
                          <dd className="font-semibold tabular-nums">
                            {fmtGb(memory.budgetGb)}
                          </dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
                            Давление
                          </dt>
                          <dd className="font-semibold break-words">
                            {pressureLabel(memory.pressureLevel)}
                          </dd>
                        </div>
                      </dl>
                      {memory.leases.length > 0 ? (
                        <ul className="space-y-1 text-[11px] text-muted-foreground">
                          {memory.leases.map((lease, index) => (
                            <li key={`${lease.holder}:${index}`} className={ANYWHERE_CLASS}>
                              <span className="break-all font-mono text-foreground">
                                {lease.holder}
                              </span>{" "}
                              · {lease.gb} ГБ
                              {lease.note ? ` · ${lease.note}` : ""}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-[11px] text-muted-foreground">
                          Активных броней нет.
                        </p>
                      )}
                    </>
                  )}
                  {disk ? (
                    <div className="rounded-lg border border-border bg-background/60 px-3 py-2 text-xs">
                      <span
                        className={`${ANYWHERE_CLASS} ${
                          disk.ok
                            ? "text-muted-foreground"
                            : "font-medium text-amber-700 dark:text-amber-400"
                        }`}
                      >
                        Диск:{" "}
                        <span className="font-semibold text-foreground">
                          {disk.freeGb === null ? "?" : fmtGb(disk.freeGb)}
                        </span>{" "}
                        свободно · порог {disk.minFreeGb} ГиБ
                        {disk.ok ? "" : " — запуски ждут место"}
                      </span>
                    </div>
                  ) : null}
                </div>
              </section>
            </div>

            <div className="grid min-w-0 gap-4 lg:grid-cols-2">
              {/* Сторож */}
              <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-3 sm:px-4">
                  <div className="min-w-0">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                      Супервайзер
                    </div>
                    <h2 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                      Сторож Ship
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${toneChip(
                          watchdogTone,
                        )}`}
                      >
                        {watchdogLabel}
                      </span>
                    </h2>
                  </div>
                  <Button
                    size="sm"
                    className="shrink-0 max-md:pointer-coarse:min-h-9"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={watchdogCheck}
                  >
                    {busy === "watchdog" ? "Проверяю…" : "Проверить"}
                  </Button>
                </header>
                <div className="min-w-0 space-y-2 px-3.5 py-3 text-sm sm:px-4">
                  {watchdog === null ? (
                    <p className="text-xs text-muted-foreground">
                      Проверок ещё не было — сторож проснётся при активных
                      запусках и коротко сообщит только о важном.
                    </p>
                  ) : (
                    <>
                      <p className={`text-[13px] leading-snug ${ANYWHERE_CLASS}`}>
                        {watchdog.summary}
                      </p>
                      {watchdog.processNote ? (
                        <p className={`rounded-md border border-border bg-background/60 px-2.5 py-2 text-xs text-muted-foreground ${ANYWHERE_CLASS}`}>
                          <span className="font-medium text-foreground">
                            Про процесс:
                          </span>{" "}
                          {watchdog.processNote}
                        </p>
                      ) : null}
                      <div className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground ${ANYWHERE_CLASS}`}>
                        <span>
                          {new Date(watchdog.at).toLocaleString("ru-RU")}
                        </span>
                        {watchdog.durationMs ? (
                          <span>
                            · {Math.round(watchdog.durationMs / 1000)} с
                          </span>
                        ) : null}
                        {watchdog.actionsApplied.length > 0 ? (
                          <span>
                            · действия:{" "}
                            {watchdog.actionsApplied.join(", ")}
                          </span>
                        ) : null}
                      </div>
                      {watchdog.signals.length > 0 ||
                      watchdog.runs.length > 0 ? (
                        <details
                          className="min-w-0 overflow-hidden rounded-md border border-border bg-background/50 px-2.5 py-2 text-xs"
                          open={
                            watchdog.outcome === "attention" ||
                            watchdog.outcome === "stuck" ||
                            watchdog.outcome === "error"
                          }
                        >
                          <summary className="cursor-pointer font-medium">
                            Детали проверки
                          </summary>
                          <div className="mt-2 space-y-1.5 text-muted-foreground">
                            {watchdog.signals.map((signal, index) => (
                              <p key={`${signal.kind}:${signal.runId ?? index}`} className={ANYWHERE_CLASS}>
                                • {signal.reason}
                              </p>
                            ))}
                            {watchdog.runs.map((item) => (
                              <p key={item.runId} className={ANYWHERE_CLASS}>
                                •{" "}
                                <span className="break-all font-mono">{item.runId}</span>{" "}
                                ·{" "}
                                {item.state === "ok"
                                  ? "идёт"
                                  : item.state === "risk"
                                    ? "риск"
                                    : "застой"}
                                {item.note ? ` — ${item.note}` : ""}
                              </p>
                            ))}
                          </div>
                        </details>
                      ) : null}
                    </>
                  )}
                </div>
              </section>

              {/* Недавние */}
              <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
                <header className="border-b border-border px-3.5 py-3 sm:px-4">
                  <div className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                    История
                  </div>
                  <h2 className="text-sm font-semibold">Недавние запуски</h2>
                </header>
                <div className="min-w-0 px-3.5 py-3 sm:px-4">
                  {recentRuns.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      Завершённых и остановленных запусков пока нет.
                    </p>
                  ) : (
                    <ul className="divide-y divide-border">
                      {recentRuns.map((run) => (
                        <li
                          key={run.id}
                          className="flex min-w-0 items-start gap-2 py-2.5 text-xs first:pt-0 last:pb-0"
                        >
                          <span
                            className={`mt-1.5 size-1.5 shrink-0 rounded-full ${
                              run.stage === "done"
                                ? "bg-emerald-500"
                                : "bg-muted-foreground/50"
                            }`}
                          />
                          <span className="min-w-0 flex-1 space-y-0.5">
                            <span className={`block font-medium leading-snug ${ANYWHERE_CLASS}`}>
                              {run.route?labels[run.route.mode]+" · ":""}{cleanRunTitle(run.title, run.slug)}
                            </span>
                            <span className={`block text-[11px] leading-snug text-muted-foreground ${ANYWHERE_CLASS}`}>
                              <span className="break-all font-mono text-[10px]">{run.slug}</span>{" "}
                              · {relativeTime(run.updatedAt)}
                              {run.summary ? ` · ${run.summary}` : ""}
                            </span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "ship",
    title: "Ship",
    icon: "Anchor",
    path: "ship",
    component: ShipPage,
  });
  app.slots.navPanel({
    id: "tasks",
    title: "Задачи Ship",
    icon: "ListTodo",
    path: "tasks",
    component: TasksPage,
  });
  app.slots.navPanel({
    id: "pult",
    title: "Пульт Ship",
    icon: "Gauge",
    path: "pult",
    component: PultPage,
  });
  app.slots.pendingInteraction({id:"ship-solo-text", component:ShipSoloTextForm});
  app.slots.pendingInteraction({
    id: "ship-gate",
    component: ShipGateForm,
  });
});
