import {randomInt} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:net';

const given=new Set<number>();
/**
 * A port for something that opens it later. Tests running meanwhile get theirs from the system, which gives out those
 * from 32768 on Linux and 49152 on macOS, so one it chose here could be taken by then. These are below them.
 */
export async function freePort():Promise<number>{
  for(;;){
    const port=randomInt(20_000,32_000);
    if(given.has(port))continue;
    const server=createServer().listen(port,'127.0.0.1');
    try{await once(server,'listening');}
    catch(e){if((e as NodeJS.ErrnoException).code==='EADDRINUSE')continue;throw e;}
    await new Promise(done=>server.close(done));
    given.add(port);
    return port;
  }
}
