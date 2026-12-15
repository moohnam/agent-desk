import {test} from 'node:test';
import assert from 'node:assert/strict';
import {filterThreadPosts,nextThreadFilter} from '../web/src/threadFilter.ts';
import {buildPosts} from '../web/src/posts.ts';
import type {HubEvent} from '../web/src/types.ts';
const event=(id:number,kind:HubEvent['kind'],payload:Record<string,unknown>,session_id='s'):HubEvent=>({id,kind,payload,session_id,task_id:'t',ts:'2026-01-01'});
test('필터 순서와 역순이 한 바퀴 순환한다',()=>{
 assert.equal(nextThreadFilter('all',1),'user');assert.equal(nextThreadFilter('all',-1),'attachments');assert.equal(nextThreadFilter('attachments',1),'all');
});
test('내 질문은 에이전트 요청과 자동 정리 요청을 제외한다',()=>{
 const events=[event(1,'user',{text:'질문'}),event(2,'user',{text:'요청',request:{}}),event(3,'user',{text:'정리',handoff:'request'})];
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'user').map(p=>p.id),[1]);
});
test('구현은 다른 글에 붙은 호출과 성공 결과도 세션별로 연결한다',()=>{
 const events=[event(1,'assistant',{text:'수정합니다'}),event(2,'tool',{toolUseId:'a',name:'Edit',input:{file_path:'/a.ts'}}),event(3,'assistant',{text:'완료'}),event(4,'tool_result',{toolUseId:'a',isError:false,text:''}),event(5,'user',{text:'git commit 완료'}),event(6,'tool',{toolUseId:'b',name:'Edit',input:{file_path:'/b.ts'}}),event(7,'tool_result',{toolUseId:'b',isError:true,text:''}),event(8,'assistant',{text:'다른 세션'}),event(9,'tool_result',{toolUseId:'a',isError:false,text:''},'other')];
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'implementation').map(p=>p.id),[1,3]);
});
test('첨부는 코드 예시와 웹 링크를 제외하고 로컬 링크·이미지를 인식한다',()=>{
 const texts=['[문서](/tmp/a.pdf)','[웹](https://example.com/a.pdf)','```md\n[예시](/tmp/a.pdf)\n```','`[예시](/tmp/a.pdf)`','그림\n\n첨부 이미지: `/tmp/a.png`','[문서][ref]\n\n[ref]: <./a b.pdf>'];
 const events=texts.map((text,i)=>event(i+1,'user',{text}));
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'attachments').map(p=>p.id),[1,5,6]);
});

test('성공 도구 다음 결과 답변만 포함하며 턴 경계를 넘지 않는다',()=>{
 const events=[event(1,'assistant',{text:'수정'}),event(2,'tool',{name:'Edit',toolUseId:'a',input:{file_path:'/a'}}),event(3,'tool_result',{toolUseId:'a',isError:false}),event(4,'assistant',{text:'수정 완료'}),event(5,'assistant',{text:'추가 설명'}),event(6,'tool',{name:'Edit',toolUseId:'b',input:{file_path:'/a'}}),event(7,'tool_result',{toolUseId:'b',isError:false}),event(8,'status',{state:'turn_done'}),event(9,'assistant',{text:'무관한 다음 턴'})];
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'implementation').map(p=>p.id),[1,4,5]);
});
test('commit/PR은 성공 결과의 구조화 증거를 요구하고 잘못된 payload를 무시한다',()=>{
 const events=[event(1,'assistant',{text:'커밋'}),event(2,'tool',{name:'Bash',toolUseId:'a',input:{command:'git commit -m fix'}}),event(3,'tool_result',{toolUseId:'a',isError:false,codeEvidence:{commits:['abcdef1']}}),event(4,'user',{text:'다음'}),event(5,'assistant',{text:'PR'}),event(6,'tool',{name:'Bash',toolUseId:'b',input:{command:'gh pr create --fill'}}),event(7,'tool_result',{toolUseId:'b',isError:false,codeEvidence:{prs:['https://github.com/a/b/pull/1']}}),event(8,'user',{text:'다음'}),event(9,'assistant',{text:'실패'}),event(10,'tool',{name:'Bash',toolUseId:'c',input:{command:'git commit -m fix'}}),event(11,'tool_result',{toolUseId:'c',isError:false,codeEvidence:{commits:'abcdef1'}}),event(12,'tool',{toolUseId:'d'}),event(13,'tool_result',{toolUseId:'d',isError:false})];
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'implementation').map(p=>p.id),[1,5]);
});
test('파일드롭 경로는 인식하고 디렉터리와 코드블록 경로는 제외한다',()=>{
 const events=['`/tmp/report.pdf`','"/tmp/a`b.pdf"','"/tmp/"','```\n/tmp/a.pdf\n```'].map((text,i)=>event(i+1,'user',{text}));
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'attachments').map(p=>p.id),[1,2]);
});

test('손상된 이벤트 payload는 무시한다',()=>{
 const events=[event(1,'user',{text:'정상'}),event(2,'tool',null as unknown as Record<string,unknown>),event(3,'tool_result',null as unknown as Record<string,unknown>)];
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'implementation'),[]);
});

test('퍼센트 파일명과 링크 안의 로컬 이미지도 첨부로 표시한다',()=>{
 const texts=['`/tmp/100%.pdf`','"/tmp/100%`report.pdf"','[문서](/tmp/100%25.pdf)','[![이미지](/tmp/image.png)](https://example.com)','[![이미지][image]][site]\n\n[image]: /tmp/image.png\n[site]: https://example.com','[![외부](https://example.com/image.png)](https://example.com)'];
 const events=texts.map((text,i)=>event(i+1,'user',{text}));
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'attachments').map(p=>p.id),[1,2,3,4,5]);
});

test('앱이 덧붙인 이미지 첨부는 본문의 닫히지 않은 코드블록과 무관하게 표시한다',()=>{
 const events=[event(1,'user',{text:'```\n작업 중인 코드\n\n첨부 이미지: `/tmp/image.png`'})];
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'attachments').map(p=>p.id),[1]);
});

test('파일드롭의 원문 퍼센트 문자는 URL로 디코딩하지 않는다',()=>{
 const events=['`/tmp/report%00.pdf`','`/tmp/report%2F`','"/tmp/report%00`x.pdf"','[문서](/tmp/report%2500.pdf)','[디렉터리](/tmp/report%2F)'].map((text,i)=>event(i+1,'user',{text}));
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'attachments').map(p=>p.id),[1,2,3,4]);
});

test('인용문과 목록 안의 참조형 파일 링크도 표시한다',()=>{
 const texts=['> [문서][doc]\n>\n> [doc]: /tmp/report.pdf','- [문서][doc]\n\n  [doc]: /tmp/report.pdf','[문서][doc]\n\n> [doc]: /tmp/report.pdf'];
 const events=texts.map((text,i)=>event(i+1,'assistant',{text}));
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'attachments').map(p=>p.id),[1,2,3]);
});

test('중복 참조 정의는 마크다운 렌더러처럼 첫 정의를 사용한다',()=>{
 const events=['[문서][doc]\n\n[doc]: https://example.com\n[doc]: /tmp/report.pdf','[문서][doc]\n\n[doc]: /tmp/report.pdf\n[doc]: https://example.com'].map((text,i)=>event(i+1,'assistant',{text}));
 assert.deepEqual(filterThreadPosts(buildPosts(events),events,'attachments').map(p=>p.id),[2]);
});
