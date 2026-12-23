import type { ChipView, PartView } from "./view";

type Activity = Pick<ChipView,"partId"|"purpose"|"status"|"threadId">;

export function partActivity(part: Pick<PartView,"id"|"status">, chips: readonly Activity[]) {
  const active = chips.filter(c => c.partId === part.id && ["spawning","running","paused"].includes(c.status));
  const current = active.find(c=>c.purpose==="plan") ?? active.find(c=>c.purpose==="writer");
  if (part.status !== "writing") return {label:part.status, current:undefined};
  if (!current) return {label:"Переход между этапами", current};
  const role = current.purpose === "plan" ? "Планировщик" : "Исполнитель";
  const detail = current.status === "paused" ? "пауза" : current.status === "spawning" ? "запуск"
    : current.purpose === "plan" ? "пересматривает техплан" : "в работе";
  return {label:role+" · "+detail, current};
}
