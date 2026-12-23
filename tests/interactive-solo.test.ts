import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import plugin from "../server";
import { checkSoloWorktree, inspectGit } from "../lib/route-host";
import type { EventRow } from "../lib/followup-evidence";
import type { ShipStateOutput } from "../lib/view";

function fixture(model = "gpt-6.1-terra") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ship-native-solo-")));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (cwd:string, ...args:string[]) =>
    execFileSync("git", ["-C",cwd,...args], {encoding:"utf8"}).trim();
  git(repo,"init","--quiet","-b","main");
  git(repo,"config","user.email","fixture@example.invalid");
  git(repo,"config","user.name","Fixture");
  git(repo,"config","commit.gpgsign","false");
  writeFileSync(join(repo,"button.ts"),'export const label = "Open";\n');
  git(repo,"add","--","button.ts");
  git(repo,"commit","--quiet","-m","Base");
  const base = git(repo,"rev-parse","HEAD");
  const dataDir = join(dir,"data");
  const worktreesRoot = join(dir,"worktrees");
  const delivered:{threadId:string; prompt:string}[] = [];
  let pauseStops = 0;
  let loseSend = false;
  let livePermission:"accept-edits"|"auto" = "accept-edits";
  let spawnOptions:unknown;
  let blankRootConfiguration: {instructions:string|null; tools:unknown[]; skills:string[]}|undefined;
  let bootstrapPrompt = "";
  let spawnCount = 0;
  let releaseCount = 0;
  let liveModel = model;
  let sendOptions:unknown;
  let seq = 0;
  const journal:EventRow[] = [];
  const turn = (index:number, status:"completed"|"interrupted", output?:string, foreign = false) => {
    const id = "turn-" + index + (foreign ? "-old" : "");
    const add = (type:string,data:unknown) => journal.push({type,seq:++seq,scope:{kind:"turn",turnId:id},data});
    journal.push({type:"client/turn/requested",seq:++seq,scope:{kind:"thread"},data:{
      direction:"outbound",originPluginId:foreign ? "foreign" : "ship",requestId:id,
      input:[{type:"text",text:index === -1 ? bootstrapPrompt : delivered[index].prompt}],
    }});
    add("turn/input/accepted",{clientRequestId:id});
    if (output) add("item/completed",{item:{type:"agentMessage",text:output}});
    if (status === "interrupted" && output === "scoped-stop")
      add("system/thread/interrupted",{reason:"manual-stop"});
    else add("turn/completed",{status});
  };
  const thread = makeThreadResponse({id:"root", projectId:"fixture", providerId:"codex", parentThreadId:null});
  const assignment = {provider:"codex",model,reasoningLevel:"high"} as const;
  async function load(memoryLeaseEnabled = false) {
    const {bb,harness} = createFakePluginHost({
      pluginId:"ship", agentSkillIds:["ship"], dataDir, experimental_hostEntry:true,
      settings:{autoEnabled:true,adaptiveRoutesEnabled:true,queuePaused:true,
        systemPaused:false,watchdogEnabled:false,holdFilePath:"",minDiskFreeGb:0,
        memoryLeaseEnabled,worktreesRoot, roles:JSON.stringify({conductor:{...assignment,permissionMode:"accept-edits"}})},
      sdk:{
        projects:{get:async({projectId})=>({id:projectId,name:"Fixture",sources:[{isDefault:true,path:repo,hostId:"local"}]}) as never},
        providers:{
          list:async()=>[{id:"codex",available:true,capabilities:{permissionModes:["auto","accept-edits"]}}] as never,
          models:async()=>({models:[{id:assignment.model,supportedReasoningEfforts:[{reasoningEffort:"high"}]}]}) as never,
        },
        threads:{
          spawn:async request=>{
            spawnOptions = request;
            spawnCount++;
            bootstrapPrompt = request.prompt ?? "";
            const ws = request.environment?.type === "host" ? request.environment.workspace : null;
            blankRootConfiguration = await harness.resolveAgentConfiguration(makePluginAgentConfigurationContext({
              pluginMetadata:request.pluginMetadata,
              thread:{id:thread.id,parentThreadId:null}, project:{id:"fixture"},
              environment:{path:ws?.type === "unmanaged" ? ws.path : null},
              provider:{id:"codex",model:assignment.model}, origin:{pluginId:"ship"},
            }));
            return thread;
          },
          get:async()=>thread,
          defaultExecutionOptions:async()=>({model:liveModel,reasoningLevel:"high",
            permissionMode:livePermission,serviceTier:"default",source:"client/thread/start"}),
          send:async request=>{
            sendOptions = request;
            const item = request.input[0];
            if (item.type !== "text") throw Error("Expected text");
            delivered.push({threadId:request.threadId,prompt:item.text});
            if (loseSend) throw Error("Fixture lost reply after delivery");
            return {} as never;
          },
          stop:async()=>{pauseStops++;return {} as never;},
          events:{list:async request=>journal.filter(e=>e.seq<Number(request.beforeSeq ?? Infinity))
            .slice(-request.limit!).reverse() as never},
        },
      },
      experimental_callHostRpc:async call=>{
        const a = call.input as Record<string,string>;
        if (call.method === "memoryLease") {
          if (a.action === "release") releaseCount++;
          return {grant:"granted",message:"Fixture"};
        }
        if (call.method === "revParse") return {sha:git(a.cwd,"rev-parse",a.ref)};
        if (call.method === "worktreeAdd") {
          mkdirSync(dirname(a.path),{recursive:true});
          git(a.repoPath,"worktree","add","--quiet","-b",a.branch,a.path,a.baseRef);
          return {path:a.path,created:true};
        }
        if (call.method === "inspectCandidate") return inspectGit(a.cwd,a.base,a.head);
        if (call.method === "checkSoloWorktree") return checkSoloWorktree(a.repo,a.cwd,a.branch,a.head);
        throw Error("Unexpected host RPC " + call.method);
      },
    });
    await plugin(bb);
    return wrap(harness);
  }
  function wrap(harness: Awaited<ReturnType<typeof createFakePluginHost>>["harness"]) {
    const get = async (id:string) => (await harness.callRpc("ship_state",null) as ShipStateOutput).runs.find(r=>r.id===id)!;
    const signal = async () => harness.emitThreadEvent("experimental_thread.settled",
      {thread,outcome:"completed",lastAssistantText:"Do it"} as never);
    const boot = async (runId:string) => {
      await expect.poll(async()=>(await get(runId)).rootThreadId).toBe("root");
      expect(delivered).toHaveLength(0);
      turn(-1,"completed","READY");
      await signal();
      await expect.poll(()=>delivered.length).toBe(1);
    };
    return {harness,get,signal,boot};
  }
  const request = (executionMode:"auto"|"solo", task = "Change the button label") => ({
    ...(executionMode === "auto" ? {confirmAuto:true as const} : {}),
    input:{projectId:"fixture",slug:"button",task,executionMode,assignments:{conductor:assignment}},
    solo:{consent:"ordinary-bb-session",complex:false,permissionMode:"accept-edits",paths:["button.ts"]},
  });
  const workspace = () => (spawnOptions as {environment:{workspace:{path:string}}}).environment.workspace;
  const commit = (label:string) => {
    const worktree = workspace().path;
    writeFileSync(join(worktree,"button.ts"),`export const label = "${label}";\n`);
    git(worktree,"add","--","button.ts");
    git(worktree,"commit","--quiet","-m","Change button");
    return git(worktree,"rev-parse","HEAD");
  };
  return {load,wrap,request,turn,delivered,commit,base,repo,git,
    lose:()=>{loseSend=true;},
    blankRootConfiguration:()=>blankRootConfiguration,
    changePermission:(mode:typeof livePermission)=>{livePermission=mode;},
    changeModel:(model:string)=>{liveModel=model;},
    threadInterruption:()=>journal.push({type:"system/thread/interrupted",seq:++seq,scope:{kind:"thread"},
      data:{reason:"manual-stop"}}),
    stops:()=>pauseStops,spawns:()=>spawnCount,releases:()=>releaseCount,spawn:()=>spawnOptions,send:()=>sendOptions};
}

