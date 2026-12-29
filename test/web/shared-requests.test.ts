import {test} from 'node:test';
import assert from 'node:assert/strict';
import {myRunning,SHARED_TAGS,sharedPlan} from '../../web/src/sharedPlan.ts';
import {writeTagEdit} from '../../web/src/writeTag.ts';
import {readSharedRequest} from '../../shared/shared-request.ts';
import {modelReference,parseComposeTarget} from '../../shared/compose.ts';
import {projectAddress} from '../../web/src/projectAddress.ts';
import {codexCatalog} from '../../hub/src/runner/model-catalog.ts';
import {catalogModelTags} from '../../shared/model-catalog.ts';
import {choiceProblem,modelId} from '../../hub/src/collaboration/engines.ts';
import {sharedBody,sharedTarget} from '../../web/src/sharedTarget.ts';
import {sharedOutcome} from '../../web/src/notifyTasks.ts';
import type {SharedEngines} from '../../shared/collaboration.ts';

const editor={role:'Editor' as const},viewer={role:'Viewer' as const};
const engines:SharedEngines={engineChoice:true,engines:[
  {engine:'codex',label:'Codex',available:false,reason:'없음',modelShared:true,models:[{id:'gpt-6.1-sol',label:'Sol',efforts:['low','ultra'],isDefault:true}]},
  {engine:'claude',label:'Claude',available:true,modelShared:true,models:[{id:'opus-1',label:'Opus',efforts:['low','high'],isDefault:true},{id:'claude-haiku-1',label:'Haiku',efforts:['low','high']}]},
  {engine:'pi',label:'Pi',available:true,modelShared:false,models:[{id:'local',label:'로컬',efforts:[]}]}]};
const plan=(text:string,choice={},project:typeof editor|typeof viewer=editor)=>sharedPlan(text,choice,project,{engines});

test('쓰기는 글 맨 앞의 #write로만 되고, 이 기기에 남은 예전 쓰기 선택은 읽지 않는다',()=>{
  const old={write_epoch:3} as object,read=plan('고쳐 주세요',old),typed=plan('#write 고쳐 주세요');
  assert.deepEqual([read.write,read.body.shown_write],[false,false]);
  assert.deepEqual([typed.write,typed.body.shown_write],[true,true]);
  for(const {body} of [read,typed])assert.ok(!('write' in body)&&!('write_epoch' in body));
  assert.match(plan('#write 고쳐 주세요',{},viewer).problem!,/Viewer/);
  for(const text of ['본문 속 #write 는 글이다','    #write 코드','`#write` 고쳐','> #write 고쳐'])assert.equal(plan(text).write,false,text);
});

test('태그만 쓴 요청은 보내지 못하지만, 잘못된 것이 있을 때만 이유를 알린다',()=>{
  for(const text of ['','#write','#write ','#haiku #high ','#write\n']){const x=plan(text);assert.ok(x.problem,text);assert.equal(x.fault,undefined,text);}
  for(const [text,why] of [['#agy ',/사용할 수 없습니다/],['#codex ',/없음/],['#write #auto',/하나씩 승인/]] as const){const x=plan(text);assert.match(x.fault!,why);assert.equal(x.problem,x.fault);}
  assert.match(plan('#write ',{},viewer).fault!,/Viewer/);
  assert.equal(plan('봐 주세요').problem,undefined);assert.equal(plan('봐 주세요',{engine:'codex'}).fault,'없음');
});

