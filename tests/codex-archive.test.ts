import {describe,expect,it,vi} from "vitest";
import { archiveRestMs, oneShotCodexTurn, type ArchiveEvidenceRow } from "../lib/codex-archive";
import { archiveNativeCodex } from "../lib/codex-archive-host";

const id = "01930000-0000-7000-8000-000000000001";
const turnId = "01930000-0000-7000-8000-000000000002";
const now = 1_800_000_000_000;
const completedAt = now - archiveRestMs - 100_000;
const worktree = "/fixture/unique-chip";
const input = {threadId:id,turnId,completedAt,worktree,repoPath:"/fixture",branch:"ship/unique",savedHead:"f".repeat(40)};
const bbId = "fixture-bb";
const rows: ArchiveEvidenceRow[] = [
  {type:"client/turn/requested",data:{originPluginId:"ship",requestId:"r"},scope:{kind:"thread"}},
  {type:"turn/started",data:{providerThreadId:id},scope:{kind:"turn",turnId:"bb-turn"}},
  {type:"turn/input/accepted",data:{providerThreadId:id,clientRequestId:"r"},scope:{kind:"turn",turnId:"bb-turn"}},
  {type:"turn/completed",data:{providerThreadId:id,providerCheckpointId:turnId,status:"completed"},
    scope:{kind:"turn",turnId:"bb-turn"}},
].map((event,seq)=>({...event,threadId:bbId,createdAt:completedAt,seq}));

function fixture() {
  const calls = [] as {method:string;params:object}[];
  const thread = {id,cwd:worktree, path:"/fixture/history.jsonl",updatedAt:completedAt/1000,
    status:{type:"notLoaded"},forkedFromId:null,parentThreadId:null,ephemeral:false};
  const turn = {id:turnId,status:"completed",completedAt:completedAt/1000};
  const host = {now:()=>now,assertRemoved:vi.fn(async ()=>"f".repeat(40)),
    fingerprintHistory:vi.fn(async ()=>"stable")};
  let archived = false;
  let verifyArchive = true;
  const call = async (method:string,params:object) => {
    calls.push({method,params});
    if (method==="thread/list") {
      const archivedFilter = (params as {archived:boolean}).archived;
      return {data:archivedFilter===archived ? [thread] : [],nextCursor:null};
    }
    if (method==="thread/read") return {thread};
    if (method==="thread/turns/list") return {data:[turn],nextCursor:null};
    if (method==="thread/archive") { archived=verifyArchive; return {}; }
    throw Error("Unexpected request");
  };
  return {call,calls,thread,turn,host, failVerification:()=>{verifyArchive=false;}};
}

describe("Codex service session archive", () => {
  it("reads a single Ship completion with a native checkpoint and refuses reuse or late activity", () => {
    expect(oneShotCodexTurn(rows,bbId,now)).toEqual({threadId:id,turnId,completedAt});
    expect(oneShotCodexTurn(rows,bbId,completedAt+archiveRestMs-1)).toBeUndefined();
    expect(oneShotCodexTurn([...rows,{...rows[0],seq:5}],bbId,now)).toBeUndefined();
    expect(oneShotCodexTurn([...rows,{...rows[3],type:"item/started",seq:4}],bbId,now)).toBeUndefined();
    expect(oneShotCodexTurn(rows,"wrong",now)).toBeUndefined();
    expect(oneShotCodexTurn(rows.map(r=>r.type==="turn/completed" ? {...r,data:{status:"failed"}} : r),bbId,now))
      .toBeUndefined();
  });

  it("requires confirmation and archives precisely one ID, verifies history, and never repeats an archived ID", async () => {
    const f=fixture();
    const preview=await archiveNativeCodex(input,f.call,f.host);
    expect(preview.status).toBe("ready");
    expect(f.calls.some(c=>c.method==="thread/archive")).toBe(false);
    if (!("proof" in preview)) throw Error("proof missing");
    expect(await archiveNativeCodex({...input,confirm:preview.proof},f.call,f.host)).toEqual({status:"archived"});
    expect(await archiveNativeCodex({...input,confirm:preview.proof},f.call,f.host)).toEqual({status:"already"});
    expect(f.calls.filter(c=>c.method==="thread/archive"))
      .toEqual([{method:"thread/archive",params:{threadId:id}}]);
    expect(f.calls.slice(-3).some(c=>c.method==="thread/list")).toBe(true);
  });

  it.each(["active","wrong cwd","later native turn","live worktree","history opened","stale confirmation"] as const)
    ("rejects %s before any native archive request",async scenario=>{
      const f=fixture();
      const preview=await archiveNativeCodex(input,f.call,f.host);
      if (!("proof" in preview)) throw Error("proof missing");
      if (scenario==="active") f.thread.status.type="active";
      if (scenario==="wrong cwd") f.thread.cwd="/other";
      if (scenario==="later native turn") f.turn.id=id;
      if (scenario==="live worktree") f.host.assertRemoved.mockRejectedValue(Error("worktree exists"));
      if (scenario==="history opened") f.host.fingerprintHistory.mockRejectedValue(Error("open"));
      const confirm=scenario==="stale confirmation" ? "a".repeat(64) : preview.proof;
      await expect(archiveNativeCodex({...input,confirm},f.call,f.host)).rejects.toThrow();
      expect(f.calls.some(c=>c.method==="thread/archive")).toBe(false);
    });

  it("reports an unconfirmed acknowledgement without retry",async()=>{
    const f=fixture();
    const preview=await archiveNativeCodex(input,f.call,f.host);
    if (!("proof" in preview)) throw Error("proof missing");
    f.failVerification();
    await expect(archiveNativeCodex({...input,confirm:preview.proof},f.call,f.host))
      .rejects.toThrow("не подтвердил запись");
    expect(f.calls.filter(c=>c.method==="thread/archive")).toHaveLength(1);
  });
});

