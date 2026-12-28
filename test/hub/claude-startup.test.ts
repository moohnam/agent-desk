import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync,statSync,truncateSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {Query} from '@anthropic-ai/claude-agent-sdk';
import {ClaudeStartup} from '../../hub/src/runner/claude-startup.ts';

const query=(status:()=>unknown,init:()=>Promise<unknown>=async()=>({}))=>
  ({initializationResult:init,mcpServerStatus:async()=>status()}) as unknown as Query;

const root=mkdtempSync(join(tmpdir(),'claude-startup-')),log=join(root,'mcp-startup.log');
after(()=>rmSync(root,{recursive:true,force:true}));
const lines=()=>readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line));

test('start-up times are numbers; only this machine\'s log names the MCP servers',async()=>{
  let slow='pending',polls=0;
  const secret={config:{type:'stdio',command:'SECRET',args:['SECRET'],env:{TOKEN:'SECRET'}},error:'SECRET',tools:[{name:'SECRET'}]};
  const startup=new ClaudeStartup('desk',log);
  startup.watch(query(()=>{polls++;return [{name:'fast',status:'connected',...secret},{name:'slow',status:slow,...secret},{name:'off',status:'disabled'}];}));
  await delay(50);startup.prompted();const prompt=performance.now();await delay(30);startup.prompted();
  slow='failed';await delay(300);
  const settled=polls;await delay(250);assert.equal(polls,settled,'stops asking once every server has settled');
  const times=startup.finish([{name:'fast',status:'connected'},{name:'slow',status:'failed'},{name:'late',status:'pending'}]);
  assert.deepEqual(Object.keys(times),['initMs','promptMs','requestMs','mcpCount','mcpMaxMs']);
  assert.ok(Object.values(times).every(value=>typeof value==='number'));
  const [{at,sessionId,mcpMs},...more]=lines();
  assert.deepEqual([sessionId,more.length,Object.keys(mcpMs)],['desk',0,['fast','slow','late']]);assert.ok(Date.parse(at));
  assert.ok(times.initMs!<=mcpMs.fast&&mcpMs.fast<mcpMs.slow&&mcpMs.slow<times.requestMs);
  assert.equal(mcpMs.late,null);assert.deepEqual([times.mcpCount,times.mcpMaxMs],[3,mcpMs.slow]);
  assert.ok(times.promptMs!<times.requestMs&&prompt>0);
  assert.ok(!JSON.stringify(times).includes('SECRET')&&!readFileSync(log,'utf8').includes('SECRET'));
  assert.equal(statSync(log).mode&0o777,0o600);
});

test('watching never outlives the start, and its failures stay its own',async()=>{
  let polls=0;
  const startup=new ClaudeStartup('desk',log);
  startup.watch(query(()=>{polls++;return [{name:'x',status:'pending'}];}));
  await delay(20);startup.finish();const before=polls;await delay(300);assert.equal(polls,before);
  const broken=new ClaudeStartup('desk',log);
  broken.watch(query(()=>[],async()=>{throw new Error('closed');}));
  broken.watch({} as Query);
  await delay(10);
  assert.deepEqual(Object.keys(broken.finish()),['requestMs']);
});

test('the log stays bounded, and a start goes on without it',()=>{
  const servers=Array.from({length:150},(_,i)=>({name:`${i}-`.repeat(100),status:'connected'}));
  for(let i=0;i<6;i++){
    assert.equal(new ClaudeStartup('desk',log).finish(servers).mcpCount,150);
    const names=Object.keys(lines().at(-1).mcpMs);
    assert.equal(names.length,100);assert.ok(names.every(name=>name.length<=80));
    truncateSync(log,8*1024*1024);
  }
  new ClaudeStartup('desk',log).finish(servers);
  assert.equal(lines().length,1,'a full log is set aside before the next line');
  assert.equal(readdirSync(root).length,4,'with three older ones kept');
  assert.equal(new ClaudeStartup('desk',join(root,'missing','x.log')).finish(servers).mcpCount,150);
});
