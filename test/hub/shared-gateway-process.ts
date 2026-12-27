// The gateway of shared-execution.test.ts, in a process of its own so that it can be killed.
// It differs from index.ts only in how it reaches the shared server: a socket instead of SSH.
import {join} from 'node:path';
import {Access} from '../../hub/src/access.ts';
import {CollaborationLinks} from '../../hub/src/collaboration/links.ts';
import {Store} from '../../hub/src/db.ts';
import {createHttpServer} from '../../hub/src/http.ts';
import {Hub} from '../../hub/src/hub.ts';
import {hubBlockers} from '../../hub/src/runtime-control.ts';
import {WorkspaceLinks} from '../../hub/src/workspace-links.ts';

const [dir,authority,token,port]=process.argv.slice(2);
const store=new Store(join(dir,'gateway.db'));
const hub=new Hub(store,{runner:()=>({connected:false,id:null,engines:new Set(),has:()=>false,handle:()=>{throw Error('작업 명령은 로컬 작업공간으로 전달해야 합니다');}})});
const workspaces=new WorkspaceLinks(store,hub.skills);
const localAuthorityId=await workspaces.configureLocal(authority,token);
const collaboration=new CollaborationLinks(store.database,join(dir,'collaboration'),hub.skills,
  ()=>({socket:join(dir,'rpc'),open:async()=>{},close:()=>{}}));
createHttpServer(hub,new Access(join(dir,'access-token'),Number(port)),join(dir,'uploads'),{workspaces,localAuthorityId,collaboration})
  .listen(Number(port),'127.0.0.1',()=>console.log('ready'));
process.on('message',()=>process.send!(hubBlockers(hub)));
