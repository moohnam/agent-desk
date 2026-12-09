import {test} from 'node:test';
import assert from 'node:assert/strict';
import {codexToolPermission} from '../../hub/src/runner/codex-tool-permission.ts';
const p={mode:'form',threadId:'thread',environmentId:null,serverName:'search',requestedSchema:{type:'object',properties:{}},_meta:{codex_approval_kind:'mcp_tool_call',tool_name:'lookup',tool_params:{query:'private-input'}}};
test('Codex approval-like metadata cannot prove a native tool permission',()=>{
 for(const patch of [{},{threadId:'child'},{threadId:null},{environmentId:'remote'},
  {serverName:'agent-desk-runtime'},{serverName:'agent-desk-connections'},
  {itemId:'claimed-item',turnId:'claimed-turn'},
  {requestedSchema:{type:'object',properties:{answer:{type:'string'}}}},
  {_meta:{...p._meta,codex_requires_user_input:true}},
  {_meta:{...p._meta,codex_sensitive_action:true}}]){
  const q=codexToolPermission({...p,...patch});
  assert.equal(q.supported,false);assert.equal(q.reasonCode,'unverified_tool_approval');
  assert.equal(q.input,undefined);assert.equal(q.tool,undefined);assert.equal(q.connection,undefined);
  assert(!JSON.stringify(q).includes('private-input'));
 }
});
test('Codex ordinary user forms, empty schemas and URL confirmations remain manual',()=>{
 for(const value of [{},{...p,_meta:{}},{...p,_meta:null},
  {...p,mode:'url',_meta:{},url:'https://example.test'},
  {...p,_meta:{},requestedSchema:{type:'object',properties:{answer:{type:'string'}}}}]){
  const q=codexToolPermission(value);assert.equal(q.supported,false);assert.equal(q.reasonCode,'user_input');
 }
});