/** The hub's rules for what the page sends, from `adapter.ts`. */
const asHub=({body}:ReturnType<typeof plan>)=>{
  const read=readSharedRequest(body.text,{write:false,role:'Editor',engines:['codex','claude','pi']});
  const engine=read.engine??body.engine,same=engine===body.engine&&read.model===undefined;
  return [engine,(read.model&&(modelReference(read.model)?.id??read.model))??(same?body.model:undefined),read.effort??(same?body.effort:undefined),read.write];
};
test('태그로 고른 엔진·모델·강도는 이어지고, 허브도 화면이 보인 것과 같게 읽는다',()=>{
  const kept={engine:'claude' as const,model:'opus-1',effort:'low'};
  const at=(text:string,choice={})=>{const x=plan(text,choice);assert.deepEqual(asHub(x),[x.engine,x.model,x.effort,x.write],text);return [x.engine,x.model,x.effort];};
  assert.deepEqual(at('봐 주세요',kept),['claude','opus-1','low']);
  assert.deepEqual(at('#write 고쳐 주세요',kept),['claude','opus-1','low']);
  assert.deepEqual(at('#high 봐 주세요',kept),['claude','opus-1','high']);
  assert.deepEqual(at('#haiku 봐 주세요',kept),['claude','claude-haiku-1','low'],'모델만 바꾸면 강도는 남는다');
  assert.deepEqual(at('#write #haiku\n\n    코드',kept),['claude','claude-haiku-1','low']);
  assert.deepEqual(at('#codex 봐 주세요',kept),['codex',undefined,undefined],'다른 엔진에는 앞의 모델과 강도를 쓰지 않는다');
  assert.deepEqual(at('#sol #ultra 봐 주세요',kept),['codex','gpt-6.1-sol','ultra']);
  assert.equal(plan('봐 주세요',kept).keep,undefined);assert.deepEqual(plan('#low 봐 주세요',kept).keep,kept);
  assert.equal(plan('#pi 봐 주세요',{last:{engine:'claude',model:'opus-1'}}).changed,true);
  assert.equal(plan('봐 주세요').engine,'claude','쓸 수 있는 첫 엔진');
  assert.equal(plan('봐 주세요',{engine:'codex'}).problem,'없음');
  assert.match(plan('#agy 봐 주세요').problem!,/사용할 수 없습니다/);
  assert.ok(sharedPlan('글',{},editor,{}).problem,'엔진을 알기 전에는 보내지 않는다');
  assert.equal(sharedPlan('글',{model:'opus-1'},editor,{engines:{...engines,engineChoice:false}}).body.model,undefined);
});

test('이어받은 강도는 새 모델이 지원하는 가장 가까운 값으로 바뀌고, 화면·전송·저장이 같다',()=>{
  const models=[{id:'claude-opus-9',label:'Opus 9',aliases:['opus'],efforts:['low','high','max'],isDefault:true},{id:'claude-haiku-8',label:'Haiku 8',efforts:['max']},
    {id:'claude-haiku-9',label:'Haiku 9',aliases:['haiku'],efforts:['low']},{id:'claude-nova-9',label:'Nova 9',aliases:['nova'],efforts:[]}];
  const modelTags={nova:'model:claude:claude-nova-9','claude-haiku-9':'model:claude:claude-haiku-9'} as const,lists=[{claude:{engine:'claude',models,checkedAt:'2026-01-01',updatedAt:'2026-01-01'}}] as never;
  const listed={engineChoice:true,engines:[{engine:'claude',label:'Claude',available:true,modelShared:true,models}]} as never;
  const at=(text:string,choice:object)=>{
    const x=sharedPlan(text,choice,editor,{engines:listed,modelTags,lists}),{body}=x;
    const read=readSharedRequest(body.text,{write:false,role:'Editor',engines:['claude'],modelTags}),same=read.model===undefined;
    const model=read.model??(same?body.model:undefined),effort=read.effort??(same?body.effort:undefined);
    if(!x.problem){
      assert.equal(choiceProblem('claude',{model:model?.replace('model:claude:',''),effort},(lists as object[])[0],true),undefined,text);
      assert.deepEqual([model?.replace('model:claude:',''),effort,read.write],[x.model,x.effort,x.write],text);
      assert.equal(x.runs.endsWith(' · '+x.effort),x.effort!==undefined,text);
    }
    return x;
  };
  const high={engine:'claude',effort:'high'};
  assert.equal(at('#haiku 봐',high).effort,'low');assert.equal(at('#claude-haiku-9 봐',high).effort,'low');
  assert.equal(at('#nova 봐',high).effort,undefined);assert.equal(at('#opus 봐',high).effort,'high');
  // What was chosen stays, as in the desk's own threads: another model may support it again.
  assert.equal(at('#haiku 봐',high).keep!.effort,'high');
  const old=at('#write 봐',{...high,model:'haiku'});assert.deepEqual([old.effort,old.keep],['low',undefined]);
  const none=at('봐',{...high,model:'claude-nova-9'});assert.deepEqual([none.effort,none.keep],[undefined,undefined]);
  assert.equal(at('봐',{engine:'claude',effort:'xhigh'}).effort,'high');
  // A tag of this text: near enough for a family, refused for an exact model, as in the desk's own threads.
  assert.equal(at('#write #haiku #high 봐 #low',{}).effort,'low');assert.equal(at('#high\n\n    코드',{model:'haiku'}).effort,'low');
  assert.match(at('#claude-haiku-9 #high 봐',{}).problem!,/high effort를 지원하지 않습니다/);
  assert.match(at('#high 봐',{model:'claude-nova-9'}).problem!,/지원하지 않습니다/);
  const gone=sharedPlan('봐',{engine:'claude',model:'claude-gone-1',effort:'high'},editor,{engines:listed,lists});
  assert.equal(gone.effort,'high','목록에 없는 모델은 그대로');assert.match(gone.problem!,/claude-gone-1 모델이 없습니다/);
});

