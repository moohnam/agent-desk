import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {Invitations,JOIN_NAMESPACE,joinMessage} from '../../hub/src/collaboration/invitations.ts';

test('서명한 참여 신청은 프로젝트 오너가 역할을 승인해야 계정과 권한을 함께 만든다',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'desk-invite-'))),db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true});});
  const make=(name:string)=>{
    const path=join(home,name);
    execFileSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',path]);
    return readFileSync(path+'.pub','utf8');
  };
  const auth=new WorkspaceAuth(db),s=new Collaboration(db),invites=new Invitations(s,auth);
  const actor={id:await auth.enroll('관리자',make('owner'),()=>{}),device:'owner'};
  const project=s.create('공유',home,actor.id,'관리자');
  const {token}=invites.create(project),workspace=auth.ssh.workspaceId,key=make('guest'),name='신청자';
  const input={project,workspace,key,name,token};
  const sign=(request:ReturnType<typeof invites.challenge>,who=name)=>{
    const message=joinMessage(workspace,token,who,key,request.id,request.expires,project);
    return execFileSync('ssh-keygen',['-q','-Y','sign','-f',join(home,'guest'),'-n',JOIN_NAMESPACE],{input:message,encoding:'utf8'});
  };
  const apply=async()=>{
    const challenge=invites.challenge(input);
    return invites.request(challenge.id,sign(challenge));
  };
  assert.throws(()=>invites.challenge({...input,project:'other'}));
  assert.throws(()=>invites.challenge({...input,workspace:'other'}));
  const bad=invites.challenge(input);
  await assert.rejects(invites.request(bad.id,sign(bad,'다른 사람')));
  assert.deepEqual(invites.list(project),[]);
  const first=invites.challenge(input),signature=sign(first);
  assert.deepEqual(await invites.request(first.id,signature),{status:'pending'});
  await assert.rejects(invites.request(first.id,signature));
  await apply();
  assert.equal(invites.list(project).length,1);
  const id=String(invites.list(project)[0].id);
  const owner=()=>assert.equal(s.member(project,actor.id).role,'Owner');
  await assert.rejects(invites.decide(actor,project,id,'Owner',owner));
  await assert.rejects(invites.decide(actor,'other',id,'Editor',owner));
  await invites.decide(actor,project,' '+id+' ',null,owner);
  assert.equal(invites.list(project).length,0);
  assert.equal(auth.ssh.peers().length,1);
  await apply();
  const next=String(invites.list(project)[0].id);
  const race=invites.decide(actor,project,next,'Viewer',owner);
  await invites.decide(actor,project,next,null,owner);
  await assert.rejects(race);
  assert.equal(auth.ssh.peers().length,1);
  await apply();
  await invites.decide(actor,project,String(invites.list(project)[0].id),'Viewer',owner);
  const guest=auth.ssh.peers().find(p=>p.peerId!==actor.id)!;
  assert.equal(guest.admin,false);
  assert.equal(s.member(project,guest.peerId).role,'Viewer');
  assert.deepEqual(await apply(),{status:'member'});
  s.change(actor,project,guest.peerId,'',null);
  await apply();
  await invites.decide(actor,project,String(invites.list(project)[0].id),'Editor',owner);
  assert.equal(s.member(project,guest.peerId).role,'Editor');
  assert.equal(auth.ssh.peers().length,2);
  // A cancelled link ends at once, also for one who already asked with it.
  const [open]=invites.links(project),waiting=invites.challenge(input);
  assert.deepEqual([invites.links(project).length,JSON.stringify(open).includes(token)],[1,false]);
  invites.cancel('other',String(open.id));
  assert.equal(invites.links(project).length,1);
  invites.cancel(project,String(open.id));
  assert.deepEqual(invites.links(project),[]);
  await assert.rejects(invites.request(waiting.id,sign(waiting)));
  assert.throws(()=>invites.challenge(input));
  const again=invites.create(project);
  assert.equal(invites.links(project)[0].id,again.id);
  db.prepare('UPDATE project_invites SET expires=0').run();
  assert.throws(()=>invites.challenge({...input,token:again.token}));
  assert.deepEqual(invites.links(project),[]);
});

test('동일 신규 키를 두 프로젝트에서 동시에 승인하면 각 역할이 한 번씩 적용된다',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'desk-join-both-')));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true});});
  const auth=new WorkspaceAuth(db),s=new Collaboration(db),invites=new Invitations(s,auth);
  const make=(name:string)=>{
    const path=join(home,name);
    execFileSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',path]);
    return readFileSync(path+'.pub','utf8');
  };
  const actor={id:await auth.enroll('owner',make('owner'),()=>{}),device:'owner'};
  const workspace=auth.ssh.workspaceId,key=make('guest'),name='guest';
  const submit=async(role:'Viewer'|'Editor')=>{
    const project=s.create(role,mkdtempSync(join(home,'project-')),actor.id,'owner');
    const {token}=invites.create(project);
    const {id,expires}=invites.challenge({project,workspace,key,name,token});
    const signature=execFileSync('ssh-keygen',['-q','-Y','sign','-f',join(home,'guest'),'-n',JOIN_NAMESPACE],
      {input:joinMessage(workspace,token,name,key,id,expires,project),encoding:'utf8'});
    assert.deepEqual(await invites.request(id,signature),{status:'pending'});
    const requestId=String(invites.list(project)[0].id);
    const decide=()=>invites.decide(actor,project,requestId,role,()=>assert.equal(s.member(project,actor.id).role,'Owner'));
    return {project,role,decide};
  };
  const requests=[await submit('Viewer'),await submit('Editor')];
  await Promise.all(requests.map(r=>r.decide()));
  assert.equal(auth.ssh.peers().length,2);
  const guest=auth.ssh.peers().find(p=>p.peerId!==actor.id)!;
  for(const {project,role,decide} of requests){
    assert.equal(s.member(project,guest.peerId).role,role);
    assert.deepEqual(invites.list(project),[]);
    await assert.rejects(decide,{status:409});
  }
});
