// 실행: node perf-bench/question-state.mjs [--count=80000] [--runs=20]
// 실제 Store와 taskView를 사용한다. 이전의 중복 조회·인덱스 부재 조건만 대조한다.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../hub/src/db.ts';
import { Hub } from '../hub/src/hub.ts';
import { SkillStore } from '../hub/src/skills.ts';
const arg=(name,fallback)=>Number(process.argv.find(a=>a.startsWith(`--${name}=`))?.split('=')[1]??fallback);
const count=arg('count',80000),runs=arg('runs',20);
if(!Number.isInteger(count)||count<1000||count>200000||!Number.isInteger(runs)||runs<1||runs>100)throw Error('count=1000..200000, runs=1..100');
const dir=mkdtempSync(join(tmpdir(),'desk-question-bench-')),store=new Store(join(dir,'bench.db'));
let core;
try{
 const now='2026-01-01T00:00:00Z';
 store.createProject({id:'p',name:'bench',root_path:dir,created_at:now});
 const task=store.createTask({id:'t',project_id:'p',title:'bench',status:'running',checkpoint_md:null,created_by:'bench',created_at:now,updated_at:now});
 store.createSession({id:'s',task_id:'t',engine:'codex',engine_session_id:null,cwd:dir,source:'app',status:'running',runner_id:'bench',created_at:now,permission_mode:'default',model:null,effort:null});
 store.database.exec('BEGIN');
 const put=store.database.prepare('INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES(?,?,?,?,?)');
 for(let i=1;i<=count;i++)put.run('s','t',now,i===Math.floor(count/2)?'user':'assistant',JSON.stringify({text:'fixture',...(i%100===0&&i!==Math.floor(count/2)?{questions:[{question:'fixture'}]}:{})}));
 store.database.exec('COMMIT');
 store.enqueue({id:'q',task_id:'t',session_id:'s',text:'queued',body:'queued',skills:[],mode:null,created_at:now,async_question_watermark:Math.floor(count*0.75)});
 core=new Hub(store,{skills:new SkillStore(join(dir,'skills')),runner:()=>({connected:false,id:null,engines:new Set(),has:()=>false,handle:()=>{}})});
 const measure=fn=>{for(let i=0;i<3;i++)fn();const start=performance.now();for(let i=0;i<runs;i++)fn();return (performance.now()-start)/runs;};
 const expected=core.taskView(task);
 store.database.exec('DROP INDEX event_turn_input');
 const previousQueryShapeMs=measure(()=>{core.taskView(task);store.openAsyncQuestions('t','s');});
 store.database.exec("CREATE INDEX event_turn_input ON event(task_id,session_id,id DESC) WHERE kind='user' AND json_valid(payload_json) AND COALESCE(json_extract(payload_json,'$.continues_turn'),0)!=1");
 const currentMs=measure(()=>core.taskView(task));
 assert.deepEqual(core.taskView(task),expected);
 console.log(JSON.stringify({count,runs,previousQueryShapeMs,currentMs,ratio:currentMs/previousQueryShapeMs,pending:expected.pending_asks.length,reserved:expected.queued[0].async_question_ids.length},null,2));
}finally{core?.dispose();store.database.close();rmSync(dir,{recursive:true,force:true});}
