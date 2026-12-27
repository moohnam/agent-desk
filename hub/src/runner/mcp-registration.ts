import {createHash,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {McpRegistration} from '../../../shared/mcp-consent.ts';
import {mcpRegistration} from '../../../shared/mcp-consent.ts';

export type McpSnapshot={fingerprint:string;name:string;source:McpRegistration['source'];target?:string;legacyConnection?:string};
const queues=new WeakMap<DatabaseSync,Map<string,Promise<unknown>>>();

/** Stores registration observations in the runner's existing SQLite connection.
 * A lost registry changes the identity namespace so old hub consent cannot match generation 1. */
export class McpRegistrationStore {
  private db:DatabaseSync;
  private namespace:string;
  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_registry_identity(id INTEGER PRIMARY KEY CHECK(id=1),namespace TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mcp_registry(key TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mcp_registry_observer(id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS mcp_registry_observed(key TEXT PRIMARY KEY,observer INTEGER NOT NULL)`);
    db.prepare('INSERT OR IGNORE INTO mcp_registry_identity(id,namespace) VALUES (1,?)').run(randomUUID());
    this.namespace=String(db.prepare('SELECT namespace FROM mcp_registry_identity WHERE id=1').get()!.namespace);
  }
  /** Serializes snapshot validation and registry writes for one logical registration.
   * Callers may have read the snapshot earlier; engine configuration and application are outside this queue. */
  capture(logicalKey:string,getSnapshot:()=>Promise<McpSnapshot>):Promise<McpRegistration> {
    if(!/^[a-f0-9]{64}$/.test(logicalKey))return Promise.reject(Error('MCP 등록 출처를 확인할 수 없습니다'));
    let queue=queues.get(this.db);if(!queue){queue=new Map();queues.set(this.db,queue);}
    const previous=queue.get(logicalKey)??Promise.resolve();
    const current=previous.catch(()=>{}).then(async()=>this.bind({logicalKey,...await getSnapshot()}));
    queue.set(logicalKey,current);
    void current.finally(()=>{if(queue!.get(logicalKey)===current)queue!.delete(logicalKey);}).catch(()=>{});
    return current;
  }
  private key(logicalKey:string){return createHash('sha256').update(this.namespace+':'+logicalKey).digest('hex');}
  private fingerprint(logicalKey:string){return this.db.prepare('SELECT fingerprint FROM mcp_registry WHERE key=?').get(this.key(logicalKey))?.fingerprint;}
  private bind(input:McpSnapshot&{logicalKey:string}):McpRegistration {
    if(!/^[a-f0-9]{64}$/.test(input.logicalKey))throw Error('MCP 등록 출처를 확인할 수 없습니다');
    const key=this.key(input.logicalKey);
    if(!mcpRegistration({...input,key,generation:1}))throw Error('MCP 적용 설정을 확인할 수 없습니다');
    const row=this.db.prepare(`INSERT INTO mcp_registry(key,fingerprint,generation) VALUES (?,?,1)
      ON CONFLICT(key) DO UPDATE SET generation=CASE WHEN fingerprint=excluded.fingerprint THEN generation ELSE generation+1 END,fingerprint=excluded.fingerprint
      RETURNING generation`).get(key,input.fingerprint) as {generation:number};
    return {...mcpRegistration({...input,key,generation:row.generation})!};
  }
  /** One observer per actual adapter instance; old first reports cannot replace newer bindings. */
  session(){
    const observer=Number(this.db.prepare('INSERT INTO mcp_registry_observer DEFAULT VALUES').run().lastInsertRowid);
    this.db.prepare('DELETE FROM mcp_registry_observer WHERE id < ?').run(observer);
    const bound=new Map<string,McpRegistration>();
    return {
      observe:async(logicalKey:string,snapshot:McpSnapshot)=>{
        const cached=bound.get(logicalKey);
        if(cached?.fingerprint===snapshot.fingerprint){if(!this.current(cached))throw Error('MCP 등록이 변경되었습니다');return cached;}
        return this.capture(logicalKey,async()=>{
          const last=this.db.prepare('SELECT observer FROM mcp_registry_observed WHERE key=?').get(logicalKey);
          if(last&&Number(last.observer)>observer){
            // An older instance may confirm the registration in force, never replace it.
            if(this.fingerprint(logicalKey)===snapshot.fingerprint)return snapshot;
            throw Error('이전 실행의 MCP 등록 보고입니다');
          }
          this.db.prepare('INSERT INTO mcp_registry_observed VALUES (?,?) ON CONFLICT(key) DO UPDATE SET observer=excluded.observer').run(logicalKey,observer);
          return snapshot;
        }).then(value=>{bound.set(logicalKey,value);return value});
      },
      current:(value:McpRegistration)=>this.current(value),
    };
  }
  current(value:McpRegistration):boolean {
    const r=mcpRegistration(value);if(!r)return false;
    const row=this.db.prepare('SELECT fingerprint,generation FROM mcp_registry WHERE key=?').get(r.key);
    return !!row&&row.fingerprint===r.fingerprint&&row.generation===r.generation;
  }
}

export type McpObserver=ReturnType<McpRegistrationStore['session']>;
