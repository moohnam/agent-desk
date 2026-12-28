import {lstatSync,readdirSync,rmdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Removes a folder that can hold a login or an email address, and never throws. On Linux `rmSync` stops at the
 * first entry it cannot remove, and without an error at one that another process has just removed, so what is left
 * is then removed one by one. A link is removed itself, never what it leads to.
 */
export function removeFolder(path:string){
  // With a slash at the end, a link would mean the folder it leads to.
  path=path.replace(/\/+$/,'');
  try{rmSync(path,{recursive:true,force:true,maxRetries:2,retryDelay:50});}catch{/* one by one */}
  try{
    if(!lstatSync(path).isDirectory())return;
    for(const name of readdirSync(path))removeFolder(join(path,name));
    rmdirSync(path);
  }catch{/* gone, in use, or not ours to remove */}
}