it("Auto selects Solo, reconciles a lost send on restart and accepts exactly the tested Git SHA", async () => {
  const f = fixture();
  let app = await f.load();
  try {
    const {runId} = await app.harness.callRpc("ship_start_interactive",f.request("auto")) as {runId:string};
    await app.boot(runId);
    expect(f.spawn()).toMatchObject({prompt:expect.stringContaining("READY"),providerId:"codex",model:"gpt-6.1-terra",reasoningLevel:"high",
      permissionMode:"accept-edits",environment:{workspace:{path:expect.stringMatching(/button-[0-9a-f]{8}$/),branch:{name:expect.stringMatching(/^ship\/button-/)}}}});
    const request = JSON.parse(f.delivered[0].prompt.split("\n\n")[0]).request;
    const choice = JSON.stringify({request,mode:"solo",reason:"One existing component",team:["conductor"],checks:[],limits:[]});
    f.turn(0,"completed",choice,true);
    await app.signal();
    expect(f.delivered).toHaveLength(1);
    expect((await app.get(runId)).route?.rootChoice).toBe(true);
    f.lose();
    f.turn(0,"completed",choice);
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.uncertain).toEqual(["root-execute"]);
    expect(f.send()).toMatchObject({threadId:"root",mode:"start"});
    expect(f.send()).not.toHaveProperty("permissionMode");
    expect(f.send()).not.toHaveProperty("model");
    const head = f.commit("View");
    f.turn(1,"completed","Ran the component check");
    app = f.wrap((await app.harness.reload(plugin)).harness);
    const service = app.harness.runService("ship-driver");
    try {
      await expect.poll(async()=>(await app.get(runId)).route?.interactiveSolo?.candidate).toBe(head);
      const run = await app.get(runId);
      expect(run.rootThreadId).toBe("root");
      expect(run.chips).toHaveLength(0);
      expect(run.route?.calls).toBe(3);
      const acceptance = {runId,revision:run.route!.revision,head};
      await expect(app.harness.callRpc("ship_accept_interactive",{...acceptance,head:f.base})).rejects.toThrow();
      await app.harness.callRpc("ship_accept_interactive",acceptance);
      expect(await app.get(runId)).toMatchObject({stage:"done",rootThreadId:"root"});
      await expect(app.harness.callRpc("ship_accept_interactive",acceptance)).rejects.toThrow();
      await app.signal();
      expect(f.delivered).toHaveLength(2);
      expect(f.git(f.repo,"rev-parse","HEAD")).toBe(f.base);
    } finally {
      service.controller.abort();
      await service.done;
    }
  } finally {
    await app.harness.dispose();
  }
});

