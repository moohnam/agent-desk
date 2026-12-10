import type {DatabaseSync} from 'node:sqlite';
import {mcpRegistration,type McpRegistration} from '../../shared/mcp-consent.ts';

type Owner={runnerId:string;engine:string};
type Row={generation:number;fingerprint:string;conflict:number;approved_generation:number|null};
export type McpConsentState='required'|'approved'|'stale'|'conflict';
/** The owning hub persists consent independently from individual execution decisions.
 * Call mutations in the hub's existing approval transaction, not a second transaction. */
export class McpConsents {
  private db:DatabaseSync;
  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_connection_consent(
      runner_id TEXT NOT NULL,engine TEXT NOT NULL,connection_key TEXT NOT NULL,
      generation INTEGER NOT NULL,fingerprint TEXT NOT NULL,conflict INTEGER NOT NULL DEFAULT 0,
      approved_generation INTEGER,approved_at TEXT,
      PRIMARY KEY(runner_id,engine,connection_key));
      CREATE TABLE IF NOT EXISTS mcp_consent_waiter(approval_id TEXT PRIMARY KEY,received_auto INTEGER NOT NULL)`);
    const columns=new Set(db.prepare('PRAGMA table_info(mcp_connection_consent)').all().map(c=>c.name));
    for(const name of ['registration_json','reviewed_rules_json'])if(!columns.has(name))db.exec(`ALTER TABLE mcp_connection_consent ADD COLUMN ${name} TEXT`);
  }
  private identity(owner:Owner,value:McpRegistration){
    const registration=mcpRegistration(value);
    if(!registration||!owner.runnerId||!['claude','codex'].includes(owner.engine))throw Error('MCP 연결 근거를 확인할 수 없습니다');
    return registration;
  }
  private row(owner:Owner,r:McpRegistration){return this.db.prepare('SELECT generation,fingerprint,conflict,approved_generation FROM mcp_connection_consent WHERE runner_id=? AND engine=? AND connection_key=?').get(owner.runnerId,owner.engine,r.key) as Row|undefined;}
  /** Observe only runner-ordered applied generations. Late old instances cannot restore trust. */
  observe(owner:Owner,value:McpRegistration):McpConsentState {
    const r=this.identity(owner,value),old=this.row(owner,r);
    if(!old){
      this.db.prepare('INSERT INTO mcp_connection_consent(runner_id,engine,connection_key,generation,fingerprint) VALUES (?,?,?,?,?)').run(owner.runnerId,owner.engine,r.key,r.generation,r.fingerprint);
    }else if(r.generation>old.generation){
      this.db.prepare('UPDATE mcp_connection_consent SET generation=?,fingerprint=?,conflict=0,approved_generation=NULL,approved_at=NULL WHERE runner_id=? AND engine=? AND connection_key=?').run(r.generation,r.fingerprint,owner.runnerId,owner.engine,r.key);
    }else if(r.generation===old.generation&&r.fingerprint!==old.fingerprint){
      this.db.prepare('UPDATE mcp_connection_consent SET conflict=1,approved_generation=NULL,approved_at=NULL WHERE runner_id=? AND engine=? AND connection_key=?').run(owner.runnerId,owner.engine,r.key);
    }
    const latest=this.row(owner,r);
    if(latest?.generation===r.generation&&latest.fingerprint===r.fingerprint)this.db.prepare('UPDATE mcp_connection_consent SET registration_json=? WHERE runner_id=? AND engine=? AND connection_key=?').run(JSON.stringify(r),owner.runnerId,owner.engine,r.key);
    return this.state(owner,r);
  }
  state(owner:Owner,value:McpRegistration):McpConsentState {
    const r=this.identity(owner,value),row=this.row(owner,r);
    if(!row)return 'required';
    if(row.generation!==r.generation)return 'stale';
    if(row.conflict||row.fingerprint!==r.fingerprint)return 'conflict';
    return row.approved_generation===r.generation?'approved':'required';
  }
  list(owner:Owner){
    return this.db.prepare('SELECT registration_json FROM mcp_connection_consent WHERE runner_id=? AND engine=?').all(owner.runnerId,owner.engine)
      .flatMap(row=>{try{const registration=mcpRegistration(JSON.parse(String(row.registration_json)));return registration?[{registration,state:this.state(owner,registration)}]:[]}catch{return []}});
  }
  revoke(owner:Owner,key:string,generation:number){
    const row=this.db.prepare('SELECT generation FROM mcp_connection_consent WHERE runner_id=? AND engine=? AND connection_key=?').get(owner.runnerId,owner.engine,key);
    if(!row||row.generation!==generation)throw Error('연결이 변경되었습니다. 최신 내용을 확인해 주세요');
    this.db.prepare('UPDATE mcp_connection_consent SET approved_generation=NULL,approved_at=NULL WHERE runner_id=? AND engine=? AND connection_key=?').run(owner.runnerId,owner.engine,key);
  }
  rememberWaiter(approvalId:string,receivedAuto:boolean){
    this.db.prepare('INSERT OR IGNORE INTO mcp_consent_waiter VALUES (?,?)').run(approvalId,receivedAuto?1:0);
  }
  wasAuto(approvalId:string){return this.db.prepare('SELECT received_auto FROM mcp_consent_waiter WHERE approval_id=?').get(approvalId)?.received_auto===1;}
  forgetWaiter(approvalId:string){this.db.prepare('DELETE FROM mcp_consent_waiter WHERE approval_id=?').run(approvalId);}
  /** The caller must first validate UI intent, pending request, authority and runner availability.
   * This method never infers consent from a one-shot allow or a Whitelist match. */
  approve(owner:Owner,value:McpRegistration,at:string,reviewedRules?:unknown){
    const r=this.identity(owner,value),state=this.state(owner,r);
    if(!this.row(owner,r)||state==='stale'||state==='conflict')throw Error('MCP 연결 설정이 달라졌습니다. 새 요청을 확인해 주세요');
    this.db.prepare('UPDATE mcp_connection_consent SET approved_generation=?,approved_at=?,reviewed_rules_json=? WHERE runner_id=? AND engine=? AND connection_key=?').run(r.generation,at,JSON.stringify(reviewedRules??null),owner.runnerId,owner.engine,r.key);
  }
}
/** Never wake an already pending ask request because another card established trust.
 * Questions/login/sensitive operations must be excluded before reaching this function. */
export function canResumeMcpAuto(input:{state:McpConsentState;receivedMode:'default'|'auto';currentMode:'default'|'auto';waitingForConnectionOnly:boolean;ordinaryToolApproval:boolean}){
  return input.state==='approved'&&input.receivedMode==='auto'&&input.currentMode==='auto'&&input.waitingForConnectionOnly&&input.ordinaryToolApproval;
}
