import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { applySoloText } from "../lib/solo-git";
import { codeAssignmentAllowed, soloOperationSchema } from "../lib/solo-text";

it("Solo rejects stale base and verifies an unchanged checkout", async()=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),"ship-solo-stale-")));
  const git=(...args:string[])=>execFileSync("git",["-C",cwd,...args], {
    encoding:"utf8",env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"},
  }).trim();
  git("init","-q","-b","main");
  writeFileSync(join(cwd,"button-label.txt"),"Открыть\n");
  git("add","button-label.txt");
  const commit=(message:string)=>git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm",message);
  commit("Base");
  const input=soloOperationSchema.parse({
    runId:"ship-12345678",request:"92c01bd9-4da8-40dc-a2a4-651ecda166c6",
    projectId:"project",hostId:"host",threadId:"root",repoPath:cwd,
    base:git("rev-parse","HEAD"),baseRef:"refs/heads/main",taskDigest:"1".repeat(64),
    provider:"codex",model:"gpt-6.1-terra",reasoning:"high",
    edit:{path:"button-label.txt",before:"Открыть",after:"Посмотреть"},
  });
  await expect(applySoloText(cwd,{...input,edit:{...input.edit,path:"../button-label.txt"}},true)).rejects.toThrow();
  writeFileSync(join(cwd,"unrelated.txt"),"another owner change\n");
  git("add","unrelated.txt");
  commit("Move main");
  await expect(applySoloText(cwd,input,true)).rejects.toThrow();
  expect((await applySoloText(cwd,input,false)).head).toBeNull();
  expect(git("show","HEAD:button-label.txt")).toBe("Открыть");
  expect(git("status","--porcelain")).toBe("");
});

it("new protected code assignments fail closed without changing provider",()=>{
  expect(codeAssignmentAllowed("codex","gpt-6.1-terra","high",false)).toBe(true);
  expect(codeAssignmentAllowed("codex","gpt-6.2-sol","medium",true)).toBe(true);
  for(const [provider,model,effort] of [
    ["codex","gpt-6.3-astra","high"],
    ["codex","gpt-6-luna","high"],
    ["other","gpt-6.1-terra","high"],
    ["codex","gpt-6.1-terra","medium"],
  ]) expect(codeAssignmentAllowed(provider,model,effort,false)).toBe(false);
});
