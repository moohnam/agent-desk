import {opendir,stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {validPathRequest,type PathEntry,type PathRequest} from '../../../shared/path-completion.ts';

export class PathCompletion {
  private cache=new Map<string,{stamp:string;entries:(PathEntry & {link?:true})[];truncated:boolean}>();
  async read(request:PathRequest) {
    if(!validPathRequest(request))throw Error('경로 조회 형식이 잘못되었습니다');
    const directory=resolve(request.directory.startsWith('~/')?join(homedir(),request.directory.slice(2)):request.directory);
    const info=await stat(directory);
    if(!info.isDirectory())throw Error('디렉터리가 아닙니다');
    const stamp=`${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
    let cached=this.cache.get(directory);
    if(!cached || cached.stamp!==stamp){
      const entries:(PathEntry & {link?:true})[]=[];let truncated=false,scanned=0;
      const dir=await opendir(directory);
      for await(const entry of dir){
        if(scanned++>=10000){truncated=true;break;}
        if(/[\0\r\n]/.test(entry.name))continue;
        if(entry.isSymbolicLink()){entries.push({name:entry.name,directory:false,link:true});continue;}
        if(entry.isDirectory()||entry.isFile())entries.push({name:entry.name,directory:entry.isDirectory()});
      }
      cached={stamp,entries,truncated};
      if(this.cache.size>=100)this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(directory,cached);
    }
    const prefix=request.prefix.normalize('NFC');
    const candidates=cached.entries.filter(e=>e.name.normalize('NFC').startsWith(prefix)&&(!e.name.startsWith('.')||prefix.startsWith('.'))&&(!request.directoriesOnly||e.directory||e.link));
    const matches:PathEntry[]=[];
    let links=0,truncated=cached.truncated;
    for(const entry of candidates){
      let isDirectory=entry.directory;
      if(entry.link){
        if(links++>=1000){truncated=true;continue;}
        try{const target=await stat(join(directory,entry.name));isDirectory=target.isDirectory();if(!isDirectory&&!target.isFile())continue;}catch{continue;}
      }
      if(!request.directoriesOnly||isDirectory)matches.push({name:entry.name,directory:isDirectory});
    }
    matches.sort((a,b)=>Number(b.directory)-Number(a.directory)||a.name.localeCompare(b.name));
    return {entries:matches.slice(0,100),truncated:truncated||matches.length>100};
  }
}
