// Isolate dispatch overhead. These measurements do not include rendering, networking or model latency.
import {strict as assert} from 'node:assert';
import {createSourceStreams} from '../web/src/sourceStream.ts';
import {listenForDeckKeys} from '../web/src/keys.ts';

function compare(scenario, run){
  const samples=[[],[]];
  for(let trial=0;trial<10;trial++){
    for(const candidate of trial%2?[1,0]:[0,1]){
      const elapsed=run(Boolean(candidate));
      if(trial>0)samples[candidate].push(elapsed);
    }
  }
  const [previousMs,currentMs]=samples.map(group=>Number(group.sort((a,b)=>a-b)[4].toFixed(3)));
  console.log(JSON.stringify({scenario,previousMs,currentMs,unit:'median of 9 runs (ms)'}));
}

const packets=Array.from({length:1000},(_,id)=>({data:JSON.stringify({
  source:'local',message:{type:'event',event:{id,payload:{text:'문'.repeat(2048)}}}
})}));
for(const count of [1,3])compare('SSE 1000 events, '+count+' subscribers',current=>{
  const socket={onmessage:null,onerror:null,close(){}};
  const open=createSourceStreams(()=>socket);
  const ids=Array(count).fill(0);
  const streams=ids.map((_,i)=>{
    const stream=open('local');
    // Reproduce the previous per-subscriber JSON round trip on the same transport.
    stream.onmessage=({data})=>{
      const message=current?data:JSON.parse(JSON.stringify(data));
      assert.equal(message.event.id,ids[i]++);
    };
    return stream;
  });
  const start=performance.now();
  for(const packet of packets)socket.onmessage(packet);
  const elapsed=performance.now()-start;
  streams.forEach(stream=>stream.close());
  assert.deepEqual(ids,Array(count).fill(packets.length));
  return elapsed;
});

compare('10000 commits, key and message every 10 commits',current=>{
  const target=new EventTarget();
  const ref={current:null};
  const start=performance.now();
  let cleanup=current?listenForDeckKeys(target,ref):undefined;
  let key=-1,message=-1,hits=0;
  for(let id=0;id<10000;id++){
    const onKey=()=>{key=id;hits++;},onDocumentKey=()=>{message=id;hits++;};
    if(current)ref.current={onKey,onDocumentKey};
    else {
      cleanup?.();
      target.addEventListener('keydown',onKey);
      target.addEventListener('message',onDocumentKey);
      cleanup=()=>{target.removeEventListener('keydown',onKey);target.removeEventListener('message',onDocumentKey);};
    }
    if(id%10===0){
      target.dispatchEvent(new Event('keydown'));target.dispatchEvent(new Event('message'));
      assert.equal(key,id);assert.equal(message,id);
    }
  }
  cleanup();
  assert.equal(hits,2000);
  return performance.now()-start;
});
