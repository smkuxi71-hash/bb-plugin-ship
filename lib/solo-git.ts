import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { inspectGit } from "./route-host";
import { verifyChanges } from "./controls";
import { soloOperationId, soloOperationSchema, type SoloOperation } from "./solo-text";

// Use a private result ref. Neither a checkout nor its index is touched.
export async function applySoloText(cwd: string, input: SoloOperation, publish: boolean) {
  const operation = soloOperationSchema.parse(input);
  const {base, edit} = operation;
  if (cwd !== operation.repoPath || (await realpath(cwd)) !== resolve(cwd)) throw Error("Нужен канонический корень проекта");
  const oid = soloOperationId(operation);
  const ref = `refs/heads/ship/solo-${oid}`;
  const git = (args: string[], stdin?: string) => new Promise<string>((ok, fail) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C",
      GIT_AUTHOR_NAME: "Ship Auto", GIT_AUTHOR_EMAIL: "ship@localhost",
      GIT_COMMITTER_NAME: "Ship Auto", GIT_COMMITTER_EMAIL: "ship@localhost",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    };
    const child = execFile("git", ["--no-replace-objects", "-C", cwd, "-c", "core.hooksPath=/dev/null",
      "-c", "commit.gpgSign=false", ...args], { env, timeout:10000, maxBuffer:128000, encoding:"buffer" },
    (error, stdout) => {
      if (error) return fail(error);
      try { ok(new TextDecoder("utf-8",{fatal:true}).decode(stdout)); }
      catch (decodeError) { fail(decodeError); }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
  if ((await git(["rev-parse","--show-toplevel"])).trim() !== cwd ||
      (await git(["cat-file","-t",base])).trim() !== "commit") throw Error("Не подтверждены корень и база");
  const verify = async (head: string) => {
    const parents = (await git(["rev-list","--parents","-n","1",head])).trim();
    if (parents !== `${head} ${base}` ||
        (await git(["show","-s","--format=%B",head])).trim() !== `Ship Solo ${oid}`)
      throw Error("Результат не принадлежит операции");
    verifyChanges(head, await inspectGit(cwd,base,head), [{kind:"text",...edit}]);
    return {head,ref};
  };
  const existing = (await git(["for-each-ref","--format=%(objectname)",ref])).trim();
  if (existing) return verify(existing);
  if (!publish) return {head:null,ref};

  const entry = (await git(["ls-tree",base,"--",edit.path])).trim();
  const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
  if (!match || match[2] !== edit.path) throw Error("Цель должна быть обычным отслеживаемым файлом");
  if (Number((await git(["cat-file","-s",match[1]])).trim()) > 64000) throw Error("Файл слишком велик");
  const original = await git(["cat-file","blob",match[1]]);
  if (original.includes("\0") || original.split(edit.before).length !== 2) throw Error("Исходный текст должен встречаться один раз");
  const next = original.replace(edit.before,()=>edit.after);
  const blob = (await git(["hash-object","-w","--stdin"],next)).trim();
  const names = edit.path.split("/");
  let replacement = blob;
  // Rebuild only the ancestor trees of the edited file, preserving all other entries.
  for (let depth=names.length-1;depth>=0;depth--) {
    const parent = depth ? `${base}:${names.slice(0,depth).join("/")}` : base;
    const rows=(await git(["ls-tree","-z",parent])).split("\0").filter(Boolean);
    let found = false;
    const entries=rows.map(row=>{
      const tab=row.indexOf("\t");
      if (row.slice(tab+1)!==names[depth]) return row;
      found=true;
      return `${depth===names.length-1 ? "100644 blob" : "040000 tree"} ${replacement}\t${names[depth]}`;
    });
    if (!found) throw Error("Цель исчезла из базового дерева");
    replacement=(await git(["mktree","-z"],entries.join("\0")+"\0")).trim();
  }
  const head=(await git(["commit-tree",replacement,"-p",base,"-m",`Ship Solo ${oid}`])).trim();
  const proof=await verify(head);
  try {
    await git(["update-ref","--stdin"],`start\nverify ${operation.baseRef} ${base}\ncreate ${ref} ${head}\nprepare\ncommit\n`);
  }
  catch (error) {
    const current=(await git(["for-each-ref","--format=%(objectname)",ref])).trim();
    if (current!==head) throw error;
  }
  return proof;
}
