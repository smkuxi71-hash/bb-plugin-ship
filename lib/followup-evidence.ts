export type EventRow = {type:string; seq:number; scope:{kind:string; turnId?:string}; data:unknown};
function correlatedTurn(rows: EventRow[], marker: string, interactive = false) {
  const hasMarker = (content?: {type:string; text?:string}[]) =>
    content?.some(item => item.type === "text" && item.text?.endsWith(`<!-- ${marker} -->`));
  const ids = new Map<string, number>();
  for (const row of rows) {
    if (interactive) {
      // The native SDK stores the input in the outbound plugin request.
      if (row.type !== "client/turn/requested" || row.scope.kind !== "thread") continue;
      const data = row.data as {requestId?:string; direction?:string; originPluginId?:string;
        input?: {type:string; text?:string}[]};
      if (data.direction === "outbound" && data.originPluginId === "ship" &&
          data.requestId && hasMarker(data.input))
        ids.set(data.requestId, row.seq);
      continue;
    }
    if (row.type !== "item/completed" && row.type !== "item/started") continue;
    const data = row.data as {item?: {type?:string; clientRequestId?:string; content?: {type:string; text?:string}[]}};
    if (data.item?.type === "userMessage" && data.item.clientRequestId &&
        data.item.content?.some(item => item.type === "text" && item.text?.includes(`<!-- ${marker} -->`)))
      ids.set(data.item.clientRequestId, -1);
  }
  if (ids.size !== 1) return undefined;
  const accepted = rows.filter(row => row.type === "turn/input/accepted" && row.scope.kind === "turn" &&
    row.seq > (ids.get((row.data as {clientRequestId:string}).clientRequestId) ?? Infinity));
  if (accepted.length !== 1 || accepted[0].scope.kind !== "turn") return undefined;
  const turnId = accepted[0].scope.turnId;
  if (!turnId) return undefined;
  const terminal = rows.find(row => row.type === "turn/completed" && row.scope.kind === "turn" &&
    row.scope.turnId === turnId && row.seq > accepted[0].seq &&
    ["completed", "interrupted", "failed"].includes((row.data as {status:string}).status));
  if (terminal) return {turnId,terminal,acceptedSeq:accepted[0].seq};
  // An interruption of the whole thread (or idle) does not identify this turn.
  const stopped = interactive && rows.find(row => row.type === "system/thread/interrupted" &&
    row.scope.kind === "turn" && row.scope.turnId === turnId && row.seq > accepted[0].seq &&
    (row.data as {reason?:string})?.reason === "manual-stop");
  return stopped ? {turnId,terminal:stopped,acceptedSeq:accepted[0].seq} : undefined;
}

export function followupFinished(rows: EventRow[], marker: string): boolean {
  return !!correlatedTurn(rows,marker);
}

export function rootTurnOutput(rows: EventRow[], marker: string, interactive = false) {
  const turn = correlatedTurn(rows,marker,interactive);
  if (!turn) return null;
  if ((turn.terminal.data as {status:string}).status !== "completed") return {status:"cancelled" as const};
  const output = rows.filter(row=>row.type==="item/completed" && row.scope.kind==="turn" &&
    row.scope.turnId===turn.turnId && row.seq > turn.acceptedSeq && row.seq < turn.terminal.seq)
    .sort((a,b)=>b.seq-a.seq)
    .map(row=>(row.data as {item?:{type:string;text?:string}}).item)
    .find(item=>item?.type==="agentMessage" && typeof item.text==="string")?.text;
  return {status:"completed" as const,output};
}
