import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Server} from 'node:http';
import {Store} from '../../hub/src/db.ts';
import {Hub} from '../../hub/src/hub.ts';
import {Access} from '../../hub/src/access.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {createHttpServer} from '../../hub/src/http.ts';
import {SharedWorkspace} from '../../hub/src/shared-workspace.ts';
import {WorkspaceLinks} from '../../hub/src/workspace-links.ts';

const listen=(server:Server)=>new Promise<string>((resolve,reject)=>{
  server.once('error',reject);
  server.listen(0,'127.0.0.1',()=>resolve('http://127.0.0.1:'+(server.address() as {port:number}).port));
});
const stop=(server:Server)=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());});
const original='고정 사본\n'+'a'.repeat(7993)+'🌼끝';
async function fixture(t:TestContext,gateway=false){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-library-http-')));
  const folder=join(dir,'backup'),root=join(dir,'project'),data=join(dir,'data');
  for(const path of [root,data,folder,join(data,'uploads')])mkdirSync(path);
  const file=join(root,'note.md'),path=join(data,'hub.db');
  writeFileSync(file,original);
  const db=new Store(path),proxyDb=new Store(':memory:');
  const make=(store:Store,name:string)=>new Hub(store,{skills:new SkillStore(join(dir,name)),runner:()=>({
    connected:true,id:name,engines:new Set(['claude']),has:()=>false,handle:()=>{}
  })});
  const hub=make(db,'local'),proxy=make(proxyDb,'gateway');
  const access=new Access(join(data,'token'),4317);
  const links=new WorkspaceLinks(proxyDb);
  const servers:Server[]=[];
  t.after(async()=>{
    for(const server of servers.reverse())await stop(server);
    await links.close();hub.dispose();proxy.dispose();
    db.database.close();proxyDb.database.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const project=hub.createProject('보관',root), task=hub.createTask(project.id,'자료','대화 원문','default','claude');
  const deletedToken=hub.requests.sessionCredential(db.latestSession(task.id)!.id);
  const clientRoot=join(dir,'client');mkdirSync(clientRoot);
  const caller=hub.createTask(hub.createProject('개인',clientRoot).id,'조회 담당','조회','default','claude');
  const session=db.latestSession(caller.id)!;
  db.updateSession(session.id,{engine_session_id:'personal-client'});
  const token=hub.requests.sessionCredential(session.id);
  let source='';
  if(gateway){
    const workspace=new SharedWorkspace(hub,undefined,{localAuthority:true});
    const server=workspace.server();servers.push(server);
    source=await links.configureLocal(await listen(server),workspace.grant('gateway').token);
  }
  const server=createHttpServer(gateway?proxy:hub,access,join(data,'uploads'),{libraryPath:path,...gateway&&{localAuthorityId:source,workspaces:links}});
  servers.push(server);
  const origin=await listen(server);
  const http=(endpoint:string,body?:object,headers:Record<string,string>={})=>fetch(origin+endpoint,{
    method:body?'POST':'GET',headers:{'content-type':'application/json',...headers},body:body?JSON.stringify(body):undefined});
  const json=async(endpoint:string,body?:object,headers?:Record<string,string>)=>{
    const response=await http(endpoint,body,headers);
    const data=await response.json() as any;
    assert.equal(response.status,200,endpoint+' '+JSON.stringify(data).slice(0,250));
    return data;
  };
  const mcp=(name:string,args:object,headers:Record<string,string>={'x-desk-session':token})=>json('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},headers);
  const tool=async(name:string,args:object)=>{
    const reply=await mcp(name,args);
    assert.ok(reply.result&&!reply.result.isError,JSON.stringify(reply).slice(0,250));
    return JSON.parse(reply.result.content[0].text);
  };
  const preview=async()=>String((await json('/api/preview',{source,task_id:task.id,href:'note.md',refresh:true})).url).split('/')[2];
  const sharedPreview=async()=>{
    const remoteDb=new Store(':memory:'),remote=make(remoteDb,'other');
    const workspace=new SharedWorkspace(remote);
    const shared=workspace.server();servers.push(shared);
    t.after(()=>{workspace.connectorBroker?.close();remote.dispose();remoteDb.database.close();});
    const project=remote.createProject('공유',root);
    const other=remote.createTask(project.id,'공유 문서','공유 대화','default','claude');
    const grant=workspace.grant('gateway');
    const link=await links.attach({name:'other',url:await listen(shared),token:grant.token});
    const open=async()=>String((await json('/api/preview',{source:link.id,task_id:other.id,href:'note.md',refresh:true})).url).split('/')[2];
    return {open,revoke:()=>workspace.revoke(grant.id),source:grant.workspace_id};
  };
  return {hub,folder,db,project,task,access,http,json,mcp,tool,preview,file,sharedPreview,deletedToken,token};
}

for(const gateway of [false,true]){
  test('personal archive, read-only backup and Desk MCP survive project deletion '+(gateway?'through local authority':'directly'),async t=>{
    const {json,tool,mcp,preview,db,task,project,file,folder,http,deletedToken}=await fixture(t,gateway);
    const id=await preview();
    writeFileSync(file,'변경된 버전');
    const info=await json('/api/library/archive',{id});
    assert.equal(info.name,'note.md');
    const first=await tool('desk_read_archive',{id:info.id});
    const tail=await tool('desk_read_archive',{id:info.id,offset:first.next_offset,updated:first.updated});
    assert.equal(first.text+tail.text,original);
    assert.equal((await mcp('desk_read_archive',{id:info.id},{'x-desk-session':deletedToken})).result.isError,undefined);
    const query={query:'^고정 사본',projectIds:[project.id],taskIds:[task.id]};
    assert.deepEqual((await tool('desk_search_archives',query)).results,[info]);
    assert.deepEqual((await json('/api/library/search',query)).documents,[info]);
    const target='@보관#'+task.seq;
    const live=await tool('desk_read_thread',{target});
    assert.equal(live.messages[0].text,'대화 원문');
    const session=db.latestSession(task.id)!.id,writing=db.addEvent(session,task.id,'assistant',{text:'쓰다 만 글',streamId:'s1',revision:1});
    const marks=async()=>(await tool('desk_read_thread',{target})).messages.map((m:any)=>'incomplete' in m?m.incomplete:null);
    assert.deepEqual(await marks(),[null,true]);
    db.updateAssistantEvent(writing.id,{text:'다 쓴 글',streamId:'s1',revision:2,streamComplete:true});
    assert.deepEqual(await marks(),[null,null]);
    const settings={folder,password:'example-test-password-2026'};
    await json('/api/library/backup',{...settings,action:'create'});
    const updated=await json('/api/library/archive',{id:await preview()});
    assert.equal(updated.id,info.id);
    assert.equal((await mcp('desk_read_archive',{id:info.id,updated:first.updated,offset:first.next_offset})).result.isError,true);
    unlinkSync(file);db.deleteTasks([task.id]);db.deleteProject(project.id);
    const denied:Record<string,string>[]=[{}, {'x-desk-session':'unknown'}, {'x-desk-session':deletedToken}];
    for(const headers of denied){
      for(const [name,args] of [['desk_read_archive',{id:info.id}],['desk_search_archives',{}],['desk_read_thread',{target:'@개인#1'}]] as const){
        const reply=await mcp(name,args,headers);
        assert.equal(reply.result?.isError,true,name+' must refuse missing, invalid and deleted session credentials');
        assert.doesNotMatch(JSON.stringify(reply),/변경된 버전|note\.md|조회 담당/);
      }
    }
    const copy=(await json('/api/library/backup',{...settings,action:'unlock'})).selected;
    assert.ok(copy);
    assert.deepEqual((await json('/api/library/search',{...query,backup:copy})).documents,[info]);
    assert.deepEqual((await json('/api/library/search',{...query,query:'변경된'})).documents,[updated]);
    const url='/api/library/archive/'+info.id;
    const raw=await http(url);
    assert.equal(raw.headers.get('x-content-type-options'),'nosniff');
    assert.equal(await raw.text(),'변경된 버전');
    assert.equal(await (await http(url+'?backup='+encodeURIComponent(copy))).text(),original);
    assert.equal((await tool('desk_read_archive',{id:info.id,backup:copy})).text,first.text);
    assert.equal((await tool('desk_read_thread',{target})).backup,copy);
    assert.equal((await json('/api/library/thread',{id:task.id,backup:copy})).thread.messages[0].text,'대화 원문');
    await json('/api/library/backup',{action:'lock'});
    assert.equal((await mcp('desk_read_thread',{target})).result.isError,true);
    assert.equal((await http(url+'?backup='+encodeURIComponent(copy))).status,404);
    const usage=await json('/api/library-storage?refresh');
    const clear=()=>http('/api/library-storage/clear',{generation:usage.generation});
    assert.equal((await clear()).status,200);
    assert.equal((await clear()).status,409);
    assert.equal((await tool('desk_read_archive',{id:info.id})).text,'변경된 버전');
  });
}

test('device and shared-token clients cannot use personal archive or backup routes and tools',async t=>{
  const {json,preview,access,http,token}=await fixture(t);
  const id=await preview();
  const info=await json('/api/library/archive',{id});
  const cookie=access.addDevice('phone','192.0.2.1').map(c=>c.split(';')[0]).join('; ');
  t.mock.method(access,'isLocal',()=>false);
  t.mock.method(access,'hostAllowed',()=>true);
  const credentials:Record<string,string>[]=[{cookie},{authorization:'Bearer '+access.token}];
  for(const headers of credentials){
    for(const path of ['/api/library/archive/'+info.id,'/api/library/backup','/api/library-storage'])
      assert.equal((await http(path,undefined,headers)).status,403,path);
    for(const path of ['/api/library/backup','/api/library/thread','/api/library/archive','/api/library/search','/api/library-storage/clear'])
      assert.equal((await http(path,{id},headers)).status,403,path);
    const rpc={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'desk_read_archive',arguments:{id:info.id}}};
    const response=await http('/mcp',rpc,{...headers,'x-desk-session':token});
    if(response.ok)assert.equal((await response.json() as any).result.isError,true);
    else assert.ok([401,403].includes(response.status));
  }
});

test('gateway archives only a still-readable and unchanged peer preview, retaining the copy on revocation',async t=>{
  const {sharedPreview,json,http,file,tool}=await fixture(t,true);
  const {open,revoke,source}=await sharedPreview();
  const id=await open();
  const info=await json('/api/library/archive',{id});
  assert.equal(info.source,source);
  assert.equal(info.project,'공유');
  writeFileSync(file,'공유 문서 변경');
  assert.equal((await http('/api/library/archive',{id})).status,409);
  const latest=await open();
  revoke();
  const denied=await http('/api/library/archive',{id:latest});
  assert.equal(denied.status,403,await denied.text());
  assert.deepEqual((await json('/api/library/search',{})).documents,[info]);
  assert.deepEqual((await tool('desk_search_archives',{query:'공유 문서 변경'})).results,[]);
  assert.equal(await (await http('/api/library/archive/'+info.id)).text(),original);
});

test('백업에서 재구성 후 포크한 첫 사용자 메시지를 그대로 읽을 수 있다',async t=>{
  const {hub,folder,task,json}=await fixture(t);
  const text='사용자가 직접 편집한 재구성 내용';
  const {task_id:id}=hub.forkContext(task.id,text);
  const settings={folder,password:'example-test-password-2026'};
  await json('/api/library/backup',{...settings,action:'create'});
  const {selected:backup}=await json('/api/library/backup',{...settings,action:'unlock'});
  const result=await json('/api/library/search',{backup,taskIds:[id]});
  assert.equal(result.threads.length,1);
  assert.equal((await json('/api/library/thread',{id,backup})).thread.messages[0].text,text);
});
