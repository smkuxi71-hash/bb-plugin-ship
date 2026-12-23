import type {PartState,RunState} from "./types";

// Some providers report a quota as a successful final assistant message.
export function limitNotice(output:string) {
  const s=output.trim().replace(/^[⚠️\s*]+/u,"");
  if(!s || s.length>1200)return;
  if(/^(?:(?:error|api error|429|rate_limit_error)[:\s-]+)*(?:(?:you(?:'ve| have) (?:hit|reached|exceeded) (?:your |the )?)?(?:(?:5[ -]hour|weekly|week|daily|monthly|session|third.party|api|provider|model|claude|codex|usage|rate|token|spending|request|plan|account)[ -]+)*(?:limit|quota)(?:s)? (?:reached|exceeded|exhausted)|you(?:'ve| have) (?:hit|reached|exceeded) (?:your |the )?(?:[\w-]+ ){0,5}(?:limit|quota)|insufficient_quota|out of credits|resource_exhausted|исчерпан (?:недельный |пятичасовой )?лимит|лимит (?:исчерпан|достигнут))/iu.test(s)) return s.slice(0,500);
}
export function transferBrief(state:RunState,p:PartState,head:string,comment?:string){
 const h=state.reviewHistory?.["part:"+p.id];
 return [
  "Продолжение после лимита. Предыдущий исполнитель остановился. Твоя отдельная ветка создана из сохранённой версии предыдущего исполнителя. Сначала проверь git status и git diff HEAD. Сохрани незавершённую работу и чужие изменения. Не начинай заново.",
  "HEAD при передаче "+head+" · попыток "+p.attempts,
  "Последние решения: "+JSON.stringify(h?.decisions.slice(-3)??[]).slice(-3500),
  "Замечания: "+JSON.stringify(p.findings??h?.reviews.at(-1)?.verdict.findings??[]).slice(0,5000),
  "Последняя проверка (может предшествовать правкам): "+(p.verifyOutput?.slice(-5500)??"нет"),
  "Указание владельца при передаче: "+(comment||"продолжить с текущего места"),
 ].join("\n");
}
