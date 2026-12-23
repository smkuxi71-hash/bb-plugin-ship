import {expect, it} from "vitest";
import {followupFinished} from "../lib/followup-evidence";

it("requires the marker, acceptance and later completion of the same turn",()=>{
  const marker="ship-followup:run:fix";
  const input={type:"item/completed",seq:2,scope:{kind:"turn",turnId:"new"},data:{item:{type:"userMessage",clientRequestId:"req",content:[{type:"text",text:`fix <!-- ${marker} -->`}]}}};
  const accepted={type:"turn/input/accepted",seq:3,scope:{kind:"turn",turnId:"new"},data:{clientRequestId:"req"}};
  const old={type:"turn/completed",seq:1,scope:{kind:"turn",turnId:"old"},data:{status:"completed"}};
  const done={type:"turn/completed",seq:4,scope:{kind:"turn",turnId:"new"},data:{status:"completed"}};
  expect(followupFinished([old,input],marker)).toBe(false);
  expect(followupFinished([old,input,accepted],marker)).toBe(false);
  expect(followupFinished([old,input,accepted,{...done,seq:1}],marker)).toBe(false);
  expect(followupFinished([old,input,accepted,done],"another")).toBe(false);
  expect(followupFinished([old,input,accepted,done],marker)).toBe(true);
  expect(followupFinished([old,input,accepted,{...done,data:{status:"interrupted"}}],marker)).toBe(true);
  expect(followupFinished([old,input,accepted,{...done,data:{status:"running"}}],marker)).toBe(false);
});

it("identifies pre-send admission refusals as NotSent",async()=>{
  const {checkSendAdmission,NotSent}=await import("../lib/effects");
  expect(()=>checkSendAdmission(()=>{},true)).toThrow(NotSent);
  expect(()=>checkSendAdmission(()=>{throw Error("closed")},false)).toThrow(NotSent);
  expect(()=>checkSendAdmission(()=>{},false)).not.toThrow();
});

it("root output is taken only from the completed turn after its accepted marker",async()=>{
  const {rootTurnOutput}=await import("../lib/followup-evidence");
  const marker="ship-root:run:root-create";
  const event=(seq:number,type:string,turnId:string,data:unknown)=>({seq,type,scope:{kind:"turn",turnId},data});
  const rows=[
    event(1,"item/completed","right",{item:{type:"agentMessage",text:"old output"}}),
    event(2,"item/completed","right",{item:{type:"userMessage",clientRequestId:"request",content:[{type:"text",text:`<!-- ${marker} -->`}]}}),
    event(3,"turn/input/accepted","right",{clientRequestId:"request"}),
    event(4,"item/completed","wrong",{item:{type:"agentMessage",text:"foreign output"}}),
    event(5,"turn/completed","right",{status:"completed"}),
  ];
  expect(rootTurnOutput(rows,marker)).toEqual({status:"completed",output:undefined});
  rows.splice(4,0,event(4.5,"item/completed","right",{item:{type:"agentMessage",text:"new output"}}));
  expect(rootTurnOutput(rows,marker)).toEqual({status:"completed",output:"new output"});
});