test('자동 완성에 나오는 모델 태그는 모두 화면에 보인 모델로 허브를 통과한다',()=>{
  const row=(id:string,more={})=>({id,displayName:id,supportedReasoningEfforts:['low','high'],...more});
  const codex=codexCatalog([row('gpt-6-sol'),row('gpt-6.1-sol',{isDefault:true}),row('gpt-6.1-astra'),row('gpt-6.1-terra'),row('gpt-6.1-luna')]);
  const claude=['opus','sonnet','haiku'].flatMap(name=>[{id:`claude-${name}-8`,label:name+' 8',efforts:['max']},{id:`claude-${name}-9`,label:name+' 9',aliases:[name],efforts:['low','high'],...(name==='opus'&&{isDefault:true})}]);
  const list=(engine:string,models:object[])=>({engine,models,checkedAt:'2026-01-01',updatedAt:'2026-01-01'});
  const world=(codex:object[])=>{
    const catalogs={claude:list('claude',claude),codex:list('codex',codex)} as never;
    // As the hub lists them: without the short names.
    const rows=(models:any[])=>models.map(({aliases:_,...m})=>m);
    const engines={engineChoice:true,engines:[['claude',claude],['codex',codex]].map(([engine,models])=>({engine,label:'',available:true,modelShared:true,models:rows(models as object[])}))} as never;
    return {catalogs,known:{engines,modelTags:catalogModelTags([catalogs]),lists:[catalogs]}};
  };
  const now=world(codex);
  const passes=(text:string,choice:object,{catalogs,known}:ReturnType<typeof world>)=>{
    const x=sharedPlan(text,choice,editor,known),read=readSharedRequest(x.body.text,{write:false,role:'Editor',engines:['codex','claude','pi'],modelTags:catalogModelTags([catalogs])});
    assert.equal(x.problem,undefined,text);
    const engine=read.engine??x.body.engine,same=engine===x.body.engine&&!read.model,name=read.model?modelReference(read.model)?.id??read.model:same?x.body.model:undefined;
    const model=name&&modelId(engine,name,catalogs),effort=read.effort??(same?x.body.effort:undefined);
    assert.equal(choiceProblem(engine,{model,effort},catalogs,true),undefined,text);
    assert.deepEqual([engine,model,effort,read.write],[x.engine,x.model,x.effort,x.write],text);
    return x;
  };
  const tags=SHARED_TAGS.map(t=>t.tag).filter(tag=>['opus','sonnet','haiku','sol','astra','terra','luna'].includes(tag));
  assert.equal(tags.length,7);
  for(const lists of [now.known.lists,[]])for(const tag of tags){
    const w={...now,known:{...now.known,lists}},first=passes(`#write #${tag} #high 고쳐`,{},w);
    // The thread keeps the name, and the next request runs the same model.
    assert.equal(first.keep!.model,tag);
    const next=passes('봐',{...first.keep,last:{engine:first.engine,model:first.model}},w);
    assert.deepEqual([next.model,next.effort,next.changed,next.keep],[first.model,first.effort,false,undefined],tag);
    assert.match(first.model!,/-(9|6\.1-\w+)$/,tag);
  }
  // Before the desk's lists are there, the newest of a family runs, in whatever order they come.
  const ids=['claude-opus-4-20250514','claude-opus-4-9','claude-opus-4-10-20260101','claude-opus-4-5-20251101'];
  const rows=ids.map(id=>({id,label:id,efforts:id.includes('4-10')?['low','high']:['low']}));
  const early={engines:{engineChoice:true,engines:[{engine:'claude',label:'',available:true,modelShared:true,models:rows}]}} as never;
  const soon=sharedPlan('봐',{engine:'claude',model:'opus',effort:'high'},editor,early);
  assert.deepEqual([soon.model,soon.effort,soon.keep],['claude-opus-4-10-20260101','high',undefined]);
  // Code after a tag keeps its indent, whether the tag is taken out for its model or for its effort.
  const code='\n\n    if x:\n        y()';
  for(const [text,choice] of [['#opus',{}],['#sol',{}],['#opus #write',{}],['#max',{engine:'claude',model:'haiku'}],['#opus #max',{}],['#low',{}]] as const){
    const x=passes(text+code,choice,now),hub=readSharedRequest(x.body.text,{write:false,role:'Editor',engines:['codex','claude','pi']});
    assert.equal(hub.text,(x.write?'#write\n\n':'')+code.slice(2),text);
  }
  // A newer model of the family is followed, and said to be another; what an earlier version kept is not.
  const later=world([...codex,...codexCatalog([row('gpt-7-sol')])]),kept={engine:'codex',model:'sol'};
  assert.deepEqual((({model,changed})=>[model,changed])(passes('봐',{...kept,last:{engine:'codex',model:'gpt-6.1-sol'}},later)),['gpt-7-sol',true]);
  assert.equal(passes('봐',{...kept,last:{engine:'codex',model:'sol'}},now).changed,false);
  assert.equal(passes('봐',{engine:'codex',model:'gpt-6.1-sol'},later).model,'gpt-6.1-sol');
  // Without the desk's own lists, an exact tag is still read as the hub reads it.
  assert.equal(passes('#gpt-6.1-luna 봐',{},{...now,known:{engines:now.known.engines,modelTags:{},lists:[]}}).model,'gpt-6.1-luna');
  // Listed by the desk before the shared part has read it again.
  assert.equal(passes('#gpt-7-sol 봐',{},{catalogs:later.catalogs,known:{...later.known,engines:now.known.engines}}).model,'gpt-7-sol');
  assert.match(sharedPlan('#luna 봐',{},editor,world(codex.slice(0,2)).known).problem!,/모델이 없습니다/);
  assert.match(sharedPlan('#sol 봐',{},editor,world([]).known).problem!,/확인하고 있습니다/);
});

