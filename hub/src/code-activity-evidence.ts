import {resolve,isAbsolute} from 'node:path';
import {codeIntent as classifyIntent} from '../../shared/code-evidence.ts';
export {codeCompletion,resultEvidence} from '../../shared/code-evidence.ts';
export type {CodeIntent} from '../../shared/code-evidence.ts';
export function codeIntent(name:string,input:unknown,cwd:string) {
 return classifyIntent(name,input,cwd,{resolve,isAbsolute});
}
