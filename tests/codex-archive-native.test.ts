import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { archiveNativeCodex, assertWorktreeAbsent, completedCodexRollout, historyIdentity, withLocalCodex } from "../lib/codex-archive-host";
import { archiveRestMs } from "../lib/codex-archive";

it.runIf(process.env.SHIP_TEST_NATIVE_CODEX === "1").each(["legacy","paginated"])("archives one synthetic %s Codex session via real stdio and preserves both histories", async historyMode => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(),"ship-codex-fixture-")));
  const now = Date.now();
  const start = Math.floor((now - archiveRestMs * 2) / 1000);
  const completedAt = (start+1)*1000;
  const timestamp = new Date(start*1000).toISOString();
  const stamp = timestamp.slice(0,19).replaceAll(":","-");
  const sessionDir = join(fixture,".codex","sessions",...timestamp.slice(0,10).split("-"));
  const session = (n:number) => ({
    threadId:`01940000-0000-7000-8000-00000000000${n}`,
    turnId:`01940000-0000-7000-8000-00000000001${n}`,
    worktree:join(fixture,"worktree-"+n),
  });
  const first = session(1), peer = session(2);
  try {
    await mkdir(sessionDir,{recursive:true});
    for (const s of [first,peer]) {
      const row = (type:string,payload:object) => JSON.stringify({timestamp,type,payload});
      const contents = [
        row("session_meta",{id:s.threadId,session_id:s.threadId,timestamp,cwd:s.worktree,
          originator:"codex_cli_rs",cli_version:"0.179.0",source:"cli",model_provider:"openai",history_mode:historyMode}),
        row("event_msg",{type:"task_started",turn_id:s.turnId,root_turn_id:s.turnId,started_at:start}),
        row("event_msg",{type:"user_message",message:"Synthetic fixture",images:[],local_images:[],text_elements:[]}),
        row("response_item",{type:"message",role:"user",content:[{type:"input_text",text:"Synthetic fixture"}]}),
        row("response_item",{type:"message",role:"assistant",content:[{type:"output_text",text:"Synthetic result"}]}),
        row("event_msg",{type:"task_complete",turn_id:s.turnId,root_turn_id:s.turnId,started_at:start,
          completed_at:start+1,last_agent_message:"Synthetic result"}),
      ].join("\n")+"\n";
      const file = join(sessionDir,`rollout-${stamp}-${s.threadId}.jsonl`);
      await writeFile(file,contents,{mode:0o600});
      await utimes(file,start+1,start+1);
    }
    const peerFile = join(sessionDir,`rollout-${stamp}-${peer.threadId}.jsonl`);
    const peerBefore = await readFile(peerFile);
    const input = {...first,completedAt,repoPath:fixture,branch:"synthetic",savedHead:"a".repeat(40)};
    const host = {
      now:()=>now,
      completedRollout:(path:string, archived:boolean)=>completedCodexRollout(path, archived, input,fixture),
      assertRemoved:async()=>{
        await assertWorktreeAbsent(first.worktree);
        return input.savedHead;
      },
      fingerprintHistory:(path:string)=>historyIdentity(path,now,completedAt,file=>new Promise(resolve=>{
        execFile("/usr/sbin/lsof",["-t","--",file],(error,stdout,stderr)=>
          resolve(error?.code===1 && !stdout && !stderr));
      }),fixture),
    };
    const preview = await withLocalCodex(fixture,call=>archiveNativeCodex(input,call,host),fixture);
    expect(preview.status).toBe("ready");
    if (!("proof" in preview)) throw Error("Нет предпросмотра");
    const confirm = {...input,confirm:preview.proof};
    await withLocalCodex(fixture,async call=>{
      expect(await archiveNativeCodex(confirm,call,host)).toEqual({status:"archived"});
    },fixture);
    await withLocalCodex(fixture,async call=>{
      expect(await archiveNativeCodex(confirm,call,host)).toEqual({status:"already"});
      const result=await call("thread/read",{threadId:first.threadId,includeTurns:true}) as {thread:{id:string;path:string;turns:unknown[]}};
      expect(result.thread.id).toBe(first.threadId);
      if (historyMode==="legacy") expect(result.thread.turns).toMatchObject([{id:first.turnId,status:"completed"}]);
      else expect(await completedCodexRollout(result.thread.path,true,input,fixture)).toMatch(/^[0-9a-f]{64}$/);
      expect(await call("thread/list",{cwd:peer.worktree,archived:false,modelProviders:[]})).toMatchObject({
        data:[{id:peer.threadId}],
      });
      expect(await call("thread/list",{cwd:peer.worktree,archived:true,modelProviders:[]})).toMatchObject({data:[]});
      expect(await readFile(peerFile)).toEqual(peerBefore);
    },fixture);
  } finally {
    await rm(fixture,{recursive:true,force:true});
  }
},20000);
