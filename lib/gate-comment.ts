// Only a draft. Never submit or select a decision based on chat text.
export function gateComment(text:string,id:string):string|undefined {
  if(!/^gate-[a-z0-9-]+$/i.test(id)) return;
  const ids: string[] = text.match(/\bgate-[a-z0-9-]+\b/gi) ?? [];
  if(!ids.includes(id) || ids.some(x=>x!==id)) return;
  const quoted = text.replace(/\r/g,"").match(/^(?:\*\*)?Готовый текст указания[^\n]*\n\s*((?:>[^\n]*(?:\n|$))+)/im);
  const draft=quoted?.[1].replace(/^> ?/gm,"").trim();
  if(draft && draft.length<=4000) return draft;
}
