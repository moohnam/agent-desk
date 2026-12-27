import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import type {Query} from '@anthropic-ai/claude-agent-sdk';
import {ClaudeStartup} from '../../hub/src/runner/claude-startup.ts';

const query=(status:()=>unknown,init:()=>Promise<unknown>=async()=>({}))=>
  ({initializationResult:init,mcpServerStatus:async()=>status()}) as unknown as Query;

test('start-up times name each MCP server and carry nothing else about it',async()=>{
  let slow='pending',polls=0;
  const secret={config:{type:'stdio',command:'SECRET',args:['SECRET'],env:{TOKEN:'SECRET'}},error:'SECRET',tools:[{name:'SECRET'}]};
  const startup=new ClaudeStartup();
  startup.watch(query(()=>{polls++;return [{name:'fast',status:'connected',...secret},{name:'slow',status:slow,...secret},{name:'off',status:'disabled'}];}));
  await delay(50);startup.prompted();const prompt=performance.now();await delay(30);startup.prompted();
  slow='failed';await delay(300);
  const settled=polls;await delay(250);assert.equal(polls,settled,'stops asking once every server has settled');
  const times=startup.finish([{name:'fast',status:'connected'},{name:'slow',status:'failed'},{name:'late',status:'pending'}]);
  assert.deepEqual(Object.keys(times),['initMs','promptMs','requestMs','mcpMs']);
  assert.deepEqual(Object.keys(times.mcpMs!),['fast','slow','late']);
  assert.ok(times.initMs!<=times.mcpMs!.fast!&&times.mcpMs!.fast!<times.mcpMs!.slow!&&times.mcpMs!.slow!<times.requestMs);
  assert.equal(times.mcpMs!.late,null);
  assert.ok(times.promptMs!<times.requestMs&&prompt>0);
  assert.ok(!JSON.stringify(times).includes('SECRET'));
});

test('watching never outlives the start, and its failures stay its own',async()=>{
  let polls=0;
  const startup=new ClaudeStartup();
  startup.watch(query(()=>{polls++;return [{name:'x',status:'pending'}];}));
  await delay(20);startup.finish();const before=polls;await delay(300);assert.equal(polls,before);
  const broken=new ClaudeStartup();
  broken.watch(query(()=>[],async()=>{throw new Error('closed');}));
  broken.watch({} as Query);
  await delay(10);
  assert.deepEqual(Object.keys(broken.finish()),['requestMs']);
  const many=new ClaudeStartup().finish(Array.from({length:50},(_,i)=>({name:`${i}-`.repeat(100),status:'connected'})));
  assert.equal(Object.keys(many.mcpMs!).length,20);
  assert.ok(Object.keys(many.mcpMs!).every(name=>name.length<=80));
});
