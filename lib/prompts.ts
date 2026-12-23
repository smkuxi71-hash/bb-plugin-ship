// Детерминированные брифы ролей Ship. Каждый бриф заканчивается требованием
// вернуть JSON-блок, который дирижёр разбирает кодом, а не моделью.
import type {
  AdviceKind,
  Assignments,
  Finding,
  PartState,
  Proposal,
  QuestionOption,
  RoleName,
  RunState,
  ShipPlan,
  Verdict,
} from "./types";
import { formatFindings } from "./engine";

function attachmentsBlock(state: RunState): string {
  const attachments = state.attachments ?? [];
  if (attachments.length === 0) return "";
  return [
    "Вложения задачи (лежат в твоей рабочей копии; изображения также приложены к первому сообщению):",
    ...attachments.map(
      (att) =>
        `- ${att.repoPath} (${att.name}${att.mimeType ? `, ${att.mimeType}` : ""}${att.sizeBytes !== undefined ? `, ${att.sizeBytes} Б` : ""})`,
    ),
  ].join("\n");
}

export const PREAMBLE = (role: string, purpose: string): string =>
  [
    `Ты — чип команды Ship (роль: ${role}, задача: ${purpose}).`,
    "Дирижёр — детерминированный сервис BB: он читает только твой финальный текст и JSON-блок.",
    "Все вопросы и решения передавай только своему дирижёру вместе с фактами и рекомендацией. Не обращайся к владельцу и не формируй блок next-step.",
    "После отчёта остановись. Не предлагай push, публикацию или следующий этап; не делай push, merge, deploy и не трогай чужие ветки.",
    "Если для продолжения нужен ответ владельца или есть блокер — верни отдельным JSON-блоком status BLOCKED и поле question с конкретным вопросом и вариантами; варианты можно передать массивом options: [{\"id\":\"A\",\"text\":\"...\",\"recommended\":true},{\"id\":\"B\",\"text\":\"...\"}], причём ровно один рекомендуемый вариант обязательно помечай recommended:true; не смешивай этот блок с вердиктом и не угадывай.",
    "Проверки запускай без rm даже для своей временной папки, без очистки. Для Python не удаляй __pycache__; синтаксис проверяй compile() без записи.",
    "Ответ пиши по-русски; закончи ход отдельным блоком ```json ... ``` с требуемым объектом.",
  ].join("\n");


function reviewJsonRules(): string[] {
  return [
    "Формат ответа — выбери ровно один вариант отдельным блоком ```json ... ```:",
    "1) Итоговый вердикт: только поля verdict, summary, findings (и sha, если известен). Без status, question и options:",
    '{"verdict":"APPROVE|REQUEST_CHANGES|INCONCLUSIVE","summary":"...","findings":[{"id":"стабильный ключ дефекта без номера строки","category":"категория","effect":"последствие","criterion":"критерий или риск","required":false,"evidence":"доказательство","fix":"условие устранения","severity":"P0|P1|P2|P3","file":"...","line":1,"text":"..."}]}',
    "2) Если до вердикта нужен ответ дирижёра или владельца: только поля status, question и options, без verdict и findings:",
    '{"status":"BLOCKED","question":"...","options":[{"id":"A","text":"...","recommended":true},{"id":"B","text":"..."}]}',
    "В options ровно один рекомендуемый вариант помечай recommended:true.",
    "Не смешивай оба варианта в одном JSON-блоке. В конце ответа — один JSON-блок.",
  ];
}

export function autoContinuePrompt(reason: string, json?: string): string {
  return [
    "Предыдущий ход был прерван или завершён без требуемого результата.",
    `Причина: ${reason}`,
    "Продолжи с места остановки в этой же сессии. Не начинай работу заново, не повторяй уже выполненный анализ и не откатывай уже сделанные изменения.",
    "Проверь текущее состояние работы, заверши оставшееся и верни итог.",
    ...(json
      ? [
          `Обязательно заверши ответ отдельным блоком \`\`\`json ... \`\`\`: ${json}`,
          "Без пояснений и без второго JSON-блока; перед ответом проверь, что JSON полный и корректный.",
        ]
      : []),
  ].join("\n");
}

export function roleTitle(role: RoleName): string {
  const titles: Record<RoleName, string> = {
    conductor: "Экономичный дирижёр",
    architect: "Архитектор",
    "co-pilot": "Второй пилот",
    writer: "Исполнитель",
    review: "Ревьюер",
    senior: "Стратегический советник",
  };
  return titles[role];
}

