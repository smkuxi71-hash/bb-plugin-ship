import { it, expect } from "vitest";
import { mkdtempSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import type { ShipStateOutput } from "../lib/view";
import { createHash } from "node:crypto";

it("registers one driver, denies unverified agents and exposes the route via the SDK", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ship-sdk-"));
  const { bb, harness } = createFakePluginHost({
    pluginId: "ship",
    dataDir,
    experimental_hostEntry: true,
    settings: {
      memoryLeaseEnabled: false,
      minDiskFreeGb: 0,
      holdFilePath: "",
      watchdogEnabled: false,
      queuePaused: true,
    },
    sdk: {
      projects: {
        get: async () =>
          ({
            id: "local",
            name: "local",
            sources: [{ isDefault: true, path: "/fixture", hostId: "fixture" }],
          }) as never,
      },
    },
    experimental_callHostRpc: async (c) => {
      throw Error("Unexpected " + c.method);
    },
  });
  try {
    await plugin(bb);
    expect(harness.registrations.services.map((s) => s.name)).toEqual(["ship-driver"]);
    const state=async()=>await harness.callRpc("ship_state",null) as ShipStateOutput;
    expect((await state()).defaults.autoEnabled).toBe(false);
    await expect(harness.callRpc("ship_start",{projectId:"local",task:"Исправить опечатку",executionMode:"auto"})).rejects.toThrow(/Auto отключён/);
    const cli=harness.registrations.cli!;
    expect(cli.name).toBe("ship");
    await expect(cli.run(["start","--project","local","--task","Аудит проекта","--mode","research","--json"],{} as never)).rejects.toThrow();
    expect((await state()).runs).toHaveLength(0);
    await harness.setSettings({adaptiveRoutesEnabled:true});
    const {runId}=await harness.callRpc("ship_start",{projectId:"local",task:"Задача",executionMode:"full_ship",controls:[{kind:"text",path:"x.txt",before:"a",after:"b"}]}) as {runId:string};
    await expect.poll(async()=> (await state()).runs.find(r=>r.id===runId)?.stage).toBe("blocked");
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    await harness.setSettings({autoEnabled:true});
    const pending=await harness.callRpc("ship_start",{projectId:"local",task:"Одинаковый текст",executionMode:"auto"}) as {runId:string};
    const waiting=(await state()).runs.find(r=>r.id===pending.runId)!;
    expect(waiting.route).toMatchObject({mode:"auto",rootChoice:true});
    await expect(harness.callRpc("ship_choose_mode",{runId:pending.runId,revision:waiting.route!.revision,mode:"solo"},
      {experimental_caller:{kind:"plugin",pluginId:"foreign"},experimental_user:{id:"owner"}})).rejects.toThrow();
    await harness.callRpc("ship_choose_mode",{runId:pending.runId,revision:waiting.route!.revision,mode:"solo"},
      {experimental_caller:{kind:"client"},experimental_user:{id:"owner"}});
    await expect.poll(async()=> (await state()).runs.find(r=>r.id===pending.runId)?.stage).toBe("blocked");
    expect((await state()).runs.find(r=>r.id===pending.runId)?.route?.mode).toBe("solo");
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    await harness.setSettings({autoEnabled:false});
    const task = (await harness.callRpc("ship_tasks_create", {
      title: "Исправить опечатку",
      projectId: "local",
      executionMode: "solo_review",
    })) as { id: string };
    const queue = (await harness.callRpc("ship_tasks_queue", { taskId: task.id })) as {
      executionMode: string;
    };
    expect(queue.executionMode).toBe("solo_review");
    const queueOne=async(title:string,mode?:string)=>{
      const item=await harness.callRpc("ship_tasks_create",{title,projectId:"local",...(mode?{executionMode:mode}:{})}) as {id:string};
      await harness.callRpc("ship_tasks_queue",{taskId:item.id});
      return item.id;
    };
    const second=await queueOne("Отчёт","research");
    const third=await queueOne("Штатная задача");
    await harness.setSettings({queuePaused:false,systemPaused:false});
    const fourth=await queueOne("Штатная задача 2");
    const tasks=async()=>((await harness.callRpc("ship_tasks_list",{})) as {tasks:{id:string;status:string;runId:string|null}[]}).tasks;
    await expect.poll(async()=> (await tasks()).find(x=>x.id===third)?.runId).toBeTruthy();
    const all=await tasks();
    for(const denied of [task.id,second]) {
      const taskRun = all.find(t=>t.id===denied)?.runId;
      expect(taskRun).toBeTruthy();
      await expect.poll(async()=> (await state()).runs.find(r=>r.id===taskRun)?.stage).toBe("blocked");
    }
    expect((await state()).runs.find(r=>r.id===all.find(t=>t.id===third)?.runId)?.route).toBeUndefined();
    expect((await state()).runs.length).toBeGreaterThan(0);
    await harness.setSettings({maxActiveRuns:4});
    expect(harness.experimental_hostRpcCalls.every(c=>c.method==="worktreeAdd")).toBe(true);
    expect(all.find(t=>t.id===fourth)).toBeDefined();
    expect(harness.experimental_hostRpcCalls.every(c=>c.method==="worktreeAdd")).toBe(true);
  } finally {
    await harness.dispose();
  }
});
const snapshot = process.env.SHIP_TEST_BACKUP;
it.runIf(!!snapshot)(
  "opens a separate copy of the legacy SQLite snapshot without replaying any state",
  async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ship-v1-"));

    const { bb, harness } = createFakePluginHost({
      pluginId: "ship",
      dataDir,
      experimental_hostEntry: true,
    });
    try {
      copyFileSync(snapshot!, join(dirname(bb.storage.experimental_directory()), "data.db"));
      const db = bb.storage.database();
      function digest() {
        return createHash("sha256")
          .update(
            JSON.stringify(
              ["runs", "events", "gates", "chips", "tasks"].map((t) =>
                db
                  .prepare("SELECT * FROM " + t + " ORDER BY rowid")
                  .all()
                  .map((row) => {
                    const record = { ...(row as object) } as Record<string, unknown>;
                    delete record.execution_mode;
                    return record;
                  }),
              ),
            ),
          )
          .digest("hex");
      }
      const old = digest();
      await plugin(bb);
      const state = (await harness.callRpc("ship_state", null)) as ShipStateOutput;
      const auto = state.runs.find((r) => r.id === "ship-14639509");
      expect(auto?.stage).toBe("stopped");
      expect(auto?.parts.length).toBe(8);
      expect(auto?.archivedAt).toBeTruthy();
      expect(auto?.route).toBeUndefined();
      expect(digest()).toBe(old);
      expect(harness.experimental_hostRpcCalls).toHaveLength(0);
    } finally {
      await harness.dispose();
    }
  },
);