it("direct Solo reuses the root after a confirmed interruption and refuses a changed SHA", async () => {
  const f = fixture();
  const app = await f.load();
  try {
    const {runId} = await app.harness.callRpc("ship_start_interactive",f.request("solo")) as {runId:string};
    await app.boot(runId);
    expect(f.delivered[0].prompt).toContain("Выполни задачу");
    expect((await app.get(runId)).route?.calls).toBe(2);
    await app.harness.callRpc("ship_system_pause",null);
    f.turn(0,"interrupted");
    await app.signal();
    expect(f.delivered).toHaveLength(1);
    expect(f.stops()).toBe(1);
    await app.harness.callRpc("ship_system_resume",null);
    await expect.poll(async()=>(await app.get(runId)).route?.interactiveSolo?.interrupted).toBe(true);
    const {revision} = (await app.get(runId)).route!;
    await app.harness.callRpc("ship_continue_interactive",{runId,revision});
    expect(f.delivered.map(turn=>turn.threadId)).toEqual(["root","root"]);
    const head = f.commit("View");
    f.turn(1,"completed");
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.interactiveSolo?.candidate).toBe(head);
    f.commit("New revision");
    const {revision: current} = (await app.get(runId)).route!;
    await app.harness.callRpc("ship_accept_interactive",{runId,revision:current,head});
    expect(await app.get(runId)).toMatchObject({stage:"blocked",rootThreadId:"root"});
    expect((await app.get(runId)).route?.blocked).toContain("Рабочая копия Solo изменилась");
    expect(f.delivered).toHaveLength(2);
  } finally {
    await app.harness.dispose();
  }
});