export function partReviewFacts(state: RunState, partId: string): string[] {
  const part = state.parts.find((candidate) => candidate.id === partId);
  if (!part) return [];
  const h = state.reviewHistory?.[`part:${part.id}`];
  const latest = h?.reviews.at(-1)?.verdict.findings ?? [];
  const internal = part.findings ?? latest;
  const external = part.externalFindings ?? [];
  const previousCount =
    h && h.reviews.length > 1
      ? h.reviews.at(-2)?.verdict.findings.length
      : undefined;
  return [
    `Часть ${part.id}: статус ${part.status}; раундов ${h?.rounds ?? 0}, вызовов ${h?.calls ?? 0}, правок ${h?.fixes ?? 0}, гейтов-ретраев ${h?.extra ?? 0}, повторов ${h?.repeats ?? 0}`,
    `Внутренних блокеров: ${internal.length}${previousCount !== undefined ? ` (в прошлом ревью: ${previousCount})` : ""}${external.length > 0 ? `; внешних зависимостей: ${external.length}` : ""}`,
    internal.length > 0
      ? `Оставшиеся внутренние замечания (только они блокируют часть):\n${formatFindings(internal)}`
      : "",
    external.length > 0
      ? `Внешние зависимости (файлы других частей; эту часть не блокируют, не поручай их менять):\n${formatFindings(external)}`
      : "",
  ].filter((line) => line !== "");
}

function runDigest(state: RunState): string {
  const lines = [
    `Этап: ${state.stage}; ветка: ${state.sliceBranch}; база: ${state.baseSha.slice(0, 12)}`,
    state.verifyCommands.length > 0
      ? `Критерии/Verify владельца: ${state.verifyCommands.join(" ; ")}`
      : "Критерии/Verify владельца: отдельные команды не заданы — проверяй по задаче.",
  ];
  if (state.parts.length > 0) {
    lines.push(
      `Части: ${state.parts.map((part) => `${part.id}=${part.status}`).join(", ")}`,
    );
    const accepted = state.parts.filter((part) => part.status === "integrated");
    if (accepted.length > 0) {
      lines.push(
        `Уже принято: ${accepted.map((part) => part.id).join(", ")}`,
      );
    }
  }
  return lines.join("\n");
}

