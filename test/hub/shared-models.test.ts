import {test} from 'node:test';
import assert from 'node:assert/strict';
import {RunnerModels,type ModelService} from '../../hub/src/collaboration/execution.ts';
import {LocalProblem} from '../../hub/src/collaboration/runner.ts';
import {SharedModels} from '../../hub/src/shared-models.ts';
import {checkHubToRunner,checkRunnerToHub,type HubToRunner} from '../../shared/protocol.ts';
import type {Settings} from '../../shared/api.ts';
import type {ModelCatalogs} from '../../shared/model-catalog.ts';
import type {SharedModelInfo,SharedModelReply} from '../../shared/shared-model.ts';

const read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
const catalogs:ModelCatalogs={claude:{engine:'claude',...read,models:[{id:'opus-1',label:'Opus',aliases:['opus'],efforts:['low','max'],isDefault:true},{id:'haiku-1',label:'Haiku',aliases:['haiku'],efforts:[]}]}};
const never=new AbortController().signal;

test('고르지 않은 값은 데스크 설정으로 채우고, 설정의 노력은 그 모델에 쓸 수 있을 때만 쓴다',async()=>{
  const settings={claude:{model:'opus',effort:'max'},codex:{model:null,effort:null},agy:{model:null,effort:null},pi:{model:null,effort:null}} as Settings;
  const sent:HubToRunner[]=[];
  const models=new SharedModels({connected:true,handle:m=>{sent.push(m);if(m.type==='shared_model')queueMicrotask(()=>models.accept(m.sessionId,{account:null}));}},()=>settings,()=>catalogs);
  const plan=(choice={})=>models.call({action:'plan',engine:'claude',...choice},never);
  assert.deepEqual([await plan(),sent.length],[{unsupported:true},0]);
  models.supported=true;
  assert.deepEqual(await plan(),{account:null,model:'opus-1',effort:'max'});
  assert.deepEqual(await plan({model:'haiku-1'}),{account:null,model:'haiku-1'});
  assert.deepEqual(await plan({effort:'low'}),{account:null,model:'opus-1',effort:'low'});
  const shown=new RunnerModels({info:()=>models.info(),call:models.call.bind(models)},()=>true);
  settings.claude={model:'haiku',effort:null} as Settings['claude'];
  await shown.fresh();
  assert.deepEqual(shown.catalogs().claude!.models.map(m=>!!m.isDefault),[false,true]);
});

test('연결이 끊기면 계정 확인은 다시 할 수 있고, 실행은 결과를 모르는 것으로 끝낸다',async()=>{
  const sent:HubToRunner[]=[],models=new SharedModels({connected:true,handle:m=>{sent.push(m);}},()=>({codex:{model:null,effort:null}} as Settings),()=>({}));
  models.supported=true;
  const run={action:'run',engine:'claude',folder:'/x/model',account:null,input:'x'} as const;
  const plan=models.call({action:'plan',engine:'codex'},never),one=models.call(run,never);
  assert.equal(models.busy,true);
  models.disconnected();
  assert.deepEqual([await plan,await one,models.busy],[{notStarted:true},{lost:true},false]);
  const stop=new AbortController(),two=models.call(run,stop.signal);
  stop.abort();
  assert.deepEqual(await two,{lost:true});
  const [started,cancel]=sent.slice(-2) as Extract<HubToRunner,{type:'shared_model'}>[];
  assert.deepEqual([cancel.sessionId,cancel.request],[started.sessionId,{action:'cancel'}]);
});

test('모델을 부르지 않은 것이 확실할 때만 다시 시도한다',async()=>{
  const replies:(SharedModelReply|Error)[]=[];
  let calls=0;
  const service:ModelService={info:():SharedModelInfo=>({supported:true,catalogs:{},defaults:{}}),call:async call=>{
    if(call.action==='plan')return {account:null};
    calls++;
    const reply=replies.shift()!;
    if(reply instanceof Error)throw reply;
    return reply;
  }};
  const models=new RunnerModels(service,()=>true);
  const run=async(...answers:(SharedModelReply|Error)[])=>{
    replies.splice(0,9,...answers);calls=0;
    const how=await models.prepare('/x/model',async()=>{throw Error('직접 실행');},'claude',{});
    return how.run('claude',undefined,'x',never,how.choice);
  };
  const refused=Object.assign(Error('fetch failed'),{cause:{code:'ECONNREFUSED'}}),answer={native:'n',output:'답'};
  assert.deepEqual([await run({notStarted:true},refused,answer),calls],[answer,3]);
  for(const bad of [{lost:true} as const,Error('fetch failed')]){
    await assert.rejects(run(bad,answer),e=>e instanceof LocalProblem&&/확인하지 못했습니다/.test(e.message));
    assert.equal(calls,1);
  }
  await assert.rejects(run({problem:'이유'}),e=>e instanceof LocalProblem&&e.message==='이유');
  await assert.rejects(run({}),e=>!(e instanceof LocalProblem));
});

test('러너와 주고받는 형식을 확인한다',()=>{
  const run={action:'run',engine:'claude',folder:'/x/model',account:null,input:'x'};
  const check=(request:object)=>typeof checkHubToRunner({type:'shared_model',sessionId:'s',request});
  assert.deepEqual([check(run),check({action:'cancel'}),check({action:'plan',engine:'pi'})],['object','object','object']);
  for(const bad of [{...run,folder:'x'},{...run,folder:'/x/../y'},{...run,account:'../a'},{...run,input:undefined},{...run,account:undefined},{action:'x',engine:'pi'}])assert.equal(check(bad),'string');
  const report=(value:unknown)=>typeof checkRunnerToHub({type:'shared_model',sessionId:'s',report:value});
  assert.deepEqual([report({native:'n',output:'o'}),report({output:1}),report(null)],['object','string','string']);
});