it("rejects incompatible profiles, foreign callers and reuse of interactive authority in another mode", async () => {
  const f = fixture();
  const app = await f.load();
  try {
    const input = f.request("auto");
    await expect(app.harness.callRpc("ship_start_interactive",input,
      {experimental_caller:{kind:"plugin",pluginId:"foreign"}})).rejects.toThrow("клиента");
    await expect(app.harness.callRpc("ship_start_interactive",{...input,solo:{...input.solo,permissionMode:"full"}})).rejects.toThrow("сохранёнными");
    await expect(app.harness.callRpc("ship_start_interactive",{...input,input:{...input.input,executionMode:"team"}})).rejects.toThrow();
    expect(f.delivered).toHaveLength(0);
    const {runId} = await app.harness.callRpc("ship_start_interactive",input) as {runId:string};
    await app.boot(runId);
    const request = JSON.parse(f.delivered[0].prompt.split("\n\n")[0]).request;
    f.turn(0,"completed",JSON.stringify({request,mode:"research",reason:"Read only question",
      team:["conductor"],checks:["sources"],limits:[]}));
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).stage).toBe("blocked");
    expect(await app.get(runId)).toMatchObject({route:{mode:"research"},chips:[]});
    expect(f.delivered).toHaveLength(1);
  } finally {
    await app.harness.dispose();
  }
});

it("proves a refusal before send, retries only after restoring the chosen profile, then stops without accepting", async () => {
  const f = fixture();
  const app = await f.load();
  try {
    const {runId} = await app.harness.callRpc("ship_start_interactive",f.request("auto")) as {runId:string};
    await app.boot(runId);
    const request = JSON.parse(f.delivered[0].prompt.split("\n\n")[0]).request;
    f.changePermission("auto");
    f.turn(0,"completed",JSON.stringify({request,mode:"solo",reason:"One component",
      team:["conductor"],checks:[],limits:[]}));
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.blocked).toContain("Настройки корня изменены");
    const {route} = await app.get(runId);
    expect(route).toMatchObject({calls:2,uncertain:[],interactiveSolo:{notSent:true}});
    expect(f.delivered).toHaveLength(1);
    f.changePermission("accept-edits");
    await app.harness.callRpc("ship_continue_interactive",{runId,revision:route!.revision});
    expect(f.delivered.map(item=>item.threadId)).toEqual(["root","root"]);
    const head = f.commit("View");
    f.turn(1,"completed");
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.interactiveSolo?.canAccept).toBe(true);
    await app.harness.callRpc("ship_stop",{runId});
    expect(await app.get(runId)).toMatchObject({stage:"stopped",rootThreadId:"root",route:{calls:3}});
    await expect(app.harness.callRpc("ship_accept_interactive",
      {runId,revision:(await app.get(runId)).route!.revision,head})).rejects.toThrow();
    expect(f.stops()).toBe(0);
    expect(f.delivered).toHaveLength(2);
  } finally {
    await app.harness.dispose();
  }
});

it("recovers a late result after CLOSE_UNKNOWN without accepting or redelivering", async () => {
  const f = fixture();
  let app = await f.load();
  try {
    const {runId} = await app.harness.callRpc("ship_start_interactive",f.request("auto")) as {runId:string};
    await app.boot(runId);
    const request = JSON.parse(f.delivered[0].prompt.split("\n\n")[0]).request;
    f.lose();
    f.turn(0,"completed",JSON.stringify({request,mode:"solo",reason:"One component",
      team:["conductor"],checks:[],limits:[]}));
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.uncertain).toEqual(["root-execute"]);
    await app.harness.callRpc("ship_reconcile_effect",{runId,effectId:"root-execute",
      revision:(await app.get(runId)).route!.revision,action:"CLOSE_UNKNOWN"});
    expect(await app.get(runId)).toMatchObject({stage:"stopped",route:{closedUnknown:true}});
    f.turn(1,"completed","Old result",true);
    app = f.wrap((await app.harness.reload(plugin)).harness);
    const reconcile = async () => app.harness.callRpc("ship_reconcile_effect",{runId,effectId:"root-execute",
      revision:(await app.get(runId)).route!.revision,action:"RECHECK"});
    await reconcile();
    expect((await app.get(runId)).route?.closedUnknown).toBe(true);
    f.turn(1,"interrupted");
    await reconcile();
    expect(await app.get(runId)).toMatchObject({stage:"stopped",rootThreadId:"root",
      route:{closedUnknown:false,interactiveSolo:{canAccept:false},calls:3}});
    await expect(reconcile()).rejects.toThrow();
    expect(f.delivered).toHaveLength(2);
  } finally {
    await app.harness.dispose();
  }
});

