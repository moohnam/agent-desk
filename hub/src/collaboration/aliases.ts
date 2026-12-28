import type {DatabaseSync} from 'node:sqlite';
import {field} from './service.ts';

type Body=Record<string,unknown>;
// Each connection's database belongs to this hub, never to the shared server.
export function aliasClient<T>(db:DatabaseSync,send:(input:Body,more?:T)=>Promise<any>){
  db.exec('CREATE TABLE IF NOT EXISTS project_aliases(project TEXT PRIMARY KEY,name TEXT NOT NULL)');
  const display=<P extends {id:string;name:string}>(project:P):P=>{
    const saved=db.prepare('SELECT name FROM project_aliases WHERE project=?').get(project.id);
    return saved?{...project,name:String(saved.name)}:project;
  };
  return async(input:Body,more?:T)=>{
    const {alias,...request}=input;
    const name=input.action==='startProject'&&alias!==undefined?field(alias):undefined;
    const result=await send(request,more);
    if(input.action==='startProject'&&name!==undefined)
      db.prepare(`INSERT INTO project_aliases VALUES(?,?) ON CONFLICT(project) DO UPDATE SET name=excluded.name`)
        .run(result.id,name);
    if(input.action==='startProject'||input.action==='state')return display(result);
    if(input.action==='projects')return result.map(display);
    if(input.action==='sync'&&result.projects)return {...result,projects:result.projects.map(display)};
    if(input.action==='catalog')return {...result,projects:result.projects.map(display)};
    return result;
  };
}
