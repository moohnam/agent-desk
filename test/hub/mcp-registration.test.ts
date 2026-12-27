import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {McpRegistrationStore} from '../../hub/src/runner/mcp-registration.ts';
const input={logicalKey:'a'.repeat(64),fingerprint:'b'.repeat(64),name:'fixture',source:'plugin' as const};
const bind=(r:McpRegistrationStore,value=input)=>r.capture(value.logicalKey,async()=>value);
function fixture(t:{after(fn:()=>void):unknown}){const db=new DatabaseSync(':memory:');t.after(()=>db.close());return {db,registry:new McpRegistrationStore(db)};}
test('recorded snapshots bind generations, and late old instances cannot reset them',async t=>{
 const {registry:r}=fixture(t);const a=await bind(r),b=await bind(r,{...input,fingerprint:'c'.repeat(64)});
 assert.equal(a.generation,1);assert.equal(b.generation,2);assert.equal(r.current(a),false);assert.equal(r.current(b),true);
 assert.equal(r.current(a),false);assert.equal(r.current(b),true);
 const restored=await bind(r);assert.equal(restored.generation,3);assert.equal(r.current(a),false);assert.equal(r.current(restored),true);
});
test('restarting against the same registry preserves identity; losing its data cannot reuse old hub consent',async t=>{
 const {registry:r,db}=fixture(t);const a=await bind(r);
 assert.deepEqual(await bind(new McpRegistrationStore(db)),a);
 assert.notEqual((await bind(fixture(t).registry)).key,a.key);
});
test('same observed config reuses its generation, independent registrations do not invalidate each other',async t=>{
 const {registry:r}=fixture(t);const a=await bind(r);assert.deepEqual(await bind(r),a);
 const b=await bind(r,{...input,logicalKey:'d'.repeat(64)});assert.equal(r.current(a),true);assert.equal(r.current(b),true);
 await assert.rejects(bind(r,{...input,fingerprint:'raw-token'}));assert.equal(r.current(a),true);
});

test('snapshot callbacks serialize registry writes across adapters before assigning generations',async t=>{
 const {registry:r,db}=fixture(t);let release!:()=>void;
 const wait=new Promise<void>(resolve=>release=resolve);const order:string[]=[];
 const first=r.capture(input.logicalKey,async()=>{order.push('snapshot A');await wait;order.push('return A');return input;});
 const second=new McpRegistrationStore(db).capture(input.logicalKey,async()=>{order.push('snapshot B');return {...input,fingerprint:'c'.repeat(64)};});
 await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(order,['snapshot A']);release();
 const [a,b]=await Promise.all([first,second]);assert.deepEqual(order,['snapshot A','return A','snapshot B']);
 assert.equal(r.current(a),false);assert.equal(r.current(b),true);assert.equal(b.generation,2);
});
test('failed snapshot callback does not publish a generation or block later capture',async t=>{
 const {registry:r}=fixture(t);const a=await bind(r);
 await assert.rejects(r.capture(input.logicalKey,async()=>{throw Error('snapshot failed');}));
 assert.equal(r.current(a),true);assert.deepEqual(await bind(r),a);
});

test('an older adapter reuses the registration in force without outranking the newer one',async t=>{
 const {registry:r}=fixture(t),old=r.session(),newer=r.session();
 const a=await newer.observe(input.logicalKey,input);
 assert.deepEqual(await old.observe(input.logicalKey,input),a);
 await assert.rejects(r.session().observe(input.logicalKey,{...input,fingerprint:'c'.repeat(64)}).then(()=>old.observe(input.logicalKey,input)),/변경/);
 const late=r.session(),latest=r.session();await latest.observe(input.logicalKey,{...input,fingerprint:'c'.repeat(64)});
 await assert.rejects(late.observe(input.logicalKey,input),/이전 실행/);
});
test('late unseen adapter cannot replace a newer registration; already bound matching instances remain usable',async t=>{
 const {registry:r}=fixture(t),old=r.session(),active=r.session();
 const a=await active.observe(input.logicalKey,input);
 await assert.rejects(old.observe(input.logicalKey,{...input,fingerprint:'c'.repeat(64)}),/이전 실행/);
 assert.equal(r.current(a),true);
 const newer=r.session(),same=await newer.observe(input.logicalKey,input);
 assert.equal(same.generation,a.generation);
 assert.deepEqual(await active.observe(input.logicalKey,input),a);
 const changed=await newer.observe(input.logicalKey,{...input,fingerprint:'d'.repeat(64)});
 assert.equal(changed.generation,a.generation+1);assert.equal(active.current(a),false);
 await assert.rejects(active.observe(input.logicalKey,input),/변경/);
});