it("keeps mandatory independent review and rejects a change outside the opted-in scope", async () => {
  const f = fixture();
  const app = await f.load();
  try {
    await app.harness.setSettings({routeProjects:JSON.stringify({fixture:{review:true}})});
    const {runId:protectedId} = await app.harness.callRpc("ship_start_interactive",
      f.request("solo")) as {runId:string};
    await expect.poll(async()=>(await app.get(protectedId)).route?.blocked).toContain("независимое ревью");
    expect(f.delivered).toHaveLength(0);
    await app.harness.setSettings({routeProjects:"{}"});
    const input = f.request("solo");
    const {runId} = await app.harness.callRpc("ship_start_interactive",
      {...input,solo:{...input.solo,paths:["other.ts"]}}) as {runId:string};
    await app.boot(runId);
    f.commit("View");
    f.turn(0,"completed");
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.blocked).toContain("выходят за область");
    expect((await app.get(runId)).route?.interactiveSolo?.canAccept).toBe(false);
    expect(f.delivered).toHaveLength(1);
  } finally {
    await app.harness.dispose();
  }
});

it("rejects a forged permission or role override before any root is created", async () => {
  const f = fixture();
  const app = await f.load();
  try {
    const original = f.request("solo");
    await expect(app.harness.callRpc("ship_start_interactive",
      {...original,solo:{...original.solo,permissionMode:"full"}})).rejects.toThrow("сохранёнными");
    await expect(app.harness.callRpc("ship_start_interactive",{
      input:{...original.input,assignments:{conductor:{...original.input.assignments.conductor,permissionMode:"full"}}},
      solo:{...original.solo,permissionMode:"full"},
    })).rejects.toThrow("сохранёнными");
    await app.harness.setSettings({routeCallLimit:1});
    await expect(app.harness.callRpc("ship_start_interactive",original)).rejects.toThrow("Лимита вызовов");
    expect(f.spawns()).toBe(0);
    expect(f.delivered).toHaveLength(0);
  } finally {
    await app.harness.dispose();
  }
});

it("checks the real root profile before the first task and again before accepting the exact SHA", async () => {
  const f = fixture();
  const app = await f.load();
  try {
    const {runId} = await app.harness.callRpc("ship_start_interactive",f.request("solo","PRIVATE FIXTURE TASK")) as {runId:string};
    await expect.poll(async()=>(await app.get(runId)).rootThreadId).toBe("root");
    expect(f.spawn()).toMatchObject({prompt:expect.stringContaining("READY")});
    expect(f.blankRootConfiguration()).toMatchObject({
      tools:[], skills:[], instructions:expect.stringContaining("интерактивного Solo"),
    });
    expect(f.blankRootConfiguration()?.instructions).not.toContain("не меняй код продукта");
    expect(f.spawn()).not.toMatchObject({prompt:expect.stringContaining("PRIVATE FIXTURE TASK")});
    expect(f.delivered).toHaveLength(0);

    f.changeModel("gpt-6-luna");
    f.turn(-1,"completed","READY");
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.blocked).toContain("Настройки корня изменены");
    expect(f.delivered).toHaveLength(0);
    expect((await app.get(runId)).route?.calls).toBe(1);

    f.changeModel("gpt-6.1-terra");
    await app.harness.callRpc("ship_continue_interactive",{runId,revision:(await app.get(runId)).route!.revision});
    expect(f.delivered.map(item=>item.threadId)).toEqual(["root"]);
    expect(f.spawns()).toBe(1);
    const head = f.commit("View");
    f.turn(0,"completed");
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.interactiveSolo?.canAccept).toBe(true);
    const accept = {runId,revision:(await app.get(runId)).route!.revision,head};
    f.changePermission("auto");
    await expect(app.harness.callRpc("ship_accept_interactive",accept)).rejects.toThrow("Настройки корня изменены");
    expect((await app.get(runId)).stage).toBe("blocked");
    f.changePermission("accept-edits");
    await app.harness.callRpc("ship_accept_interactive",accept);
    expect(await app.get(runId)).toMatchObject({stage:"done",rootThreadId:"root",route:{calls:2}});
  } finally {
    await app.harness.dispose();
  }
});

