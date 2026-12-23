import {expect,it} from "vitest";
import {estimateStream} from "../lib/speed";
import {zcodeSpeed} from "../lib/speed-host";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
const stream=(itemId:string,start:number)=>Array.from({length:5},(_,i)=>({type:"item/agentMessage/delta",createdAt:start+i*250,data:{itemId,delta:"word"}}));
it("excludes tool gaps, ignores bursts and labels estimates",()=>{
 expect(estimateStream([...stream("a",0),...stream("b",90000)].reverse(),"demo")).toMatchObject({tps:4,seconds:2,estimated:true,ttft:null});
 expect(estimateStream(stream("a",1).map(row=>({...row,createdAt:3})),"demo")).toBeNull();
});
it("scopes completed requests to the checkout, weights generation time and separates TTFT",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"speed-"));
 try{
  const db=join(dir,"test.db");
  execFileSync("/usr/bin/sqlite3",[db,`
    create table session(id,directory,time_created,parent_id);
    insert into session values(1,'test',5000,null),(2,'other',5000,null);
    create table model_usage(session_id,model_id,started_at,first_token_at,completed_at,output_tokens,time_to_first_token_ms,status,query_source);
    insert into model_usage values(1,'model',5000,6000,7000,60,1000,'completed','main_turn'),
       (1,'model',95000,98000,101000,60,3000,'completed','main_turn'),
       (2,'model',5000,6000,7000,500,1000,'completed','main_turn'),
       (1,'model',5000,6000,7000,500,1000,'failed','main_turn');`]);
  expect(await zcodeSpeed("test",5000,db)).toMatchObject({requests:2,seconds:4,ttft:2,tps:30,slowest:20,latest:20,estimated:false});
  expect(await zcodeSpeed("unknown",5000,db)).toBeNull();
 }finally{rmSync(dir,{recursive:true,force:true})}
});
