import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import type {TestContext} from 'node:test';

/** What `rmSync` does with an entry it cannot remove: as here, or stop there as on Linux, whatever order the folder lists. */
export const REMOVALS=['이 컴퓨터의 방식','이름순으로 지우다 멈춤','이름의 역순으로 지우다 멈춤'] as const;

export function removeLike(t:TestContext,how:typeof REMOVALS[number]){
  if(how===REMOVALS[0])return;
  const real=fs.rmSync;
  const remove:typeof fs.rmSync=(path,options)=>{
    if(!options?.recursive||!fs.lstatSync(path,{throwIfNoEntry:false})?.isDirectory())return real(path,options);
    const names=fs.readdirSync(path).sort();
    for(const name of how===REMOVALS[1]?names:names.reverse())remove(join(String(path),name),options);
    fs.rmdirSync(path);
  };
  const mocked=t.mock.method(fs,'rmSync',remove);
  syncBuiltinESMExports();
  t.after(()=>{mocked.mock.restore();syncBuiltinESMExports();});
}

/** All that may be left of a folder where `.a` and `z` cannot be emptied, nor those in `backups`. */
export const lockedEntries=['.a','.a/file','backups','backups/.a','backups/.a/file','backups/z','backups/z/file','z','z/file'];