it.each(["stop", "pause"] as const)("rechecks a running root after %s and reload without duplicating or trusting idle", async action => {
  const f = fixture();
  let app = await f.load(true);
  try {
    await app.harness.setSettings({maxActiveRuns:1});
    const {runId} = await app.harness.callRpc("ship_start_interactive",f.request("solo")) as {runId:string};
    await app.boot(runId);
    if (action === "stop") await app.harness.callRpc("ship_stop",{runId});
    else await app.harness.callRpc("ship_system_pause",null);
    expect((await app.get(runId)).route?.uncertain).toEqual(["root-execute"]);
    expect(f.releases()).toBe(0);
    expect(f.stops()).toBe(1);
    if (action === "stop")
      await expect(app.harness.callRpc("ship_start_interactive",f.request("solo"))).rejects.toThrow("слоты");

    f.turn(0,"interrupted","scoped-stop",true);
    f.threadInterruption();
    app = f.wrap((await app.harness.reload(plugin)).harness);
    const recheck = async () => app.harness.callRpc("ship_reconcile_effect",{runId,effectId:"root-execute",
      revision:(await app.get(runId)).route!.revision,action:"RECHECK"});
    await recheck();
    expect((await app.get(runId)).route?.uncertain).toEqual(["root-execute"]);
    expect(f.releases()).toBe(0);
    expect(f.stops()).toBe(1);

    f.turn(0,"interrupted","scoped-stop");
    await recheck();
    expect(await app.get(runId)).toMatchObject({stage:action === "stop" ? "stopped" : "blocked",rootThreadId:"root",
      route:{uncertain:[],calls:2}});
    expect(f.releases()).toBe(1);
    await expect(recheck()).rejects.toThrow();
    expect(f.stops()).toBe(1);
    expect(f.spawns()).toBe(1);
    expect(f.delivered).toHaveLength(1);
  } finally {
    await app.harness.dispose();
  }
});

it("admits only explicit direct Solo with a test-project profile while global adaptive routes stay off", async () => {
  const f = fixture();
  const app = await f.load();
  try {
    await app.harness.setSettings({autoEnabled:false,adaptiveRoutesEnabled:false,roles:"{}",
      routeProjects:JSON.stringify({fixture:{maxCalls:2,interactiveSoloProfile:{
        provider:"codex",model:"gpt-6.1-terra",reasoningLevel:"high",permissionMode:"accept-edits",
      }}})});
    const {input,solo} = f.request("solo");
    await expect(app.harness.callRpc("ship_start",{...input,executionMode:"solo"})).rejects.toThrow(/маршруты/iu);
    await expect(app.harness.callRpc("ship_start_interactive",{input:{...input,executionMode:"auto"},solo})).rejects.toThrow();
    const {runId} = await app.harness.callRpc("ship_start_interactive",{input,solo}) as {runId:string};
    await app.boot(runId);
    expect((await app.get(runId)).route).toMatchObject({maxCalls:2,calls:2,mode:"solo"});
    expect(f.spawns()).toBe(1);
  } finally {
    await app.harness.dispose();
  }
});

