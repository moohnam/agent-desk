import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mergePermissionDraft} from '../../web/src/permissionDraft.ts';
import type {PermissionRule} from '../../shared/permissions.ts';
const rule:PermissionRule={id:'one',scope:'hub',scopeId:'hub',engines:'*',runnerId:'runner',kind:'command',cwd:'/work',target:'git status',match:'exact'};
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
