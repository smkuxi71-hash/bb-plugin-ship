import {it,expect} from "vitest";
import {conductorDecision, delegatedActions} from "../lib/conductor-gate";
const root = {id:"r",projectId:"p"};
const gate = {runId:"r",kind:"part_impasse",status:"pending"};
it.each(delegatedActions)("root requests %s", decision=>{
 expect(conductorDecision(root,"p",gate,"r",decision," instruction ")).toEqual({decision,comment:"instruction"});
});
it("rejects stale, unrelated and privileged decisions",()=>{
 for(const g of [null,{...gate,status:"resolved"},{...gate,kind:"plan_impasse"},{...gate,runId:"other"}])
  expect(()=>conductorDecision(root,"p",g,"r","REPLAN","instruction")).toThrow();
 for(const r of [null,{...root,projectId:"other"},{...root,id:"other"}])
  expect(()=>conductorDecision(r,"p",gate,"r","REPLAN","instruction")).toThrow();
 expect(()=>conductorDecision(root,"p",gate,"r","REPLAN"," ")).toThrow();
 expect(()=>conductorDecision(root,"p",gate,"r","ACCEPT_WITH_DEBT" as never,"instruction")).toThrow();
});