it("keeps team instructions out of Solo and permits one confirmed clean retry for the named run", async () => {
  const f = fixture();
  const app = await f.load();
  try {
    const profile = {provider:"codex",model:"gpt-6.1-terra",reasoningLevel:"high",permissionMode:"accept-edits"};
    const policy = (maxCalls:number, retrySoloRunId?:string) => JSON.stringify({fixture:{
      maxCalls,interactiveSoloProfile:profile,retrySoloRunId,
    }});
    await app.harness.setSettings({autoEnabled:false,adaptiveRoutesEnabled:false,routeProjects:policy(2)});
    const {runId} = await app.harness.callRpc("ship_start_interactive",f.request("solo")) as {runId:string};
    await app.boot(runId);
    const metadata = {shipRunId:runId,shipPurpose:"root"};
    const config = await app.harness.resolveAgentConfiguration(makePluginAgentConfigurationContext({
      pluginMetadata:metadata, thread:{id:"root",parentThreadId:null},
      project:{id:"fixture"}, origin:{pluginId:"ship"}, provider:{id:"codex",model:"gpt-6.1-terra"},
    }));
    expect(config).toMatchObject({tools:[],skills:[],instructions:expect.stringContaining("интерактивного Solo")});
    const legacy = await app.harness.resolveAgentConfiguration(makePluginAgentConfigurationContext({
      pluginMetadata:{shipPurpose:"root"}, thread:{id:"legacy",parentThreadId:null},
      project:{id:"fixture"}, origin:{pluginId:"ship"},
    }));
    expect(legacy.instructions).toContain("не меняй код продукта сам");
    f.turn(0,"completed","No changes");
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.blocked).toContain("нет изменений");
    const retry = async () => app.harness.callRpc("ship_continue_interactive",
      {runId,revision:(await app.get(runId)).route!.revision});
    await expect(retry()).rejects.toThrow();
    await app.harness.setSettings({routeProjects:policy(3,"ship-00000000")});
    await expect(retry()).rejects.toThrow();
    await app.harness.setSettings({routeProjects:policy(3,runId)});
    await retry();
    expect(f.delivered.map(item=>item.threadId)).toEqual(["root","root"]);
    expect(f.spawns()).toBe(1);
    expect((await app.get(runId)).route).toMatchObject({calls:3,maxCalls:3});
    const head = f.commit("View");
    f.turn(1,"completed");
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.interactiveSolo?.candidate).toBe(head);
    await expect(retry()).rejects.toThrow();
    expect(f.delivered).toHaveLength(2);
  } finally {
    await app.harness.dispose();
  }
});

it("rejects missing Auto consent and revocation after selection was sent but before activation, even after reload", async () => {
  const f = fixture();
  let app = await f.load();
  try {
    const {confirmAuto,...without} = f.request("auto");
    await expect(app.harness.callRpc("ship_start_interactive",without)).rejects.toThrow("Подтвердите");
    const {runId} = await app.harness.callRpc("ship_start_interactive",{...without,confirmAuto}) as {runId:string};
    await app.boot(runId);
    const request = JSON.parse(f.delivered[0].prompt.split("\n\n")[0]).request;
    await app.harness.callRpc("ship_revoke_auto",{runId,revision:(await app.get(runId)).route!.revision});
    app = f.wrap((await app.harness.reload(plugin)).harness);
    f.turn(0,"completed",JSON.stringify({request,mode:"solo",reason:"One component",
      team:["conductor"],checks:[],limits:[]}));
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.blocked).toContain("Согласие Auto отозвано");
    expect((await app.get(runId)).route).toMatchObject({rootChoice:true,calls:2});
    expect(f.delivered).toHaveLength(1);
  } finally {
    await app.harness.dispose();
  }
});

it("uses the owner's catalog model for interactive Solo without replacing it", async () => {
  const model = "owner-selected-model";
  const f = fixture(model);
  const app = await f.load();
  try {
    const {runId} = await app.harness.callRpc("ship_start_interactive", f.request("solo")) as {runId:string};
    await app.boot(runId);
    expect(f.spawn()).toMatchObject({model, reasoningLevel:"high", permissionMode:"accept-edits"});
    const head = f.commit("View");
    f.turn(0,"completed","Component check passed");
    await app.signal();
    await expect.poll(async () => (await app.get(runId)).route?.interactiveSolo?.candidate).toBe(head);
    const run = await app.get(runId);
    expect(run.route?.interactiveSolo?.reviewBlocked).toMatch(/изоляции|ограниченное назначение/);
    await expect(app.harness.callRpc("ship_review_interactive", {runId,revision:run.route!.revision,head}))
      .rejects.toThrow(/изоляции|ограниченное назначение/);
    expect(f.spawns()).toBe(1);
    expect(f.delivered).toHaveLength(1);
  } finally {
    await app.harness.dispose();
  }
});