it("B1 mixed snapshot still dispatches watchdog for standard Ship only",async()=>{
 const calls:string[]=[];
 const {bb,harness}=createFakePluginHost({pluginId:"ship",experimental_hostEntry:true,
  settings:{queuePaused:true,holdFilePath:"",memoryLeaseEnabled:false,minDiskFreeGb:0},
  sdk:{threads:{spawn:async req=>{calls.push(JSON.stringify(req));throw Error("fake watchdog")}}},
  experimental_callHostRpc:async()=>{throw Error("offline")}
 });
 try{
  await plugin(bb);
  const db=bb.storage.database();
  for(const id of ["legacy-active","protected-blocked"]){
   const state={stage:id==="legacy-active"?"wave":"blocked",parts:[],task:id,verifyCommands:[],leases:[],slug:id,projectId:"local",
    ...(id==="legacy-active"?{}:{route:{blocked:"waiting",revision:1}})};
   db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?,?)").run(id,id,"local",id,state.stage,JSON.stringify(state),1,1);
  }
  const task=await harness.callRpc("ship_tasks_create",{title:"waiting",projectId:"local"}) as {id:string};
  await harness.callRpc("ship_tasks_queue",{taskId:task.id});
  await harness.callRpc("ship_watchdog_check",null);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("legacy-active");
  expect(calls[0]).not.toContain("protected-blocked");
  await expect(harness.callRpc("ship_reconcile_effect",{runId:"protected-blocked",revision:1,effectId:"writer",action:"HOLD"},{experimental_caller:{kind:"plugin",pluginId:"other"}})).rejects.toThrow("клиенту");
 }finally{await harness.dispose()}
});

it("enables a bounded Solo profile for one project through the client without rewriting policies or issuing work", async () => {
  const existing = JSON.stringify({proj_other:{review:true},proj_reviewer:{review:true}});
  const f = createFakePluginHost({
    pluginId:"ship", experimental_hostEntry:true,
    settings:{routeProjects:existing,queuePaused:true,systemPaused:true,holdFilePath:"",watchdogEnabled:false},
    sdk:{
      projects:{get:async({projectId})=>({id:projectId,name:projectId,
        sources:[{isDefault:true,path:"/fixture",hostId:"fixture"}]}) as never},
      providers:{
        list:async()=>[{id:"codex",available:true,capabilities:{permissionModes:["accept-edits"]}}] as never,
        models:async()=>({models:[{id:"gpt-6.1-terra",supportedReasoningEfforts:[{reasoningEffort:"high"}]}]}) as never,
      },
      threads:{spawn:async()=>{throw Error("Settings must not spawn a thread");}},
    },
    experimental_callHostRpc:async()=>{throw Error("Settings must not call the host");},
  });
  let harness = f.harness;
  try {
    await plugin(f.bb);
    const enable = {projectId:"proj_solo",profile:"terra",confirm:true};
    await expect(harness.callRpc("ship_enable_solo_profile",enable,
      {experimental_caller:{kind:"plugin",pluginId:"foreign"}})).rejects.toThrow("клиента");
    await expect(harness.callRpc("ship_enable_solo_profile",{...enable,profile:"full"})).rejects.toThrow();
    await expect(harness.callRpc("ship_enable_solo_profile",{...enable,projectId:"proj_reviewer"})).rejects.toThrow("ревью");
    await harness.callRpc("ship_enable_solo_profile",enable);
    await expect(harness.callRpc("ship_enable_solo_profile",enable)).rejects.toThrow("уже задан");
    harness = (await harness.reload(plugin)).harness;
    const state = await harness.callRpc("ship_state",null) as ShipStateOutput;
    expect(state.defaults.autoEnabled).toBe(false);
    expect(state.defaults.adaptiveRoutesEnabled).toBe(false);
    expect(state.defaults.routeProjects).toEqual({
      ...JSON.parse(existing),
      proj_solo:{interactiveSoloProfile:{provider:"codex",model:"gpt-6.1-terra",reasoningLevel:"high",permissionMode:"accept-edits"}},
    });
    expect(state.runs).toEqual([]);
    const ordinary = await harness.callRpc("ship_start",{projectId:"proj_solo",task:"Ordinary Ship"}) as {runId:string};
    const next = await harness.callRpc("ship_state",null) as ShipStateOutput;
    expect(next.runs.find(run=>run.id===ordinary.runId)?.route).toBeUndefined();
    expect(harness.experimental_hostRpcCalls).toHaveLength(0);
  } finally {
    await harness.dispose();
  }
});