it("requires project ownership, an unpinned empty queue and a fresh explicit confirmation in bb",async()=>{
  const {createFakePluginHost,makeThreadResponse} = await import("@get-bb/plugin-sdk/testing");
  const {default:plugin} = await import("../server");
  const {ShipStore} = await import("../lib/store");
  const at = Date.now()-2*archiveRestMs;
  const runId = "archive-fixture";
  const chipId = "review-fixture";
  const proof = "a".repeat(64);
  let pinnedAt: number|null = null;
  let queued = false;
  let projectId = "project-fixture";
  const calls:object[] = [];
  const {bb,harness} = createFakePluginHost({pluginId:"ship",experimental_hostEntry:true,
    settings:{watchdogEnabled:false,codexArchiveEnabled:true},
    sdk:{
      threads:{
        get:async()=>makeThreadResponse({id:bbId,projectId,providerId:"codex",
          originPluginId:"ship",parentThreadId:"root",pinnedAt,environmentId:"environment"}),
        experimental_listPluginMetadata:async()=>({threads:[{threadId:bbId,metadata:{
          shipRunId:runId,shipChipId:chipId,shipPurpose:"part_review",
        }}]}),
        experimental_listDescendants:async()=>({threads:[{threadId:bbId,descendantIds:[]}]}),
        list:async()=>[],
        experimental_listCascade:async()=>({threads:[{threadId:bbId,cascadeThreadIds:[]}]}),
        experimental_backgroundTasks:{list:async()=>({backgroundTasks:[]})},
        interactions:{list:async()=>[]},
        queuedMessages:{list:async()=>queued ? [{}] as never : []},
        events:{list:async()=>rows.map(row=>({...row,createdAt:at})).reverse() as never},
      },
      environments:{get:async()=>({hostId:"fixture-host",path:worktree}) as never},
    },
    experimental_callHostRpc:async call=>{
      if (call.method!=="archiveCodexSession") throw Error("Unexpected host RPC");
      calls.push(call.input as object);
      return Object.hasOwn(call.input as object,"confirm") ? {status:"archived"} : {status:"ready",proof};
    },
  });
  try {
    await plugin(bb);
    const store=new ShipStore(bb.storage.database() as never);
    store.insertRun({id:runId, projectId,slug:"fixture",title:"fixture",stage:"done",createdAt:at,updatedAt:at,
      state:{stage:"done",rootThreadId:"root",hostId:"fixture-host",repoPath:"/fixture"} as never});
    store.insertChip({id:chipId,runId,role:"review",purpose:"part_review",partId:"part",threadId:bbId,
      branch:"ship/unique",worktree,status:"done",attempts:0,createdAt:at,updatedAt:at,
      meta:{codexCleanupAt:at,codexCleanupHead:"f".repeat(40),assignment:{provider:"codex"},output:"Verified"}});
    const rpc=(confirm?:string)=>harness.callRpc("ship_codex_archive_candidate",
      {runId,chipId,...(confirm ? {confirm} : {})});
    projectId="foreign";
    await expect(rpc()).rejects.toThrow();
    projectId="project-fixture";
    pinnedAt=at;
    await expect(rpc()).rejects.toThrow();
    pinnedAt=null;
    queued=true;
    await expect(rpc()).rejects.toThrow();
    queued=false;
    await expect(rpc(proof)).rejects.toThrow("Предпросмотр устарел");
    expect(calls).toHaveLength(0);
    await expect(rpc()).resolves.toMatchObject({status:"ready",proof});
    await expect(rpc(proof)).resolves.toMatchObject({status:"archived"});
    await expect(rpc(proof)).rejects.toThrow();
    expect(calls).toHaveLength(2);
    expect(store.listEvents(runId).filter(e=>e.type==="codex_archive_result").map(e=>e.data.status))
      .toEqual(["archived"]);
  } finally {
    await harness.dispose();
  }
});

