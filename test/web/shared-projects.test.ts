import {test} from 'node:test';
import assert from 'node:assert/strict';
import {memberName,sharedProblem,visibilityLabel} from '../../web/src/sharedProjects.ts';
import {sharedRows,visibleText} from '../../web/src/sharedChangeText.ts';
import {columnTitle,namesShared,withoutSharedNames} from '../../web/src/layout.ts';
import {changedLines} from '../../hub/src/collaboration/source.ts';
import {filterThreadPosts} from '../../web/src/threadFilter.ts';
import {stalledMinutes} from '../../web/src/format.ts';
import type {Post,TaskView} from '../../web/src/types.ts';

test('이름은 지금 멤버 목록에서 찾고, 떠난 사람은 이전 멤버로 보인다',()=>{
  const project={role:'Editor' as const,write_epoch:1,me:'b',members:[{id:'a',name:'민지',role:'Owner' as const},{id:'b',name:'준호',role:'Editor' as const}]};
  assert.deepEqual(['a','b','c'].map(id=>memberName(project,id)),['민지','나','이전 멤버']);
});

test('공개 범위와 서버 상태를 알린다',()=>{
  assert.equal(visibilityLabel({visibility:'project',users:[]}),'프로젝트 전체');
  assert.equal(visibilityLabel({visibility:'private',users:[]}),'나만 보기');
  assert.equal(visibilityLabel({visibility:'selected',users:['a','b']}),'지정 멤버 2명');
  const problem=(state:string,connected:boolean,checked_at:string|null=null)=>sharedProblem({shared:{state,connected,checked_at} as never});
  assert.equal(problem('ready',true),undefined);
  assert.equal(problem('loading',true),'공유 서버 준비 중');
  assert.equal(problem('loading',false),'공유 서버 연결을 기다리고 있습니다');
  assert.equal(problem('denied',false),'접근이 거절됐습니다');
  assert.match(problem('ready',false,'2026-12-27T01:00:00Z')!,/^연결 끊김 · 마지막 확인 /);
});

test('다른 멤버의 요청은 내 질문이 아니고, 오래 걸리는 공유 요청은 멈춘 것으로 보지 않는다',()=>{
  const post=(id:number,shared?:object)=>({id,taskId:'t',kind:'user',event:{payload:{text:'글',shared}}}) as unknown as Post;
  assert.deepEqual(filterThreadPosts([post(1),post(2,{author:'a',seq:1}),post(3,{author:'b',seq:2,mine:true})],'user').map(p=>p.id),[1,3]);
  const task={source:'app',status:'running',last_event:{ts:'2026-12-27T00:00:00Z'}} as unknown as TaskView,now=Date.parse('2026-12-27T01:00:00Z');
  assert.equal(stalledMinutes(task,now),60);
  assert.equal(stalledMinutes({...task,shared:{} as never},now),null);
});

test('승인할 변경의 보이지 않는 차이를 글자로 드러낸다',()=>{
  assert.equal(visibleText('a\u202Eb\u200Bc\r'),'aU+202EbU+200Bc\\r');
  assert.equal(visibleText('끝 공백 \t\r\n다음\u00A0칸'),'끝 공백·→\\r\n다음U+00A0칸');
  assert.equal(visibleText('a\u2800b\u{1D159}c\uE000d\u{16FE4}'),'aU+2800bU+1D159cU+E000dU+16FE4');
  assert.equal(visibleText('漢字 ñ é 한글 العربية नमस्ते ∑ ─ 👩‍👩‍👧'.normalize('NFD').replaceAll('\u200d','')),'漢字 ñ é 한글 العربية नमस्ते ∑ ─ 👩👩👧'.normalize('NFD'));
  assert.equal(visibleText('보통 글\t그대로 👍\n둘째 줄'),'보통 글\t그대로 👍\n둘째 줄');
  const shared={seq:1,server:'서버'},rows=(before:string,after:string)=>
    sharedRows({file_path:'a @@:3 @@',diff:changedLines('a @@:3 @@',before,after).diff,shared}).map(({kind,text,...at})=>[kind,text,'old' in at?at.old:at.next]);
  assert.deepEqual(rows('one\ntwo\n','one\n-둘\r\n'),[['delete','two',2],['add','-둘\r',2]]);
  assert.deepEqual(rows('같음','같음'),[]);
  assert.deepEqual(rows('one','one\n'),[['add','',2]]);
  assert.deepEqual(sharedRows({file_path:'x',content:'하나\n둘',shared}).map(r=>r.text),['하나','둘']);
});

test('공유 이름은 컬럼에 저장하지 않고, 볼 수 있을 때만 화면에서 만든다',()=>{
  const project=(id:string,name:string,shared=true)=>[id,{id,name,...(shared&&{shared:{}})}] as never;
  const projects=new Map([project('w:s:a','비밀'),project('w:s:b','둘째'),project('p','로컬',false)]) as never;
  const tasks=new Map([['w:s:t',{id:'w:s:t',title:'비밀 제목',shared:{}}],['t',{id:'t',title:'로컬 작업'}]]) as never,none=new Map() as never;
  const column=(title:string,filter:object)=>({id:'c',title,filter});
  const saved=(title:string,filter:object)=>withoutSharedNames([column(title,filter)],projects,tasks)[0].title;
  const a={projectIds:['w:s:a']},both={projectIds:['w:s:a','w:s:b']},mixed={projectIds:['p','w:s:a']},thread={taskIds:['w:s:t']};
  for(const [title,filter] of [['비밀',a],['@비밀',a],['@비밀, @둘째',both],['@로컬, @비밀',mixed],['비밀 제목',thread]] as const)assert.equal(saved(title,filter),'',title);
  assert.equal(saved('내가 붙인 이름',a),'내가 붙인 이름');
  assert.equal(saved('@로컬',{projectIds:['p']}),'@로컬');
  assert.equal(saved('로컬 작업',{taskIds:['t']}),'로컬 작업');
  assert.equal(columnTitle(column('',a),projects,tasks),'비밀');
  assert.equal(columnTitle(column('',both),projects,tasks),'@비밀, @둘째');
  for(const filter of [a,both])assert.equal(columnTitle(column('',filter),none,none),'볼 수 없는 공유 프로젝트');
  assert.equal(columnTitle(column('',thread),none,none),'볼 수 없는 공유 스레드');
  // Edited while it cannot be seen, the column still has no name of its own.
  assert.equal(namesShared(column('',thread),none,none),true);
  assert.equal(namesShared(column('',a),none,none),true);
  assert.equal(namesShared({filter:{taskIds:['gone']}},none,none),false);
});
