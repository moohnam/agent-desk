import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectorTags,connectorInputScopes,validatePromptInput} from '../../shared/connector-tags.ts';
import {parseCompose,RESERVED_TAGS} from '../../shared/compose.ts';

test('explicit service tags preserve readable service names and leading project routing',()=>{
  assert.deepEqual(connectorTags('지금 #slack 에서 확인하고 #JIRA 와 #confluence 도 찾아줘 #slack'),{
    scopes:['slack','jira','confluence'],body:'지금 Slack 에서 확인하고 Jira 와 Confluence 도 찾아줘 Slack',
  });
  const parsed=parseCompose('#slack @project#2 조회',['slack']);
  assert.equal(parsed.mention?.name,'project');assert.equal(parsed.mention?.no,2);
  assert.deepEqual(parsed.skills,[]);assert.match(parsed.body,/Slack/);
  for(const tag of ['slack','jira','confluence'])assert.ok(RESERVED_TAGS.includes(tag));
});

test('code and non-token boundaries do not grant permissions',()=>{
  for(const text of ['`#slack`','```md\n#slack\n```','~~~\n#jira\n~~~',
    '    #jira','"#slack"',"'don't #slack'",'`example\n#slack\n`',
    '[#slack](https://example.com)','\\#slack','#slack-channel','/#jira','https://example.com/#slack','#slack에','~~#slack~~',
    '```text\n```not-a-close\n#slack\n```']) {
    assert.deepEqual(connectorTags(text),{scopes:[],body:text},text);
  }
  assert.deepEqual(connectorTags('```html\n<div>\n```\n#slack').scopes,['slack']);
  assert.deepEqual(connectorTags('```\n"\n```\n\n#slack 조회').scopes,['slack']);
});

test('quotes, links and HTML apply whitespace-delimited service tags',()=>{
  for(const text of ['> #slack',"'example\n#slack\n'",'<!--\n#slack\n-->',
    '[label]( #slack )','[ref]: #slack','<div>\n#slack\n</div>',
    '[설명\n#slack\n](https://example.com)',
    '예시 <code> #slack </code> 입니다','<span title="</span>"> #slack </span>',
    '예시 <code><!-- </code> --> #slack </code>','예시 <code><?x </code> ?> #slack </code>',
    '예시 <code><![CDATA[ </code> ]]> #slack </code>', '예시 <code><textarea> </code> #slack </textarea></code>',
    '예시 <code><script> </code> #slack </script></code>', '예시 <code/> #slack </code>']) {
    assert.deepEqual(connectorTags(text),{scopes:['slack'],body:text.replace('#slack','Slack')},text);
  }
});

test('only the direct user input selects services, never approval answers or quoted attachments',()=>{
  assert.deepEqual(connectorInputScopes('POST','/tasks/id/messages',{text:'#slack 읽어줘',quoted:'#jira'}),['slack']);
  assert.deepEqual(connectorInputScopes('POST','/tasks/id/async-answers',{text:'#slack 확인',event_id:1}),['slack']);
  assert.deepEqual(connectorInputScopes('POST','/channels/id/messages',{text:'#confluence 확인'}),['confluence']);
  for(const path of ['/approvals/id','/tasks/id/handoff','/tasks/id/reset'])
    assert.deepEqual(connectorInputScopes('POST',path,{text:'#jira',answers:{q:'#slack'}}),[]);
});


test('explicit new lines and prices are not Markdown continuations',()=>{
 assert.deepEqual(connectorTags('> 인용한 내용\n#jira').scopes,['jira']);
 assert.deepEqual(connectorTags('$$\n#slack\n$$').scopes,['slack']);
 for(const [text,scopes] of [['@w - #slack 요약',['slack']],['@w 1. #jira 정리',['jira']],['@w > #slack 요약',['slack']]] as const) {
  for(const path of ['/compose','/compose/new'])assert.deepEqual(connectorInputScopes('POST',path,{text}),scopes);
  assert.equal(parseCompose(text).body.includes('Slack')||parseCompose(text).body.includes('Jira'),scopes.length>0);
 }
});


test('code masking allows service tags in subsequent quotes and lists',()=>{
 for(const text of ['```\ncode\n```\n> #slack 설명','    code\n- #auto #slack 설명','- 설명\n  #slack 예시'])
  assert.deepEqual(connectorTags(text).scopes,['slack']);
});


test('quoted-looking fence text inside code never grants a service',()=>{
 for(const prefix of ['> ','- '])assert.deepEqual(connectorTags('```\n'+prefix+'```\n#slack\n```').scopes,[]);
});


test('fresh compose validates original input before connector processing',()=>{
 assert.throws(()=>validatePromptInput('POST','/compose/new',{text:'x'.repeat(65537)}));
 assert.deepEqual(connectorInputScopes('POST','/compose/new',{text:'@demo #slack 요약'}),['slack']);
});