test('Pi는 설정의 모델과 강도만 쓰고, 예전에 고른 값은 보내지 않는다',()=>{
  const old={engine:'pi' as const,model:'local',effort:'high'},unset=plan('봐 주세요',old);
  assert.deepEqual([unset.body.model,unset.body.effort,unset.model],[undefined,undefined,undefined]);
  assert.match(unset.problem!,/설정 → 에이전트 실행/);
  const [codex,claude,pi]=engines.engines,ready={...engines,engines:[codex,claude,{...pi,models:[{...pi.models[0],isDefault:true}]}]};
  assert.equal(sharedPlan('봐 주세요',old,editor,{engines:ready}).problem,undefined);
  assert.match(sharedPlan('#high 봐 주세요',old,editor,{engines:ready}).problem!,/설정 → 에이전트 실행에서만/);
});

test('권한 버튼은 맨 앞의 #write만 넣고 빼며, 켰다 끄면 원래 글이 된다',()=>{
  const writes=(body:string)=>plan(body).write;
  const press=(text:string,bodyOf:(text:string)=>string|undefined=t=>t)=>{const e=writeTagEdit(text,bodyOf,plan);return e?text.slice(0,e.from)+e.insert+text.slice(e.to):text;};
  for(const text of ['','고쳐 주세요','  들여 쓴 글','\n\n글','#opus #high 고쳐','#없는태그 고쳐','본문 속 #write 는 글','`#write` 고쳐','    #write 코드','```\n#write\n```\n고쳐','> #write 인용']){
    const on=press(text);
    assert.equal(writes(on),true,text);assert.equal(press(on),text);
    // What the server gets is the same request, now with the right to write.
    const sent=(t:string)=>readSharedRequest(t,{write:true,role:'Editor',engines:['claude']}).text.replace(/^#write\s+/,'');
    assert.equal(sent(on),sent(text),text);
  }
  const off:[string,string][]=[['#write',''],['#opus #write 고쳐','#opus 고쳐'],['#write #write 고쳐','고쳐'],['#opus #write\n고쳐 #write 는','#opus\n고쳐 #write 는'],
    ['#WRITE `#write` 고쳐','`#write` 고쳐'],['#write\n\n    코드','    코드']];
  for(const [text,wanted] of off)assert.equal(press(text),wanted);
  // In the new work drawer it goes after the project or folder, wherever that is.
  const mention=(text:string)=>parseComposeTarget(text).text,folder=(text:string)=>projectAddress(text)?.message;
  const drawer:[string,string][]=[['@공유 할 일','@공유 #write 할 일'],['#opus @공유 할 일','#opus @공유 #write 할 일'],['@공유#3\n할 일','@공유#3 #write\n할 일'],
    ['@공유 ```\n코드\n```','@공유  #write\n\n ```\n코드\n```'],['@공유\n\n```\n코드\n```','@공유 #write\n\n```\n코드\n```'],
    ['@공유\n```\n코드\n```','@공유 #write\n```\n코드\n```'],['@공유 \n\n```\n코드\n```','@공유  #write\n\n \n\n```\n코드\n```'],
    ['@공유    #write 코드','@공유  #write\n\n    #write 코드'],['@공유  두 칸','@공유 #write  두 칸']];
  const folders:[string,string][]=[['host:~/quick 할 일','host:~/quick #write 할 일'],['host:~/quick ```\n코드\n```','host:~/quick  #write\n\n ```\n코드\n```'],
    ['host:~/quick\n\n```\n코드\n```','host:~/quick #write\n\n```\n코드\n```']];
  for(const [cases,bodyOf] of [[drawer,mention],[folders,folder]] as const)for(const [text,wanted] of cases){
    assert.equal(press(text,bodyOf),wanted);
    assert.equal(writes(bodyOf(wanted)!),true,wanted);assert.equal(press(wanted,bodyOf),text);
  }
  assert.equal(press('@공유',mention),'@공유 #write ');assert.equal(press('#write @공유 고쳐',mention),'@공유 고쳐');
  // A `#` right after the project's name.
  assert.equal(press('@공유#write 고쳐',mention),'@공유 고쳐');assert.equal(press('@공유#write',mention),'@공유');
  assert.equal(press('#opus @공유#write #write 고쳐',mention),'#opus @공유 고쳐');
  assert.equal(press('@공유# 할 일',mention),'@공유 #write # 할 일');assert.equal(press('@공유 #write # 할 일',mention),'@공유 # 할 일');
  assert.equal(press('@공유#',mention),'@공유 #write #');
  // An edit that would not do what the button says is not made.
  assert.equal(writeTagEdit('고쳐',t=>t==='고쳐'?t:undefined,plan),undefined);
  assert.equal(writeTagEdit('고쳐',t=>t,()=>plan('고쳐')),undefined);
  // The spaces around it tell a tag from code, which stays what it was.
  const asked=(body:string)=>{const {engine,asks}=plan(body);return [engine,asks];};
  const spaced:[string,(text:string)=>string|undefined,string][]=[['host:~/quick    #codex 고쳐',folder,'host:~/quick #write    #codex 고쳐'],['@공유\n    #codex 고쳐',mention,'@공유  #write\n\n\n    #codex 고쳐'],['host:~/quick\n\n    #codex 고쳐',folder,'host:~/quick\n\n    #write #codex 고쳐'],['@공유 \t#codex 고쳐',mention,'@공유  #write\n\n \t#codex 고쳐'],

    ['#write     #codex 고쳐',t=>t,'#codex 고쳐'],['#write\n    #codex 고쳐',t=>t,'#codex 고쳐'],['@공유 #write    #codex 고쳐',mention,'@공유 #codex 고쳐'],['@공유 #write\t#codex 고쳐',mention,'@공유 #codex 고쳐']];
  for(const [text,bodyOf,wanted] of spaced){
    assert.equal(press(text,bodyOf),wanted);assert.deepEqual(asked(bodyOf(wanted)!),asked(bodyOf(text)!),text);
    if(!text.includes('#write'))assert.equal(press(wanted,bodyOf),text);
  }
  // Without it this would be a note.
  const shared={project:{id:'p',name:'공유'}} as never,note='@공유 #write #note 회의';
  assert.equal(sharedBody(note,shared),' #write #note 회의');assert.equal(press(note,t=>sharedBody(t,shared)),note);
  assert.equal(sharedBody('@다른 고쳐',shared),undefined);assert.equal(sharedBody('@공유#3 고쳐',shared),undefined);
});

test('중단할 수 있는 것은 실행 중인 내 요청뿐이다',()=>{
  const r=(seq:number,author:string,state:string)=>({seq,author,state,engine:'claude',write:false}) as never;
  assert.equal(myRunning({requests:[r(1,'b','running'),r(2,'a','queued')]},'a'),undefined);
  assert.equal(myRunning({requests:[r(1,'a','running'),r(2,'b','queued')]},'a')?.seq,1);
  assert.equal(myRunning({requests:[r(1,'b','running')]},undefined),undefined);
});

test('이름만으로는 모든 목록이 도착하고 하나로 정해질 때만 공유 프로젝트로 보낸다',()=>{
  const mine={id:'p1',name:'공유'},far={id:'w:s:p2',name:'공유',shared:{}},sources=[{id:'s',name:'서버',shared:{state:'ready'}}];
  const at=(text:string,projects:object[],available:string[],target?:string)=>sharedTarget(text,{projects:projects as never,
    tasks:[{id:'w:s:t',project_id:'w:s:p2',seq:3}] as never,target,sources:sources as never,available:new Set(available)}) as any;
  assert.equal(at('@공유 해 줘',[far],['','s']).project,far);
  assert.equal(at('@공유 해 줘',[far],['','s']).body.trim(),'해 줘');
  assert.equal(at('@공유#3 해 줘',[far],['','s']).task.id,'w:s:t');
  assert.match(at('@공유#4 해 줘',[far],['','s']).problem,/없습니다/);
  assert.match(at('@공유 해 줘',[far],['s']).problem,/아직/);
  assert.match(at('@공유 해 줘',[mine,far],['','s']).problem,/같은 이름/);
  assert.equal(at('@공유 해 줘',[mine],['']),undefined);
  assert.equal(at('@공유 해 줘',[mine,far],['s'],'s').project,far);
  assert.equal(at('@공유 해 줘',[mine,far],['','s'],''),undefined);
  assert.match(at('@없음 해 줘',[mine,far],['','s'],'s').problem,/없습니다/);
  assert.match(at('@공유 #note 메모',[far],['','s']).problem,/메모/);
  assert.equal(at('@공유 #write 고쳐',[far],['','s']).body.trim(),'#write 고쳐');
});

test('알림은 내 요청의 완료와 실패만 고른다',()=>{
  const e=(kind:string,shared:object,state?:string)=>({kind,payload:{state,shared}}) as never;
  assert.deepEqual(sharedOutcome(e('assistant',{seq:1,mine:true})),{seq:1,failed:false});
  assert.deepEqual(sharedOutcome(e('status',{seq:1,mine:true},'error')),{seq:1,failed:true});
  assert.equal(sharedOutcome(e('status',{seq:1,mine:true},'interrupted')),undefined);
  assert.equal(sharedOutcome(e('assistant',{seq:1})),undefined);
  assert.equal(sharedOutcome(null),undefined);
});

test('접수됐을 수 있는 요청의 ID는 사용자가 새 요청이라고 할 때까지 바뀌지 않는다',async t=>{
  // Drafts save themselves when the page closes.
  const had=globalThis.addEventListener;
  globalThis.addEventListener??=()=>{};t.after(()=>{globalThis.addEventListener=had;});
  const {forgetOperation,beginOperation,refuseOperation,editOperation}=await import('../../web/src/sharedSend.ts');
  const send=(text:string)=>beginOperation('send',text),refuse=(unsure:boolean)=>refuseOperation('send',unsure);
  // Surely refused: the same text keeps the ID once, for the thread that may have been made.
  const first=send('글');
  assert.equal(first.unsure,false);
  refuse(false);assert.deepEqual(send('글'),{id:first.id,unsure:false,edited:false});
  refuse(false);const second=send('글');assert.notEqual(second.id,first.id);
  refuse(false);const other=send('다른 글');assert.notEqual(other.id,second.id);
  // No answer: however often it is refused then, and whatever is written, the ID stays.
  for(const text of ['다른 글','다른 글','고친 글','다른 글']){
    assert.deepEqual(send(text),{id:other.id,unsure:true,edited:false});
    refuse(true);
  }
  // Written again: from then on the same text may be meant as another request.
  editOperation('send');
  for(let i=0;i<2;i++)assert.deepEqual(send('다른 글'),{id:other.id,unsure:true,edited:true});
  forgetOperation('send');
  assert.notEqual(send('다른 글').id,other.id);
  forgetOperation('send');
});

test('선택을 300개까지만 기억해도 쓰던 글이 있는 스레드의 선택은 남긴다',async t=>{
  const had=globalThis.addEventListener,storage=Object.getOwnPropertyDescriptor(globalThis,'localStorage'),items=new Map<string,string>();
  globalThis.addEventListener??=()=>{};
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:(key:string)=>items.get(key)??null,setItem:(key:string,value:string)=>void items.set(key,value)}});
  t.after(()=>{globalThis.addEventListener=had;if(storage)Object.defineProperty(globalThis,'localStorage',storage);else delete (globalThis as {localStorage?:unknown}).localStorage;});
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {getSharedChoice,setSharedChoice}=await import('../../web/src/sharedChoice.ts'),{changeSharedDraft}=await import('../../web/src/sharedDraft.ts');
  const chosen={engine:'claude' as const,model:'opus-1',last:{engine:'claude' as const,model:'opus-1'}};
  for(const id of ['w:s:written','w:s:sent']){setSharedChoice(id,chosen);changeSharedDraft(id,{text:'쓰던 글'});}
  changeSharedDraft('w:s:sent',{text:''});
  for(let i=0;i<301;i++){t.mock.timers.tick(1);setSharedChoice('w:s:'+i,{engine:'codex'});}
  assert.partialDeepStrictEqual(getSharedChoice('w:s:written'),chosen);
  assert.deepEqual(getSharedChoice('w:s:sent'),{});
  assert.deepEqual(getSharedChoice('w:s:0'),{});assert.equal(getSharedChoice('w:s:300').engine,'codex');
  assert.equal(Object.keys(JSON.parse(items.get('agent-desk.sharedChoices.v1')!)).length,301);
  changeSharedDraft('w:s:written',{text:''});
});