it("archives only newly enrolled sessions after 24 hours and survives reload without duplicate delivery", async () => {
  const {createFakePluginHost, makeThreadResponse} = await import("@get-bb/plugin-sdk/testing");
  const {default:plugin} = await import("../server");
  const {ShipStore} = await import("../lib/store");
  const epoch = now - 2*archiveRestMs;
  const cleaned = now - archiveRestMs;
  const clock = vi.spyOn(Date,"now").mockReturnValue(now-1);
  const calls: {confirm?:string}[] = [];
  const read = vi.fn();
  const proof = "a".repeat(64);
  const fixture = createFakePluginHost({pluginId:"ship",experimental_hostEntry:true,
    settings:{codexAutoArchive:true, watchdogEnabled:false, queuePaused:true, autoArchiveHours:0, minDiskFreeGb:0},
    sdk:{threads:{
      get:async({threadId})=>{
        read(threadId);
        return makeThreadResponse({id:threadId, projectId:"project", providerId:"codex", originPluginId:"ship",
          parentThreadId:"root", pinnedAt:threadId==="ambiguous" ? cleaned : null, environmentId:"environment"});
      },
      experimental_listPluginMetadata:async({threadIds:[threadId]})=>({threads:[{threadId, metadata:{
        shipRunId:threadId, shipChipId:threadId+"-chip", shipPurpose:"part_review",
      }}]}),
      experimental_listDescendants:async({threadIds:[threadId]})=>({threads:[{threadId,descendantIds:[]}]}),
      experimental_listCascade:async({threadIds:[threadId]})=>({threads:[{threadId,cascadeThreadIds:[]}]}),
      list:async()=>[],
      experimental_backgroundTasks:{list:async()=>({backgroundTasks:[]})},
      interactions:{list:async()=>[]},
      queuedMessages:{list:async()=>[]},
      events:{list:async({threadId})=>rows.map(row=>({...row,threadId})).reverse() as never},
    },environments:{get:async()=>({hostId:"fixture-host",path:worktree}) as never}},
    experimental_callHostRpc:async call=>{
      expect(call.method).toBe("archiveCodexSession");
      const input=call.input as {confirm?:string};
      calls.push(input);
      return input.confirm ? {status:"archived"} : {status:"ready",proof};
    },
  });
  let {harness} = fixture;
  let {bb} = fixture;
  const pulse = async (assertion:()=>void) => {
    const service = harness.runService("ship-driver");
    try { await vi.waitFor(assertion); }
    finally { service.controller.abort(); await service.done; }
  };
  try {
    await bb.storage.kv.set("codex-auto-archive-since",epoch);
    await plugin(bb);
    let store=new ShipStore(bb.storage.database() as never);
    const add = (id:string, createdAt:number, enroll?:number) => {
      store.insertRun({id, projectId:"project",slug:"fixture",title:"fixture",stage:"done",createdAt,updatedAt:createdAt,
        state:{stage:"done",rootThreadId:"root",hostId:"fixture-host",repoPath:"/fixture",
          rootBriefedVersion:99,archivedAt:cleaned} as never});
      store.insertChip({id:id+"-chip",runId:id,role:"review",purpose:"part_review",partId:"part",threadId:id,
        branch:"ship/unique",worktree,status:"done",attempts:0,createdAt,updatedAt:createdAt,
        meta:{codexCleanupAt:cleaned,codexCleanupHead:"f".repeat(40),codexAutoArchiveSince:enroll,
          assignment:{provider:"codex"},output:"Verified"}});
    };
    add("legacy",epoch-1,epoch);
    add("manual-only",epoch+1);
    add("eligible",epoch+2,epoch);
    add("ambiguous",epoch+3,epoch);
    await pulse(() => { expect(read).not.toHaveBeenCalled(); });
    expect(calls).toHaveLength(0);
    clock.mockReturnValue(now);
    await pulse(() => { expect(store.getChip("ambiguous-chip")?.meta.codexAutoArchiveSkippedAt).toBe(now); });
    expect(calls).toHaveLength(0);
    await pulse(() => {
      expect(store.listEvents("eligible").find(e=>e.type==="codex_archive_result")?.data)
        .toMatchObject({status:"archived",by:"auto"});
    });
    expect(calls.map(c=>c.confirm)).toEqual([undefined,proof]);
    expect(read.mock.calls.flat()).toEqual(["ambiguous","eligible","eligible"]);
    ({bb,harness} = await harness.reload(plugin));
    store = new ShipStore(bb.storage.database() as never);
    await pulse(() => { expect(calls).toHaveLength(2); });
    add("disabled",epoch+4,epoch);
    await harness.setSettings({codexAutoArchive:false});
    await expect.poll(()=>bb.storage.kv.get("codex-auto-archive-since")).toBeNull();
    await harness.setSettings({codexAutoArchive:true});
    await expect.poll(()=>bb.storage.kv.get("codex-auto-archive-since")).toBe(now);
    await pulse(() => { expect(calls).toHaveLength(2); });
    expect(store.getChip("disabled-chip")?.meta.codexArchiveAttempt).toBeUndefined();
    expect(store.getChip("eligible-chip")?.meta.codexArchiveAttempt).toBe(now);
    expect(read.mock.calls.flat()).toEqual(["ambiguous","eligible","eligible"]);
  } finally {
    await harness.dispose();
    clock.mockRestore();
  }
});
