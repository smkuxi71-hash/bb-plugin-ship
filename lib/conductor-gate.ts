export const delegatedActions = ["REPLAN","CHANGE_APPROACH","VERIFY_ONLY","RETRY_ONCE","CHANGE_WRITER","CHANGE_REVIEWER","PAUSE"] as const;
export function conductorDecision(
  root: {id:string,projectId:string}|null, project:string | undefined,
  gate:{runId:string,kind:string,status:string}|null, runId:string | undefined,
  decision:typeof delegatedActions[number] | undefined, comment?:string,
) {
  if (!root || !project || root.projectId !== project || root.id !== runId ||
      !gate || gate.runId !== runId || gate.kind !== "part_impasse" || gate.status !== "pending")
    throw Error("Нужен корневой чат этого запуска и открытый гейт части");
  if (!decision || !delegatedActions.includes(decision) || !comment?.trim())
    throw Error("Нужно разрешённое действие и указание владельца в comment");
  return {decision,comment:comment.trim()};
}