test('저장 공간이 가득 차도 다른 스레드에서 고르는 순간 앞의 선택이 풀리지 않는다',async t=>{
  const had=globalThis.addEventListener,storage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');let full=true,saved='{}';
  globalThis.addEventListener??=()=>{};
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>saved,setItem:(_:string,value:string)=>{if(full)throw Error('quota');saved=value;}}});
  t.after(()=>{globalThis.addEventListener=had;if(storage)Object.defineProperty(globalThis,'localStorage',storage);else delete (globalThis as {localStorage?:unknown}).localStorage;});
  const {getSharedChoice,setSharedChoice}=await import('../../web/src/sharedChoice.ts');
  setSharedChoice('w:s:full-a',{engine:'codex'});setSharedChoice('w:s:full-b',{engine:'pi'});
  assert.equal(getSharedChoice('w:s:full-a').engine,'codex');
  full=false;setSharedChoice('w:s:full-b',{engine:'claude'});
  assert.deepEqual(['a','b'].map(id=>JSON.parse(saved)['w:s:full-'+id].engine),['codex','claude']);
});

test('보내는 동안에는 같은 입력란에서 다시 보내지 않고, 실패해도 풀린다',async()=>{
  const {isSending,sendOnce}=await import('../../web/src/sending.ts');
  let release=()=>{},runs=0;
  const first=sendOnce('a',()=>{runs++;return new Promise<string>(resolve=>{release=()=>resolve('끝');});});
  assert.equal(isSending('a'),true);assert.equal(isSending('b'),false);
  assert.equal(await sendOnce('a',async()=>{runs++;}),undefined);
  assert.equal(await sendOnce('b',async()=>'다른 입력란'),'다른 입력란');
  release();assert.equal(await first,'끝');assert.equal(runs,1);
  await assert.rejects(sendOnce('a',async()=>{throw Error('실패');}),/실패/);
  await assert.rejects(sendOnce('a',()=>{throw Error('시작 전 실패');}),/시작 전/);
  assert.equal(isSending('a'),false);
});

test('응답이 오래 없으면 풀어 주되, 늦은 응답이 올 때까지 이미 보냈을 수 있음을 남긴다',async()=>{
  const {isSending,sendWithin,markUnanswered}=await import('../../web/src/sending.ts');
  const late:Promise<unknown>[]=[],keep=(done:Promise<unknown>)=>{late.push(done);};
  await sendWithin('w',50,async()=>{},keep);assert.equal(late.length,0);assert.equal(isSending('w'),false);
  let answer=()=>{},ended=false;
  await sendWithin('w',5,()=>new Promise<void>(resolve=>{answer=resolve;}).then(()=>{ended=true;}),done=>{markUnanswered('w',done);keep(done);});
  assert.equal(isSending('w'),false);assert.equal(late.length,1);assert.equal(ended,false);
  // Sent again: an answer to the first one does not free the second.
  let second=()=>{};
  const again=sendWithin('w',1000,()=>new Promise<void>(resolve=>{second=resolve;}),keep);
  answer();await late[0];assert.equal(ended,true);assert.equal(isSending('w'),true);
  second();await again;assert.equal(isSending('w'),false);
});
