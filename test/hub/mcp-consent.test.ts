import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {McpConsents,canResumeMcpAuto} from '../../hub/src/mcp-consent.ts';
import {mcpRegistration,type McpRegistration} from '../../shared/mcp-consent.ts';
const owner={runnerId:'runner',engine:'codex'};
const a:McpRegistration={key:'a'.repeat(64),fingerprint:'b'.repeat(64),generation:1,name:'example',source:'plugin'};
function fixture(t:{after(fn:()=>void):unknown}){const db=new DatabaseSync(':memory:');t.after(()=>db.close());return {db,consents:new McpConsents(db)};}
test('only explicit consent persists, and the owner hub and runner/engine remain isolated',t=>{
 const {consents:c,db}=fixture(t);assert.equal(c.observe(owner,a),'required');
 assert.equal(c.state(owner,a),'required');c.approve(owner,a,'now');
 assert.equal(new McpConsents(db).state(owner,a),'approved');
 assert.equal(c.state({...owner,runnerId:'other'},a),'required');
 assert.equal(c.state({...owner,engine:'claude'},a),'required');
 assert.equal(fixture(t).consents.state(owner,a),'required');
});
test('new generations revoke trust, old observations cannot overwrite it, and A-B-A needs fresh consent',t=>{
 const {consents:c}=fixture(t);c.observe(owner,a);c.approve(owner,a,'now');
 const b={...a,generation:2,fingerprint:'c'.repeat(64)};
 assert.equal(c.observe(owner,b),'required');c.approve(owner,b,'later');
 assert.equal(c.observe(owner,a),'stale');assert.equal(c.state(owner,b),'approved');
 assert.throws(()=>c.approve(owner,a,'late'));
 const again={...a,generation:3};assert.equal(c.observe(owner,again),'required');
 assert.equal(c.observe(owner,b),'stale');assert.equal(c.state(owner,again),'required');
});
test('conflicting generation cannot regain trust from duplicate old metadata',t=>{
 const {consents:c}=fixture(t);c.observe(owner,a);c.approve(owner,a,'now');
 assert.equal(c.observe(owner,{...a,fingerprint:'c'.repeat(64)}),'conflict');
 assert.equal(c.observe(owner,a),'conflict');assert.throws(()=>c.approve(owner,a,'again'));
 assert.equal(c.observe(owner,{...a,generation:2}),'required');
});
test('consent and execution recording share caller transaction; execution cancellation cannot revoke committed consent',t=>{
 const {consents:c,db}=fixture(t);c.observe(owner,a);
 db.exec('BEGIN');c.approve(owner,a,'now');db.exec('ROLLBACK');assert.equal(c.state(owner,a),'required');
 db.exec('BEGIN');c.approve(owner,a,'later');db.exec('COMMIT');assert.equal(c.state(owner,a),'approved');
 // The execution ledger has a separate lifetime: there is intentionally no cancel-request -> revoke API.
 assert.equal(new McpConsents(db).state(owner,a),'approved');
});
test('consent cannot manufacture an observation, and invalid metadata cannot be persisted',t=>{
 const {consents:c}=fixture(t);assert.throws(()=>c.approve(owner,a,'now'));
 for(const patch of [{generation:0},{generation:1.5},{generation:Number.MAX_SAFE_INTEGER+1},{key:'url-with-secret'},{source:'unknown'},{name:'bad\nname'},{fingerprint:''}])assert.equal(mcpRegistration({...a,...patch}),undefined);
 assert.deepEqual(mcpRegistration({...a,token:'secret',config:{}}),a);
});
test('only original auto connection waiters can resume, never ask, questions or execution approval waiters',()=>{
 const base={state:'approved' as const,receivedMode:'auto' as const,currentMode:'auto' as const,waitingForConnectionOnly:true,ordinaryToolApproval:true};
 assert.equal(canResumeMcpAuto(base),true);
 for(const patch of [{state:'required' as const},{state:'stale' as const},{state:'conflict' as const},{receivedMode:'default' as const},{currentMode:'default' as const},{waitingForConnectionOnly:false},{ordinaryToolApproval:false}])assert.equal(canResumeMcpAuto({...base,...patch}),false);
});
