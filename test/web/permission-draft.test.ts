import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mergePermissionDraft,savedAlready} from '../../web/src/permissionDraft.ts';
import type {PermissionRule} from '../../shared/permissions.ts';
const rule:PermissionRule={id:'one',scope:'hub',scopeId:'hub',engines:'*',runnerId:'runner',kind:'command',cwd:'/work',target:'git status',match:'exact'};
test('a save whose answer was lost is told from one that was not made or was changed since',()=>{
 const mine={...rule,target:'git log'},theirs={...rule,id:'two'},reordered=Object.fromEntries(Object.entries(mine).reverse()) as unknown as PermissionRule;
 assert.equal(savedAlready([rule],[mine],[reordered,theirs]),true);
 assert.equal(savedAlready([rule],[],[theirs]),true);
 for(const latest of [[rule],[],[{...mine,target:'git diff'}]])assert.equal(savedAlready([rule],[mine],latest),false);
 // Only what I changed counts.
 assert.equal(savedAlready([rule,theirs],[rule],[]),true);
 // Nothing changed tells nothing, and only a rule it added tells that a request was allowed with it.
 assert.equal(savedAlready([rule],[rule],[rule]),false);
 assert.equal(savedAlready([rule],[mine],[mine],true),false);assert.equal(savedAlready([rule],[rule,theirs],[rule,theirs],true),true);
 const tool:PermissionRule={id:'t',scope:'hub',scopeId:'hub',engines:'*',runnerId:'runner',kind:'tool',target:'x',connection:'c',match:'exact',inputDigest:'old'};
 const {inputDigest,...rest}=tool,entered={...rest,input:{q:1}};
 assert.equal(savedAlready([tool],[entered],[{...tool,inputDigest:'new'}]),false,'may be of another screen');
 assert.equal(savedAlready([],[entered],[tool]),true,'only my save has its ID');
});
test('permission conflict preserves unrelated changes and explicitly chooses same-rule edits/deletions',()=>{
 const theirs={...rule,target:'git diff'},mine={...rule,target:'git log'},added={...rule,id:'two'};
 assert.deepEqual(mergePermissionDraft([rule],[mine],[theirs,added]).items,[theirs,added]);
 assert.deepEqual(mergePermissionDraft([rule],[mine],[theirs,added],'local').items,[mine,added]);
 assert.deepEqual(mergePermissionDraft([rule],[],[theirs]).conflicts,['one']);
 assert.deepEqual(mergePermissionDraft([rule],[],[theirs],'local').items,[]);
 assert.deepEqual(mergePermissionDraft([rule],[mine],[rule,added]).items,[mine,added]);
});

import {buildPosts} from '../../web/src/posts.ts';
test('Whitelist proof follows its tool across assistant cards without creating an approval card',()=>{
 const base={task_id:'task',session_id:'session',ts:'2026-12-08T00:00:00Z'};
 const proof={revision:'r',at:base.ts,rules:[rule]};
 const events=[{...base,id:1,kind:'user',payload:{text:'do'}},{...base,id:2,kind:'tool',payload:{toolUseId:'t',name:'Bash',input:{command:'git status'}}},{...base,id:3,kind:'assistant',payload:{text:'progress'}},{...base,id:4,kind:'approval',payload:{approvalId:'a',toolUseId:'t',decision:'allowed',whitelist:proof}}];
 const posts=buildPosts(events as any);assert.equal(posts.length,2);assert.deepEqual(posts[0].activity[0].payload.whitelist,proof);
 assert.equal(posts[1].activity.length,0);assert.equal('whitelist' in events[1].payload,false);
});
