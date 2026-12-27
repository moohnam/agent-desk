import {observedCodeFact} from '../code-activity-location.ts';
import type {DatabaseSync} from 'node:sqlite';
import { ReusingDatabase } from '../sqlite.ts';
import {mkdirSync,chmodSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {validCodeFact,type CodeReceipt,type CodeFact} from '../../../shared/code-activity.ts';
import type {HubToRunner,RunnerEvent,RunnerToHub} from '../../../shared/protocol.ts';
import {codeIntent,codeCompletion,type CodeIntent} from '../code-activity-evidence.ts';

/** Separate from the display outbox: acknowledged history can be compacted without losing dedup. */
export class CodeCollector {
 private db:DatabaseSync;
 readonly epoch:string;
 private limit:number;
 constructor(path:string,limit=1024){
  this.limit=limit;
  mkdirSync(dirname(path),{recursive:true});this.db=new ReusingDatabase(path);if(path!==':memory:')chmodSync(path,0o600);
  this.db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS stream(session TEXT PRIMARY KEY,seq INTEGER NOT NULL DEFAULT 0,acked INTEGER NOT NULL DEFAULT 0,blocked INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS seen(session TEXT,id TEXT,PRIMARY KEY(session,id));
   CREATE TABLE IF NOT EXISTS pending(session TEXT,id TEXT,intent TEXT,closed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(session,id));
   CREATE TABLE IF NOT EXISTS output(session TEXT,seq INTEGER,body TEXT,PRIMARY KEY(session,seq));`);
  if(!this.db.prepare('PRAGMA table_info(stream)').all().some(column=>column.name==='blocked'))this.db.exec('ALTER TABLE stream ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0');
  if(!this.db.prepare('PRAGMA table_info(pending)').all().some(column=>column.name==='closed'))this.db.exec('ALTER TABLE pending ADD COLUMN closed INTEGER NOT NULL DEFAULT 0');
  this.epoch=String(this.db.prepare("SELECT value FROM meta WHERE key='epoch'").get()?.value??randomUUID());
  this.db.prepare("INSERT OR IGNORE INTO meta VALUES('epoch',?)").run(this.epoch);
  this.db.exec('UPDATE pending SET closed=1');
  for(const row of this.db.prepare('SELECT DISTINCT session FROM pending').all())this.flushClosed(String(row.session));
 }
 finishSession(session:string):CodeReceipt[]{
  this.db.prepare('UPDATE pending SET closed=1 WHERE session=?').run(session);
  return this.flushClosed(session);
 }
 private flushClosed(session:string):CodeReceipt[]{
  const receipts:CodeReceipt[]=[];
  for(const row of this.db.prepare('SELECT id,intent FROM pending WHERE session=? AND closed=1 LIMIT 32').all(session)){
   const id=String(row.id),intent=JSON.parse(String(row.intent)) as CodeIntent;
   const receipt=this.append(session,'done:'+id,{kind:'unknown',cwd:intent.cwd});
   if(receipt)receipts.push(receipt);
   if(receipt||this.db.prepare('SELECT 1 FROM seen WHERE session=? AND id=?').get(session,'done:'+id))this.db.prepare('DELETE FROM pending WHERE session=? AND id=?').run(session,id);
   else break;
  }
  return receipts;
 }

 close(){this.db.close();}
 private append(session:string,id:string,fact:CodeFact):CodeReceipt|undefined {
  if(this.db.prepare('SELECT blocked FROM stream WHERE session=?').get(session)?.blocked)return;
  const fallbackCwd=fact.cwd.startsWith('/')?fact.cwd.slice(0,4096):'/';
  if(!validCodeFact(fact))fact={kind:'unknown',cwd:fallbackCwd};
  this.db.exec('BEGIN IMMEDIATE');
  try{
   if(!this.db.prepare('INSERT OR IGNORE INTO seen VALUES(?,?)').run(session,id).changes){this.db.exec('COMMIT');return;}
   this.db.prepare('INSERT OR IGNORE INTO stream(session) VALUES(?)').run(session);
   if(Number(this.db.prepare('SELECT count(*) n FROM output WHERE session=?').get(session)!.n)>=this.limit-1){fact={kind:'unknown',cwd:fact.cwd};this.db.prepare('UPDATE stream SET blocked=1 WHERE session=?').run(session);this.db.prepare('UPDATE pending SET closed=1 WHERE session=?').run(session);}
   this.db.prepare('UPDATE stream SET seq=seq+1 WHERE session=?').run(session);
   const seq=Number(this.db.prepare('SELECT seq FROM stream WHERE session=?').get(session)!.seq);
   const receipt:CodeReceipt={version:1,epoch:this.epoch,seq,operation:id,fact};
   this.db.prepare('INSERT INTO output VALUES(?,?,?)').run(session,seq,JSON.stringify(receipt));
   this.db.exec('COMMIT');return receipt;
  }catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 confirmEpoch(command:Extract<HubToRunner,{type:'code_activity_epoch_check'}>):Extract<RunnerToHub,{type:'code_activity_epoch_confirm'}>|undefined {
  if(command.epoch!==this.epoch)return;
  return {...command,type:'code_activity_epoch_confirm',seq:Number(this.db.prepare('SELECT seq FROM stream WHERE session=?').get(command.sessionId)?.seq??0)};
 }
 acknowledge(session:string,epoch:string,seq:number):CodeReceipt[]{
  if(epoch!==this.epoch)return [];
  this.db.exec('BEGIN IMMEDIATE');try{
   this.db.prepare('UPDATE stream SET acked=max(acked,?) WHERE session=? AND seq>=?').run(seq,session,seq);
   const ack=Number(this.db.prepare('SELECT acked FROM stream WHERE session=?').get(session)?.acked??0);
   this.db.prepare('DELETE FROM output WHERE session=? AND seq<=?').run(session,ack);
   const row=this.db.prepare('SELECT seq,blocked FROM stream WHERE session=?').get(session);
   if(row?.blocked&&Number(row.seq)<=ack)this.db.prepare('UPDATE stream SET blocked=0 WHERE session=?').run(session);
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}
  return this.flushClosed(session);
 }
 replay(emit:(message:RunnerToHub)=>void){for(const row of this.db.prepare('SELECT session,body FROM output ORDER BY session,seq').all())emit({type:'code_activity',sessionId:String(row.session),receipt:JSON.parse(String(row.body))});}
 observe(session:string,event:RunnerEvent,cwd:string,prefix='',historical=false):CodeReceipt|undefined {
  if(event.kind!=='tool'&&event.kind!=='tool_result')return;
  if(this.db.prepare('SELECT blocked FROM stream WHERE session=?').get(session)?.blocked)return;
  const rawId=prefix+event.toolUseId,id=rawId.length>900?createHash('sha256').update(rawId).digest('hex'):rawId;
  if(historical){
   if(this.db.prepare('SELECT 1 FROM seen WHERE session=? AND id=?').get(session,'done:'+id))return;
   return this.append(session,'history:'+id,{kind:'unknown',cwd});
  }
  if(event.kind==='tool'){
   if(this.db.prepare('SELECT 1 FROM seen WHERE session=? AND id=?').get(session,'done:'+id))return;
   const intent=codeIntent(event.name,event.input,cwd);
   if(!this.db.prepare('SELECT 1 FROM pending WHERE session=? AND id=?').get(session,id)&&Number(this.db.prepare('SELECT count(*) n FROM pending WHERE session=?').get(session)!.n)>=32)return this.append(session,'done:'+id,{kind:'unknown',cwd:intent.cwd});
   this.db.prepare('INSERT OR IGNORE INTO pending(session,id,intent) VALUES(?,?,?)').run(session,id,JSON.stringify(intent));
   if(intent.kind!=='read')return this.append(session,'start:'+id,{kind:'running',cwd:intent.cwd});
   return;
  }
  const row=this.db.prepare('SELECT intent FROM pending WHERE session=? AND id=?').get(session,id);
  const intent:CodeIntent=row?JSON.parse(String(row.intent)):{kind:'unknown',cwd};
  const fact=observedCodeFact(codeCompletion(intent,event.isError,event.codeEvidence??{}),cwd);
  const receipt=this.append(session,'done:'+id,fact);
  this.db.prepare('DELETE FROM pending WHERE session=? AND id=?').run(session,id);
  return receipt;
 }
}
