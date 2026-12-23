import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {homedir} from "node:os";
import {join} from "node:path";
import {speedSchema} from "./speed";

export async function zcodeSpeed(cwd:string,since:number,db=join(homedir(),".zcode/cli/db/db.sqlite")){
 if(!cwd || !Number.isSafeInteger(since) || since<0)return null;
 // A single local top-level session, anchored to the chip's own checkout and start.
 const pathHex=Buffer.from(cwd).toString("hex");
 const sql=`WITH target AS (
   SELECT id FROM session WHERE directory=CAST(X'${pathHex}' AS TEXT)
   AND time_created>=${since}-2000 AND parent_id IS NULL
   ORDER BY time_created ASC LIMIT 1
 ), samples AS (
   SELECT model_id, output_tokens AS n, completed_at,
          completed_at-first_token_at AS ms, time_to_first_token_ms AS wait
   FROM model_usage WHERE session_id=(SELECT id FROM target)
   AND started_at>=${since}-2000 AND status='completed' AND query_source='main_turn'
   AND first_token_at>=started_at AND completed_at>first_token_at AND output_tokens>0
   AND time_to_first_token_ms>=0
 )
 SELECT samples.model_id AS model, count(*) AS requests, sum(n) AS tokens,
 min(1000.0*n/ms) AS slowest,
 (SELECT 1000.0*t.n/t.ms FROM samples AS t WHERE t.model_id=samples.model_id ORDER BY t.completed_at DESC LIMIT 1) AS latest,
 sum(ms)/1000.0 AS seconds, avg(wait)/1000.0 AS ttft,
 1000.0*sum(n)/sum(ms) AS tps, max(completed_at) AS last
 FROM samples GROUP BY model_id ORDER BY last DESC LIMIT 1`;
 try{
  const {stdout}=await promisify(execFile)("/usr/bin/sqlite3",["-readonly","-json",db,sql],{timeout:2200,maxBuffer:16384});
  const [row]=JSON.parse(stdout||"[]");
  return row?speedSchema.parse({...row,estimated:false}):null;
 }catch{return null}
}
