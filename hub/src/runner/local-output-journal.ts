import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import { ReusingDatabase } from '../sqlite.ts';
import {closeSync,openSync,lstatSync} from 'node:fs';
import {isRunnerOutput,wireSequence} from './wire.ts';
import {checkRunnerToHub} from '../../../shared/protocol.ts';

export interface JournalRecord {sequence:number; line:string}

/** Single writer, opened only by the daemon which actually owns the listening port.
 * The sequence survives an empty queue. Never reuse it after a crash between commit and ACK. */
export class LocalOutputJournal {
  private db:DatabaseSync;
  readonly stream:string;
  private last:number;
  get next(){return this.last;}
  constructor(path:string) {
    try {closeSync(openSync(path,'wx',0o600));}
    catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
    const info=lstatSync(path);
    if(!info.isFile() || info.nlink!==1 || (process.getuid && (info.uid!==process.getuid() || (info.mode&0o077))))
      throw new Error('러너 출력 기록의 소유자와 접근 권한을 확인하세요.');
    this.db=new ReusingDatabase(path);
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS identity(id INTEGER PRIMARY KEY CHECK(id=1),stream TEXT NOT NULL,last INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS pending(sequence INTEGER PRIMARY KEY,line TEXT NOT NULL);`);
      this.db.prepare('INSERT OR IGNORE INTO identity VALUES (1,?,0)').run(randomUUID());
      const meta=this.db.prepare('SELECT stream,last FROM identity').get()!;
      if(typeof meta.stream!=='string'||meta.stream.length!==36||!(meta.last===0 || wireSequence(meta.last)))
        throw new Error('러너 출력 기록의 순번이 손상되었습니다.');
      this.stream=meta.stream;
      this.last=meta.last;
    } catch(error) { this.db.close();throw error; }
  }
  *recover():Generator<JournalRecord>{
    for(const {sequence,line} of this.db.prepare('SELECT sequence,line FROM pending ORDER BY sequence').iterate()){
      const message=typeof line==='string'?checkRunnerToHub(JSON.parse(line)):null;
      if(typeof line!=='string'||!message||typeof message==='string'||!isRunnerOutput(message)||!wireSequence(sequence)||sequence>this.next)
        throw new Error('러너 출력 기록의 형식을 확인할 수 없습니다.');
      yield {sequence,line};
    }
  }
  commit(rows:JournalRecord[],ack:number,changed:JournalRecord[]=[]) {
    if(!rows.length && !ack && !changed.length)return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if(ack)this.db.prepare('DELETE FROM pending WHERE sequence<=?').run(ack);
      for(const row of changed)this.db.prepare('UPDATE pending SET line=? WHERE sequence=?').run(row.line,row.sequence);
      if(rows.length){
        const save=this.db.prepare('INSERT INTO pending VALUES (?,?)');
        for(const row of rows)save.run(row.sequence,row.line);
        if(!this.db.prepare('UPDATE identity SET last=? WHERE last<?').run(rows.at(-1)!.sequence,rows[0].sequence).changes)
          throw new Error('러너 출력 순번이 역전되었습니다.');
      }
      this.db.exec('COMMIT');
      if(rows.length)this.last=rows.at(-1)!.sequence;
    }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
  }
  close(){this.db.close();}
}