it("enables Auto for a single interactive project through the client and leaves queue admission closed", async () => {
  const f = fixture();
  const app = await f.load();
  try {
    await app.harness.setSettings({autoEnabled:false,adaptiveRoutesEnabled:false,
      routeProjects:JSON.stringify({fixture:{maxCalls:3,interactiveSoloProfile:{
        provider:"codex",model:"gpt-6.1-terra",reasoningLevel:"high",permissionMode:"accept-edits",
      }}})});
    const start = f.request("auto");
    await expect(app.harness.callRpc("ship_start_interactive",start)).rejects.toThrow("Auto отключён");
    await app.harness.callRpc("ship_set_project_auto",{projectId:"fixture",enabled:true,confirm:true});
    await expect(app.harness.callRpc("ship_start",start.input)).rejects.toThrow("Auto отключён");
    await expect(app.harness.callRpc("ship_start_interactive",{...start,input:{...start.input,projectId:"foreign"}}))
      .rejects.toThrow();
    const {runId} = await app.harness.callRpc("ship_start_interactive",start) as {runId:string};
    await app.boot(runId);
    const request = JSON.parse(f.delivered[0].prompt.split("\n\n")[0]).request;
    f.turn(0,"completed",JSON.stringify({request,mode:"solo",reason:"Small reversible change",
      team:["conductor"],checks:[],limits:[]}));
    await app.signal();
    await expect.poll(()=>f.delivered.length).toBe(2);
    const head = f.commit("View");
    f.turn(1,"completed","Verified");
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.interactiveSolo?.candidate).toBe(head);
    const run = await app.get(runId);
    await app.harness.callRpc("ship_accept_interactive",{runId,revision:run.route!.revision,head});
    expect(await app.get(runId)).toMatchObject({stage:"done",rootThreadId:"root",route:{mode:"solo",calls:3}});
    expect(f.spawns()).toBe(1);
    await app.harness.callRpc("ship_set_project_auto",{projectId:"fixture",enabled:false,confirm:true});
    await expect(app.harness.callRpc("ship_start_interactive",start)).rejects.toThrow("Auto отключён");
  } finally {
    await app.harness.dispose();
  }
});

it("recovers the original settled Auto decision with prose checks without repeating selection", async () => {
  const f = fixture();
  let app = await f.load();
  try {
    const {runId} = await app.harness.callRpc("ship_start_interactive",f.request("auto")) as {runId:string};
    await app.boot(runId);
    const request = JSON.parse(f.delivered[0].prompt.split("\n\n")[0]).request;
    f.turn(0,"completed",JSON.stringify({request,mode:"solo",reason:"Small change",team:["conductor"],
      checks:["Проверить точный diff"],limits:[]}));
    await app.signal();
    await expect.poll(async()=>(await app.get(runId)).route?.interactiveSolo?.canRecoverAutoChoice).toBe(true);
    app = f.wrap((await app.harness.reload(plugin)).harness);
    const route = (await app.get(runId)).route!;
    expect(route.calls).toBe(2);
    const input = {runId,revision:route.revision};
    await app.harness.callRpc("ship_recover_auto_choice",input);
    expect(f.delivered).toHaveLength(2);
    expect((await app.get(runId)).route?.verificationNotes).toEqual(["Проверить точный diff"]);
    expect(f.delivered[1].prompt).not.toContain("Проверить точный diff");
    expect(f.spawns()).toBe(1);
    await expect(app.harness.callRpc("ship_recover_auto_choice",input)).rejects.toThrow();
    expect(f.delivered).toHaveLength(2);
  } finally {
    await app.harness.dispose();
  }
});
