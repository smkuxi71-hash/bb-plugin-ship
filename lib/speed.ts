import {z} from "zod";

export const speedSchema=z.object({
  tps:z.number().finite().positive(),
  requests:z.number().int().positive(),
  tokens:z.number().positive(),
  seconds:z.number().positive(),
  ttft:z.number().nonnegative().nullable(),
  last:z.number().positive(),
  estimated:z.boolean(),
  latest:z.number().positive().optional(),
  slowest:z.number().positive().optional(),
  model:z.string()
});
export type Speed=z.infer<typeof speedSchema>;

// Stream-only providers: count within one message, never across tools or turns.
// Drop the first chunk (its generation time is unknown) and batched output.
export function estimateStream(rows:readonly {createdAt:number;type:string;data:unknown}[],model:string):Speed|null{
 const parts=new Map<string,{last:number;chunks:number;ms:number;tokens:number}>();
 for(const row of [...rows].sort((a,b)=>a.createdAt-b.createdAt)){
   if(!["item/agentMessage/delta","item/reasoning/textDelta"].includes(row.type))continue;
   const data=row.data as {itemId?:string;delta?:string};
   if(!data?.itemId || typeof data.delta!=="string" || !data.delta)continue;
   const p=parts.get(data.itemId);
   if(!p){parts.set(data.itemId,{last:row.createdAt,chunks:1,ms:0,tokens:0});continue}
   const gap=row.createdAt-p.last;
   if(gap>5000){parts.set(data.itemId,{last:row.createdAt,chunks:1,ms:0,tokens:0});continue}
   p.ms+=gap;
   p.last=row.createdAt;
   p.chunks++;
   for(const ch of data.delta)p.tokens+=ch.charCodeAt(0)<128?0.25:/[а-яё]/iu.test(ch)?0.4:1;
 }
 const groups=[...parts.values()].filter(p=>p.ms>=1000 && p.chunks>=5 && p.tokens>0);
 if(!groups.length)return null;
 const tokens=Math.round(groups.reduce((n,p)=>n+p.tokens,0));
 const seconds=groups.reduce((n,p)=>n+p.ms,0)/1000;
 return {tps:tokens/seconds,seconds,tokens,requests:groups.length,ttft:null,
   last:Math.max(...groups.map(p=>p.last)),estimated:true,model};
}