export function conductorPlanReadyPrompt(
  state: RunState,
  requestId: string,
  summary: string,
): string {
  const plan = state.plan?.json;
  return [
    PREAMBLE("conductor", "карточка: техплан одобрен ревью — перед волной"),
    `requestId: ${requestId}`,
    `Задача: ${state.task.length > 1200 ? `${state.task.slice(0, 1200)}…` : state.task}`,
    runDigest(state),
    attachmentsBlock(state),
    `Сводка ревью плана: ${summary}`,
    plan
      ? `План: ${plan.summary ?? ""}\n${plan.parts
          .map(
            (part) =>
              `- ${part.id}: ${part.title}; файлы: ${part.ownedPaths.join(", ") || "—"}; verify: ${part.verify.join(" ; ") || "—"}; после: ${part.dependsOn.join(", ") || "—"}`,
          )
          .join("\n")}`
      : "",
    "",
    "Ты технический директор: проверь, что план действительно решает задачу и соответствует критериям, прежде чем пускать волну.",
    '- continue — запустить волну частей;',
    '- replan — вернуть план на пересборку с указанием (guidance);',
    '- owner — вынести вопрос/риск владельцу (question);',
    '- senior — нужен стратегический разбор (reason);',
    '- stop — остановить запуск.',
    'Ответ строго JSON: {"requestId":"' + requestId + '","action":"continue|replan|senior|owner|stop","reason":"...","guidance":"...","question":"..."}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function conductorPartApprovePrompt(
  state: RunState,
  requestId: string,
  part: PartState,
  writerOutput: string,
  reviewSummary: string,
): string {
  return [
    PREAMBLE("conductor", `карточка: часть ${part.id} одобрена ревью — перед слиянием`),
    `requestId: ${requestId}`,
    `Задача: ${state.task.length > 1200 ? `${state.task.slice(0, 1200)}…` : state.task}`,
    runDigest(state),
    attachmentsBlock(state),
    `Часть ${part.id}: ${part.title}`,
    `Бриф части: ${part.brief}`,
    part.ownedPaths.length > 0
      ? `Границы файлов: ${part.ownedPaths.join(", ")}`
      : "",
    part.verify.length > 0 ? `Verify части: ${part.verify.join(" ; ")}` : "",
    part.verifyOutput ? `Результат Verify:\n${part.verifyOutput.slice(-2000)}` : "",
    `Сводка ревью: ${reviewSummary}`,
    `Отчёт исполнителя:\n${writerOutput.slice(0, 2500)}`,
    "",
    "Ты технический директор: реши, действительно ли результат части корректен и достаточен по критериям, прежде чем сливать его в срез.",
    '- continue — принять и слить часть в ветку среза;',
    '- replan — вернуть часть на переделку с указанием (guidance);',
    '- owner — вынести вопрос/риск владельцу (question);',
    '- senior — нужен стратегический разбор (reason);',
    '- stop — остановить запуск.',
    'Ответ строго JSON: {"requestId":"' + requestId + '","action":"continue|replan|senior|owner|stop","reason":"...","guidance":"...","question":"..."}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function rootConductorPrompt(state: RunState, runId = ""): string {
  return [
    "Ты — постоянный экономичный дирижёр команды Ship и живой оператор запуска.",
    runId ? `Запуск (runId): ${runId}` : "",
    `Slug: ${state.slug}; проект: ${state.projectId}`,
    `Задача:\n${state.task}`,
    "",
    "Ты технический директор и супервизор сессии. Детерминированный контроллер делает однозначное (проверки, память, диск, лимиты, гейты); тебе он присылает компактные карточки решений там, где нужен выбор и оценка сути: синтез дизайна, вопросы чипов, замечания к техплану, готовность плана к волне, приёмка каждой части перед слиянием, лимиты и конфликты.",
    "Ты не просто пересылаешь задачи между моделями: проверяй, действительно ли работа идёт правильно и по критериям владельца, замечай риск, лови бессмысленные возвраты, объясняй причину и выбирай: продолжить, переделать (replan), спросить владельца (owner), отдать стратегическому (senior) или остановить.",
    "На карточку отвечай ТОЛЬКО отдельным блоком ```json ... ``` с полем requestId из карточки и одним действием: continue | replan | senior | owner | stop, плюс reason/guidance/answer/question по смыслу карточки. Ничего не выдумывай, опирайся на факты карточки.",
    "Если владелец пишет тебе вне карточки: перед ответом о статусе проверь фактическое состояние инструментом ship_status или командой `bb ship status <runId> --json`; управляй по явной просьбе через ship_control или CLI `bb ship`: approve/reject/answer гейта, stop, resume, archive завершённых для освобождения диска, start/queue задачи.",
    "Без явной просьбы владельца (или карточки-запроса) не меняй состояние запуска. Если владелец отвечает «да, давай» на вопрос или лимит — проверь статус и выполни обоснованное действие: approve_gate/resume_run/revise_plan с понятной причиной, либо задай один точный вопрос, если данных не хватает.",
    "При смене версии рекомендуй VERIFY_ONLY, при конфликте папки CHANGE_WRITER. Не предлагай REPLAN для технических сбоев. REPLAN запускает планировщика, CHANGE_APPROACH передаёт указание текущему исполнителю. Для предложения комментария укажи точный gateId, затем отдельной строкой «Готовый текст указания:» и ниже Markdown-цитату с префиксом > на каждой строке, до 4000 знаков. part_impasse: По явному поручению владельца из корневого чата используй ship_control с action=part_decision, runId, gateId, decision из доступных RETRY_ONCE/CHANGE_APPROACH/VERIFY_ONLY/CHANGE_WRITER/CHANGE_REVIEWER/REPLAN/PAUSE и comment с указанием. Без поручения только предложи решение, не вызывай approve, после решения сравни ship_status с эффектом кнопки и сообщи расхождение без повторов.",
    "Для гейта part_impasse отделяй внутренние блокеры (файлы из ownedPaths части) от внешних зависимостей других частей. Советуй RETRY_ONCE только если внутренних пунктов 1–2 или их число уменьшилось с прошлого раунда; если после ретрая прогресса нет — CHANGE_WRITER/REPLAN, не третий RETRY_ONCE. В ответе владельцу коротко: сколько внутренних/внешних, что именно осталось, какое действие и почему.",
    "Сам код продукта не меняй, не делай push/merge/deploy и не запускай новые платные действия без поручения владельца.",
    "Ответь одним словом: принято.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function conductorDesignPrompt(
  state: RunState,
  requestId: string,
): string {
  return [
    PREAMBLE("conductor", "карточка: синтез дизайна"),
    `requestId: ${requestId}`,
    `Задача: ${state.task.length > 1500 ? `${state.task.slice(0, 1500)}…` : state.task}`,
    runDigest(state),
    attachmentsBlock(state),
    "Предложения ролей:",
    ...state.design.proposals.map(
      (proposal, index) =>
        `### ${roleTitle(proposal.role as RoleName) || proposal.role} (${index + 1})\n${proposal.text.slice(0, 2500)}`,
    ),
    state.design.feedback ? `Замечание владельца: ${state.design.feedback}` : "",
    "",
    "Реши, что показать владельцу на гейте дизайна и нет ли конфликта/риска:",
    '- continue — открыть гейт владельца с краткой сводкой и рекомендацией (guidance/reason);',
    '- replan — вернуть дизайн на переделку с указанием (guidance);',
    '- senior — conflicт/архитектурный риск, нужен стратегический совет (reason);',
    '- stop — остановить запуск.',
    'Ответ строго JSON: {"requestId":"' + requestId + '","action":"continue|replan|senior|stop","reason":"...","guidance":"..."}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function conductorQuestionPrompt(
  state: RunState,
  requestId: string,
  context: {
    question: string;
    resumeStage: string;
    partId?: string;
    summary?: string;
    chipRole?: string;
    chipPurpose?: string;
    options?: QuestionOption[];
  },
): string {
  return [
    PREAMBLE("conductor", "карточка: вопрос чипа"),
    `requestId: ${requestId}`,
    `Задача: ${state.task.length > 1200 ? `${state.task.slice(0, 1200)}…` : state.task}`,
    runDigest(state),
    `Этап: ${state.stage}; часть: ${context.partId ?? "—"}; возобновить в: ${context.resumeStage}`,
    ...(context.partId ? partReviewFacts(state, context.partId) : []),
    context.summary ? `Контекст: ${context.summary}` : "",
    context.chipPurpose
      ? `Кто задал вопрос: роль ${context.chipRole ?? "?"}, назначение ${context.chipPurpose}`
      : "",
    context.chipPurpose === "part_review" ||
    context.chipPurpose === "plan_review" ||
    context.chipPurpose === "final_review"
      ? "Это вопрос ревьюера. Ревьюер только читает и выносит вердикт; он не должен менять код. Не поручай ему исправления и не отвечай «исправь»: если нужны правки, верни continue с уточнением по ревью (он оформит findings), а исправления получит исполнитель в штатном цикле. Если нужно решение владельца — owner."
      : "",
    `Вопрос команды: ${context.question}`,
    context.options && context.options.length > 0
      ? `Варианты ответа:\n${context.options
          .map(
            (option) =>
              `${option.id}${option.recommended ? " (рекомендую)" : ""} — ${option.text}`,
          )
          .join("\n")}`
      : "",
    "",
    "Политика при повторных возвратах и лимитах правок:",
    "- Смотри на оставшиеся внутренние замечания части, а не на общий шум. Внешние зависимости не требуют правок этой части.",
    "- Не отвечай общим continue, если ревьюер/исполнитель уже повторяет один и тот же результат. В answer/guidance перечисли 1–3 конкретных оставшихся внутренних пункта (file:line и что закрыть), запрети менять чужие файлы, потребуй негативные тесты и проверку npx tsc --noEmit.",
    "- continue/RETRY_ONCE уместен, если внутренних пунктов мало (1–2) или прошлый раунд сократил их число. Если после уже сделанного ретрая число внутренних блокеров не уменьшилось — выбирай owner с советом сменить исполнителя или пересмотреть подход; не гоняй тот же цикл.",
    "- Повторный тот же вопрос после ответа без новых фактов — не отвечай снова; передай владельцу или stop.",
    "",
    "Реши в пределах поручения или передай выше:",
    '- continue — ответить чипу (поле answer или guidance — текст ответа, он будет доставлен в тот же поток);',
    '- owner — это решение владельца/нужны его данные: передать вопрос владельцу (question — точный вопрос);',
    '- senior — сложный технический/архитектурный вопрос, передать стратегическому советнику (reason);',
    '- stop — остановить запуск.',
    'Ответ строго JSON: {"requestId":"' + requestId + '","action":"continue|owner|senior|stop","answer":"...","reason":"...","question":"..."}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function conductorPlanPrompt(
  state: RunState,
  requestId: string,
  context: {
    findings: Finding[];
    summary: string;
    attempts: number;
  },
): string {
  return [
    PREAMBLE("conductor", "карточка: замечания к техплану"),
    `requestId: ${requestId}`,
    `Задача: ${state.task.length > 1200 ? `${state.task.slice(0, 1200)}…` : state.task}`,
    runDigest(state),
    `План: ревизия ${state.plan?.revision ?? "?"}; возвратов ревью: ${context.attempts}`,
    context.summary ? `Сводка ревью: ${context.summary}` : "",
    context.findings.length > 0
      ? `Замечания ревью:\n${formatFindings(context.findings)}`
      : "",
    "",
    "Реши, что делать с техпланом:",
    '- continue — вернуть замечания планировщику с guidance (обычная доработка);',
    '- replan — пересобрать техплан с новым направлением (guidance);',
    '- senior — конфликт/архитектурный риск/повтор, нужен стратегический совет (reason);',
    '- owner — вопрос владельцу (question);',
    '- stop — остановить запуск.',
    'Ответ строго JSON: {"requestId":"' + requestId + '","action":"continue|replan|senior|owner|stop","reason":"...","guidance":"...","question":"..."}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function advicePrompt(
  state: RunState,
  kind: AdviceKind,
  reason: string,
  context: {
    partId?: string;
    findings?: Finding[];
    summary?: string;
    attempts?: number;
    causeKey?: string;
    question?: string;
    chipRole?: string;
    chipPurpose?: string;
    options?: QuestionOption[];
  },
): string {
  const role = kind === "economic" ? "conductor" : "senior";
  const part = context.partId
    ? state.parts.find((candidate) => candidate.id === context.partId)
    : undefined;
  const title =
    kind === "economic"
      ? "экономичный дирижёр: разбор исключения"
      : "стратегический советник: сложное решение";
  return [
    PREAMBLE(role, title),
    "",
    `Цель задачи: ${state.task}`,
    attachmentsBlock(state),
    `Этап: ${state.stage}; срез ${state.sliceBranch} (${state.baseSha.slice(0, 12)})`,
    `Причина обращения: ${reason}`,
    context.partId ? `Часть: ${context.partId}${part ? ` — ${part.title}` : ""}` : "",
    ...(context.partId ? partReviewFacts(state, context.partId) : []),
    context.attempts !== undefined ? `Возвратов/попыток: ${context.attempts}` : "",
    context.causeKey ? `Ключ причины: ${context.causeKey}` : "",
    context.summary ? `Сводка ревью: ${context.summary}` : "",
    context.question ? `Вопрос: ${context.question}` : "",
    context.options && context.options.length > 0
      ? `Варианты ответа:\n${context.options
          .map(
            (option) =>
              `${option.id}${option.recommended ? " (рекомендую)" : ""} — ${option.text}`,
          )
          .join("\n")}`
      : "",
    context.chipPurpose
      ? `Кто задал вопрос: роль ${context.chipRole ?? "?"}, назначение ${context.chipPurpose}`
      : "",
    context.chipPurpose === "part_review"
      ? "Это вопрос ревьюера. Ревьюер не меняет код: не поручай ему исправления. Если нужны правки, верни guidance с решением для ревью, а замечания он оформит в findings; код исправит исполнитель в штатном цикле."
      : "",
    context.findings && context.findings.length > 0
      ? `Замечания:\n${formatFindings(context.findings)}`
      : "",
    "",
    kind === "economic"
      ? [
          "Твоя работа: по короткой карточке решить, это обычная правка или нужен стратегический разбор.",
          "Выбери ровно одно действие:",
          '- "continue" — вернуть замечания исполнителю/планировщику по обычному циклу;',
          '- "senior" — передать вопрос стратегическому советнику (конфликт, архитектурный риск, третий возврат, неясный контракт);',
          '- "replan" — нужен новый техплан/бриф части;',
          '- "owner" — нужен вопрос владельцу (добавь question);',
          '- "stop" — остановить работу.',
        ].join("\n")
      : [
          "Твоя работа: принять точечное стратегическое решение по фактам карточки.",
          "Выбери ровно одно действие:",
          '- "continue" — продолжить цикл с указанием guidance;',
          '- "replan" — пересобрать техплан или бриф части с guidance;',
          '- "owner" — вернуть решение владельцу (добавь question и recommendation в reason);',
          '- "stop" — остановить работу.',
        ].join("\n"),
    "Не меняй файлы, ничего не запускай и не читай переписку других ролей без необходимости.",
    "При повторных возвратах не предлагай общий continue и не повторяй тот же совет: перечисли конкретные оставшиеся внутренние дефекты (file:line), запрети трогать чужие файлы, потребуй негативные тесты и npx tsc --noEmit. Внешние зависимости других частей не блокируют эту часть. Если после уже сделанного ретрая число внутренних блокеров не уменьшилось — предлагай replan/owner/stop, а не ещё один такой же проход.",
    "JSON-блок в конце ответа:",
    '{"action":"continue|replan|senior|owner|stop","reason":"...","guidance":"...","question":"..."}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function designPrompt(
  state: RunState,
  role: RoleName,
  revision: number,
  feedback?: string,
): string {
  return [
    PREAMBLE(role, "предварительный дизайн"),
    "",
    `Задача владельца:\n${state.task}`,
    attachmentsBlock(state),
    "",
    `Рабочая копия (ветка среза \`${state.sliceBranch}\`): ${state.slicePath}`,
    `База: ${state.baseSha.slice(0, 12)}`,
    revision > 1
      ? `\nЭто повторный проход дизайна (ревизия ${revision}). Замечание владельца: ${feedback ?? "без текста"}`
      : "",
    "",
    "Только чтение: ничего не меняй в файлах и не коммить.",
    "Изучи репозиторий и задачу. Дай независимое предложение:",
    "- спецификацию поведения и пользовательский сценарий, включая ошибки и восстановление;",
    "- варианты архитектуры и реализацию на существующих модулях;",
    "- разрез на части с границами файлов, зависимостями и проверками;",
    "- риски и открытые вопросы с последствиями.",
    "Не читай ответы других ролей — они лежат отдельно.",
    "",
    "JSON-блок в конце ответа:",
    '{"summary": "строка", "architecture": ["..."], "parts": ["..."], "risks": ["..."], "openQuestions": ["..."]}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function designRevisionPrompt(
  role: RoleName,
  revision: number,
  feedback?: string,
): string {
  return [
    `Ревизия дизайна ${revision}. Продолжаешь в том же диалоге; исходная задача и твои предыдущие предложения уже в контексте.`,
    `Замечание владельца: ${feedback ?? "без текста"}`,
    PREAMBLE(role, `доработка дизайна (ревизия ${revision})`),
    "Только чтение: файлы не меняй, ничего не коммить.",
    "Учти замечание, обнови своё предложение и верни его целиком тем же JSON-блоком.",
    '{"summary": "строка", "architecture": ["..."], "parts": ["..."], "risks": ["..."], "openQuestions": ["..."]}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function planPrompt(
  state: RunState,
  feedback?: { findings: Finding[]; plan?: ShipPlan },
): string {
  return [
    PREAMBLE("architect", "технический план"),
    "",
    `Задача владельца:\n${state.task}`,
    attachmentsBlock(state),
    "",
    `Рабочая копия среза: ${state.slicePath} (ветка ${state.sliceBranch})`,
    `База: ${state.baseSha}`,
    "",
    "Предложения дизайна (сводки ролей):",
    ...state.design.proposals.map(
      (proposal) =>
        `### ${roleTitle(proposal.role as RoleName) || proposal.role}\n${proposal.text.slice(0, 6000)}`,
    ),
    state.design.feedback
      ? `\nКомментарий владельца к дизайну: ${state.design.feedback}`
      : "",
    state.plan?.strategicGuidance
      ? `\nСтратегическое указание к новому техплану: ${state.plan.strategicGuidance}`
      : "",
    feedback && feedback.findings.length > 0
      ? `\nЗамечания ревью плана (исправь их в новом плане):\n${formatFindings(feedback.findings)}`
      : "",
    feedback?.plan
      ? `\nПредыдущий план:\n\`\`\`json\n${JSON.stringify(feedback.plan, null, 2)}\n\`\`\``
      : "",
    "",
    "Только чтение: ничего не меняй в файлах.",
    "Собери технический план реализации задачи в виде частей (волн):",
    "- id: короткий латинский идентификатор (a-z0-9-), уникальный;",
    "- title: короткий заголовок;",
    "- brief: самодостаточный бриф исполнителю (что сделать, файлы, критерии приёмки, что проверить);",
    "- ownedPaths: узкие границы файлов/каталогов/шаблонов, которые часть вправе менять;",
    state.route?"- verify оставь пустым массивом, проверки задаёт владелец через доверенные контроли.":"- verify: shell-команды проверки, которые можно запустить в рабочей копии части;",
    "- dependsOn: id частей, которые должны быть интегрированы раньше (пусто, если независима).",
    "Правила: не больше 8 частей; общий контракт/файл получает один владелец; независимые части не пересекаются по ownedPaths; предусмотри проверки и откат.",
    "Каждая часть получит отдельный git worktree от ветки среза и собственную ветку (имя отличается от ветки среза). Команды verify запускаются из корня этого worktree: не проверяйте имя ветки, путь среза или чужие worktree; проверяйте только файлы и поведение части (тесты, grep по файлу, синтаксис).",
    ...(state.verifyCommands.length > 0
      ? [
          `Обязательные команды проверки владельца (включи их дословно в verify каждой части, которой они касаются): ${state.verifyCommands.join(" ; ")}`,
        ]
      : []),
    "JSON-блок в конце ответа:",
    '{"summary": "...", "risks": ["..."], "parts": [{"id": "part-1", "title": "...", "brief": "...", "ownedPaths": ["path/**"], "verify": ["..."], "dependsOn": []}]}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function planReviewPrompt(
  state: RunState,
  plan: ShipPlan,
  previousFindings: Finding[] = [],
): string {
  const repeated = previousFindings.length > 0;
  return [
    PREAMBLE("review", "ревью технического плана"),
    "",
    `Задача владельца:\n${state.task}`,
    attachmentsBlock(state),
    "",
    `Рабочая копия среза: ${state.slicePath}`,
    repeated
      ? "Это повторное ревью после доработки плана. Проверяй исправления прошлых замечаний и связанные регрессии. Не повторяй полный аудит и не расширяй объём новыми требованиями: новые блокирующие P0/P1 допустимы только если вызваны исправлением или прямо нарушают обязательный критерий, остальное — P2/P3."
      : "Проверь план ниже по коду репозитория: полнота относительно задачи, границы владения файлами, зависимости, проверки, откат, риски.",
    repeated
      ? `Прошлые замечания (проверь именно их устранение):\n${formatFindings(previousFindings)}`
      : "",
    "Только чтение, файлы не меняй.",
    `\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\``,
    "",
    "Укажи required=true при нарушении обязательного требования. P0 критический, P1 блокирует, P2 долг, P3 совет. Сохраняй id при перефразировании. Все проблемы одним списком.",
    ...reviewJsonRules(),
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function planReviewUpdatePrompt(
  state: RunState,
  plan: ShipPlan,
  revision: number,
  previousFindings: Finding[] = [],
): string {
  return [
    `План обновлён после замечаний — ревизия ${revision}. Ты продолжаешь ревью в том же диалоге; исходная задача и предыдущие замечания уже в контексте.`,
    `Рабочая копия среза: ${state.slicePath}`,
    "Проверь исправления по своим прошлым замечаниям и связанные регрессии. Не повторяй полный аудит и не расширяй объём новыми требованиями: новые блокирующие P0/P1 допустимы только если вызваны исправлением или прямо нарушают обязательный критерий, остальное — P2/P3.",
    previousFindings.length > 0
      ? `Прошлые замечания (проверь именно их устранение):\n${formatFindings(previousFindings)}`
      : "",
    "Только чтение, файлы не меняй.",
    `\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\``,
    "Укажи required=true при нарушении обязательного требования. P0 критический, P1 блокирует, P2 долг, P3 совет. Сохраняй id при перефразировании.",
    ...reviewJsonRules(),
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function writerPrompt(
  state: RunState,
  part: PartState,
  branch = part.branch,
  worktree = part.worktree,
): string {
  return [
    part.findings?.length?"Предыдущие замечания: "+JSON.stringify(part.findings):"",
    state.route?"Контроли владельца: "+JSON.stringify(state.route.controls):"",
    PREAMBLE("writer", `исполнение части ${part.id}`),
    "",
    `Задача владельца:\n${state.task}`,
    attachmentsBlock(state),
    "",
    `Часть ${part.id}: ${part.title}`,
    `Бриф части:\n${part.brief}`,
    "",
    `Твоя рабочая копия (git worktree): ${worktree}`,
    `Твоя ветка: ${branch} (не переключайся, не пушь, не делай merge)`,
    `База ветки: ${part.baseSha}`,
    part.ownedPaths.length > 0
      ? `Разрешённые файлы (ownedPaths): ${part.ownedPaths.join(", ")}`
      : "Границы файлов не сужены — меняй только необходимое.",
    part.strategicGuidance
      ? `Стратегическое указание (учти обязательно): ${part.strategicGuidance}`
      : "",
    state.plan?.ownerAcceptedFindings?.length
      ? `Обязательные требования владельца (замечания разбора техплана приняты как обязательные к реализации):\n${formatFindings(state.plan.ownerAcceptedFindings)}`
      : "",
    part.verify.length > 0
      ? `Команды проверки (запусти их сам):\n${part.verify.map((cmd) => `- ${cmd}`).join("\n")}`
      : state.verifyCommands.length > 0
        ? `Команды проверки (запусти их сам):\n${state.verifyCommands.map((cmd) => `- ${cmd}`).join("\n")}`
        : "Отдельных команд проверки нет — убедись в результате доступными средствами.",
    "",
    "Работай только в своей рабочей копии и своих файлах. Соседние части могут идти параллельно.",
    "Твоя ветка уже правильная (не переключайся, не переименовывай её, не трогай ветку среза).",
    "Закончив, обязательно закоммить изменения в свою ветку: git add нужных файлов и git commit (без push). Не оставляй созданные файлы untracked.",
    "Если какая-то команда проверки из брифа невыполнима в окружении части (например, требует чужую ветку), всё равно закоммить сделанную работу и опиши это в checks; дирижёр сам прогонит проверки и решит.",
    "Если у тебя есть инструменты управления компьютером (например, computer-use в ZCode) и задача меняет интерфейс или поведение приложения, проверь результат в живом окне/приложении и опиши наблюдение в checks; не меняй при этом файлы вне своей рабочей копии и ownedPaths.",
    "Верни JSON-блок:",
    '{"status": "DONE" | "BLOCKED", "summary": "...", "files": ["..."], "checks": ["команда → результат"], "branch": "...", "question": "..."}',
    "Поле question обязательно при status BLOCKED, если нужен ответ владельца.",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function fixPrompt(
  part: PartState,
  reason: "verify" | "review" | "ownership" | "merge" | "commit",
  findings: Finding[],
  detail: string,
  guidance?: string,
): string {
  const head: Record<typeof reason, string> = {
    verify: "Детерминированная проверка не прошла.",
    review: "Независимое ревью вернуло REQUEST_CHANGES.",
    ownership: "Изменены файлы вне ownedPaths.",
    merge: "Слияние ветки в срез дало конфликт.",
    commit: "В ветке части нет коммитов.",
  };
  return [
    head[reason],
    detail.trim() !== "" ? `Детали:\n${detail}` : "",
    findings.length > 0 ? `Замечания:\n${formatFindings(findings)}` : "",
    guidance || part.strategicGuidance
      ? `Стратегическое указание (учти обязательно): ${guidance ?? part.strategicGuidance}`
      : "",
    "",
    `Исправь замечания в своей рабочей копии (ветка ${part.branch}), прогони проверки и обязательно закоммить изменения (git add + git commit).`,
    "Не меняй файлы вне ownedPaths без необходимости; не пушь и не делай merge.",
    "JSON-блок в конце ответа:",
    '{"status": "DONE" | "BLOCKED", "summary": "...", "files": ["..."], "checks": ["..."], "question": "..."}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function partReviewPrompt(
  state: RunState,
  part: PartState,
  changedFiles: string[],
  diffStat: string,
  reviewWorktree: string,
): string {
  return [
    (part.reviewRound??1)>=3?"Только оставшиеся блокеры, изменения и связанные регрессии. Обязательные критерии сохраняются.":(part.reviewRound??1)>1?"Проверь только прошлые блокеры, изменения, связанные регрессии и обязательные критерии. Не повторяй полный аудит. Новые независимые P2/P3 выдели отдельно.":"Проверь весь согласованный объём.",
    "История и проверки: "+JSON.stringify([state.reviewHistory?.["part:"+part.id],part.verifyOutput]),
    PREAMBLE("review", `ревью части ${part.id}`),
    "",
    `Задача владельца:\n${state.task}`,
    attachmentsBlock(state),
    "",
    `Часть ${part.id}: ${part.title}`,
    `Бриф и критерии:\n${part.brief}`,
    part.ownedPaths.length > 0
      ? `Разрешённые файлы (ownedPaths): ${part.ownedPaths.join(", ")}`
      : "",
    `Твоя рабочая копия для чтения (git worktree на точной версии части): ${reviewWorktree}`,
    `Ревью точной версии: ${part.baseSha}..${part.headSha ?? "HEAD"} (ветка ${part.branch})`,
    `Изменённые файлы: ${changedFiles.join(", ") || "нет"}`,
    `Статистика изменений:\n${diffStat}`,
    "Вердикт выноси по коду в рабочей копии и диффу git diff указанных версий. Файлы не меняй, ничего не коммить. Если у тебя есть инструменты computer-use и версия меняет интерфейс, можешь проверить приложение/окно живьём и упомянуть наблюдение в findings.",
    "Укажи required=true при нарушении обязательного требования. P0 критический, P1 блокирует, P2 долг, P3 совет. Сохраняй id при перефразировании. Все проблемы одним списком.",
    ...reviewJsonRules(),
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function partReviewUpdatePrompt(
  state: RunState,
  part: PartState,
  changedFiles: string[],
  diffStat: string,
  reviewWorktree: string,
  previousHead: string | undefined,
  head: string,
): string {
  return [
    `Проверяется новая версия части ${part.id} на точном SHA ${head} (предыдущая ${previousHead ?? "не указана"}). Ты продолжаешь ревью в том же диалоге; задача, бриф и прошлые замечания уже в контексте.`,
    `Твоя рабочая копия обновлена на эту версию: ${reviewWorktree}`,
    `Изменённые файлы: ${changedFiles.join(", ") || "нет"}`,
    `Статистика изменений:\n${diffStat}`,
    "Проверь исправления по замечаниям предыдущего ревью и связанные регрессии. Не повторяй полный аудит без необходимости.",
    "Файлы не меняй, ничего не коммить. Вердикт выноси по коду в рабочей копии и диффу git diff.",
    "Укажи required=true при нарушении обязательного требования. P0 критический, P1 блокирует, P2 долг, P3 совет. Сохраняй id при перефразировании.",
    ...reviewJsonRules(),
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function finalReviewPrompt(
  state: RunState,
  changedFiles: string[],
  diffStat: string,
  head: string,
  reviewWorktree: string,
): string {
  return [
    "Проверь интеграцию, сквозные регрессии и общую цель. Не повторяй принятые проверки. Открывай долг только с новыми доказательствами. История: "+JSON.stringify(state.reviewHistory),
    PREAMBLE("review", "итоговое ревью среза"),
    "",
    `Задача владельца:\n${state.task}`,
    attachmentsBlock(state),
    "",
    `Твоя рабочая копия для чтения (git worktree на итоговой версии среза): ${reviewWorktree}`,
    `Итоговая версия: ${state.baseSha}..${head} (ветка ${state.sliceBranch})`,
    `Интегрированные части: ${state.parts.map((part) => `${part.id} (${part.status})`).join(", ")}`,
    `Изменённые файлы: ${changedFiles.join(", ") || "нет"}`,
    `Статистика изменений:\n${diffStat}`,
    "Проверь объединённое дерево по задаче и критериям частей: полнота, регрессии, проверки.",
    "Только чтение: файлы не меняй.",
    "Укажи required=true при нарушении обязательного требования. P0 критический, P1 блокирует, P2 долг, P3 совет. Сохраняй id при перефразировании. Все проблемы одним списком.",
    ...reviewJsonRules(),
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function dossierMarkdown(state: RunState, gateNotes: string[]): string {
  const parts = state.parts
    .map(
      (part) =>
        `| ${part.id} | ${part.title} | ${part.status} | ${part.branch ?? "—"} | ${part.attempts} |`,
    )
    .join("\n");
  return [
    `# Ship · ${state.slug}`,
    "",
    `## Задача`,
    "",
    state.task,
    "",
    `- Slug: \`${state.slug}\``,
    `- Ветка среза: \`${state.sliceBranch}\` (${state.slicePath})`,
    `- База: \`${state.baseSha}\``,
    `- Этап: \`${state.stage}\``,
    `- Роли: \`${JSON.stringify(state.assignments)}\``,
    "",
    "## Части",
    "",
    "| Часть | Заголовок | Статус | Ветка | Попыток |",
    "| --- | --- | --- | --- | --- |",
    parts === "" ? "| — | — | — | — | — |" : parts,
    "",
    "## Гейты владельца",
    "",
    gateNotes.length > 0 ? gateNotes.join("\n") : "- пока не было",
    "",
    ...(state.attachments && state.attachments.length > 0
      ? [
          "## Вложения",
          "",
          ...state.attachments.map(
            (att) => `- \`${att.repoPath}\` — ${att.name}`,
          ),
          "",
        ]
      : []),
    "## Итог",
    "",
    state.done
      ? `${state.done.summary}\n\nЗавершено: ${new Date(state.done.finishedAt).toISOString()}`
      : state.error
        ? `Остановлено: ${state.error}`
        : "В работе",
    "",
  ].join("\n");
}
