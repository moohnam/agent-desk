import {splitId} from './federation.ts';
import {openSourceStream} from './sourceStream.ts';

/** Revision hints share the existing per-hub SSE transport; rule values never travel here. */
export function subscribePermissionRules(taskId:string,revision:()=>string|undefined,refresh:()=>void) {
  const stream=openSourceStream(splitId(taskId)[0]);
  let disconnected=false;
  stream.onerror=()=>{disconnected=true;};
  stream.onopen=()=>{if(disconnected){disconnected=false;refresh();}};
  stream.onmessage=event=>{
    let message;try{message=JSON.parse(event.data);}catch{return;}
    if(message?.type==='permission_rules'&&typeof message.revision==='string'&&message.revision!==revision())refresh();
  };
  return ()=>stream.close();
}
