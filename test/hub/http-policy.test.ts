import assert from 'node:assert/strict';
import test from 'node:test';
import { httpPermissions } from '../../hub/src/http-policy.ts';
import { localAuthorityRoute, machineRoute, workspaceRoute } from '../../hub/src/workspace-api.ts';

test('private HTTP actions keep their distinct client, machine and origin requirements',()=>{
  for(const client of [true,false]) for(const machine of [true,false]) for(const safe of [true,false]){
    const permissions=httpPermissions(client,machine,safe?'http://localhost:4317':'https://other.example');
    const checks={
      personal:client&&machine&&safe, github:client&&machine, updates:machine,instructions:machine,
      ssh:client&&safe,sshApprove:client&&safe,reveal:client&&safe,
      readAccess:client,approveAccess:client,token:client,device:client,removeDevice:client,open:client,
      attach:client,editLink:client,detach:client,peer:client,connectors:client,
    };
    for(const action of Object.keys(checks) as (keyof typeof checks)[]){
      if(checks[action])permissions.require(action);
      else assert.throws(()=>permissions.require(action),{status:403});
    }
    assert.throws(()=>permissions.require('unknown' as never),{status:403});
  }
});

test('workspace path classification preserves authority boundaries',()=>{
  for(const [method,path,authority,machine] of [
    ['GET','/runners',false,false],['POST','/runners',true,true],['POST','/runners/1/token',true,true],
    ['GET','/channels',false,false],['POST','/channels/1/messages',true,false],
    ['GET','/skills',false,false],['GET','/skills/1/file',true,false],
    ['POST','/tasks/a/messages',false,false],['GET','/tasks/a/events',false,false],
  ] as const){
    const route=workspaceRoute(method,path);
    assert.ok(route);
    assert.equal(localAuthorityRoute(method,path),authority);
    assert.equal(machineRoute(route),machine);
  }
  for(const bad of ['//evil/runners','/unknown','/runners/a/token/other'])assert.equal(workspaceRoute('POST',bad),undefined);
});
