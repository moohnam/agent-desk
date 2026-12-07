import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { parseCompose } from '../../shared/compose.ts';
import { connectorInputScopes } from '../../shared/connector-tags.ts';

// Each row pins every output field, including preserved text and connector admission.
const result=(body:string, fields:Record<string,unknown>={})=>({mention:undefined,mode:undefined,
  engine:undefined,model:undefined,effort:undefined,delivery:undefined,skills:[],body,...fields});
const rows: {text:string; expected:ReturnType<typeof result>; scopes:string[]}[]=[];
function row(text:string,body:string,fields:Record<string,unknown>={},scopes:string[]=[]) {
  rows.push({text,expected:result(body,fields),scopes});
}
for(const literal of ['> 원 요청: #auto 실행','- #auto 설명','<!-- #auto -->',
  '| 모드 | 태그 |\n|-|-|\n| 자동 | #auto |','| x |\n|:--|\n| #auto |',
  '# 제목 #auto','[^a]: #auto','"예시 #auto"',"'예시 #auto'",'<code> #auto </code>',
  '`x #auto`','\\``x #auto 확인`','- a\n\n  #auto 설명','1. a\n\n   #auto 설명',
  '- a\n  ```\n  예시\n  ```\n\n  #auto 설명',
  '```\n> ```\n#auto\n```','```\n- ```\n#auto\n```',
  '[example #auto ][ref]\n\n[ref]: https://example.test']) {
  row('#ask\n'+literal,literal,{mode:'default'});
}
for(const direct of ['Vec<String> 설명 #ask','Promise<void> 설명 #ask','<yes> 설명 #ask',
  '로그에 "connection reset #ask',"'90s 이야기 #ask",'$5 비용 #ask 이후 $10',
  '이 함수 고쳐 줘\n    #ask 확인 받고 진행','로그에 ` 하나\n\n#ask\n\n다음 ` 확인',
  '[1단계\n\n#ask 진행\n\n2단계]','[링크](http://x 설명\n\n#ask 진행\n\n) 끝',
  '2024. 12. 회의록 #ask']) {
  row('#auto\n'+direct,direct.replace('#ask','').trim(),{mode:'default'});
}
row('#ask\n배열 a[0 과 #auto 처리 b]','배열 a[0 과  처리 b]',{mode:'auto'});
row('#ask\n작업:\n2. 둘 #auto','작업:\n2. 둘',{mode:'auto'});
row('#ask\nx | y #auto\n|---|','x | y \n|---|',{mode:'auto'});
row('- A\n- B\n#now','- A\n- B',{delivery:'now'});
row('> 로그\n#codex 진행','> 로그\n 진행',{engine:'codex'});
row('- #review 이 PR 봐줘','-  이 PR 봐줘',{skills:['review']});
row('- #review #auto 예시','-  #auto 예시',{skills:['review']});
row('@w - #slack 요약','- Slack 요약',{mention:{name:'w',no:undefined,path:undefined}},['slack']);
row('#ask #opus #high #later 설명 #auto #sonnet #low #now','설명',{mode:'auto',model:'sonnet',effort:'low',delivery:'now'});
for(const [reference,definition] of [['ref','> [ref]: https://x.test'],['ref','- [ref]: https://x.test'],
  ['re f','[re\nf]: https://x.test'],['a\\]b','[a\\]b]: https://x.test'],['STRASSE','[straße]: https://x.test'],
  ['re`f`','[re`f`]: https://x.test'],['<ref>','[<ref>]: https://x.test']]) {
  const literal='[example #auto ]['+reference+']\n\n'+definition;
  row('#ask\n'+literal,literal,{mode:'default'});
}
for(const definition of ['[ref]:','[ref]: invalid url'])
  row('#ask\n[example #auto ][ref]\n\n'+definition,'[example  ][ref]\n\n'+definition,{mode:'auto'});
for(const eol of ['\n','\r','\r\n']) {
  for(const literal of ['```'+eol+'#auto'+eol+'```',eol+'    #auto',eol+' \t#auto'])
    row('#ask'+eol+literal,literal.trim(),{mode:'default'});
  row('#ask'+eol+'`예시'+eol+'#auto'+eol+'`','`예시'+eol+'#auto'+eol+'`',{mode:'default'});
  row('로그'+eol+'```'+eol+'#slack'+eol,'로그'+eol+'```'+eol+'#slack');
  row('로그'+eol+eol+'    #slack','로그'+eol+eol+'    #slack');
}
test('review corpus pins all controls, preserved body and connector permissions',()=>{
  for(const {text,expected,scopes} of rows) {
    assert.deepEqual(parseCompose(text,['review']),expected,text);
    assert.deepEqual(connectorInputScopes('POST','/compose',{text}),scopes,text);
  }
});

test('seeded Markdown oracle protects literal tags across block and inline contexts',()=>{
  const parser=unified().use(remarkParse).use(remarkGfm);
  const wrappers=[(s:string)=>'`'+s+'`',(s:string)=>'`` '+s+' ``',(s:string)=>'\\``'+s+'`',
    (s:string)=>'```text\n'+s+'\n```',(s:string)=>'~~~\n'+s+'\n~~~',(s:string)=>'    '+s,
    (s:string)=>'- note\n\n  '+s,(s:string)=>'1. note\n\n   '+s,(s:string)=>'> '+s,
    (s:string)=>'| A | B |\n|-|-|\n| x | '+s+' |',(s:string)=>'<div>\n'+s+'\n</div>',
    (s:string)=>'a\\|b | c\n--- | ---\n'+s+' | x',
    (s:string)=>'---\n    '+s,(s:string)=>'| a | b |\n| - | - |\n    '+s,
    (s:string)=>'[label '+s+'](https://example.test)',
    (s:string)=>'[label '+s+'][ref]\n\n[ref]: https://example.test',
    (s:string)=>'[label '+s+'][ref]\n\n> [ref]: https://example.test',
    (s:string)=>'[label '+s+'][STRASSE]\n\n- [straße]: https://example.test'];
  let seed=0x2925;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  let comparisons=0;
  for(let i=0;i<480;i++) {
    const tag=i%2?'#auto':'#slack', wrapper=wrappers[random()%wrappers.length];
    const eol=['\n','\r','\r\n'][random()%3];
    const text=('#ask\n\n'+wrapper('sample '+tag+' example')).replaceAll('\n',eol);
    const offset=text.indexOf(tag),tree=parser.parse(text);
    let literal=false;
    function visit(node:any) {
      if(['code','inlineCode','list','blockquote','table','html','link','linkReference'].includes(node.type) &&
        node.position?.start.offset<=offset && node.position?.end.offset>offset)literal=true;
      for(const child of node.children??[])visit(child);
    }
    visit(tree);assert.ok(literal,'oracle fixture must be literal: '+text);
    assert.equal(parseCompose(text).mode,'default',text);
    assert.deepEqual(connectorInputScopes('POST','/compose',{text}),[],text);
    comparisons++;
  }
  assert.equal(comparisons,480);
});

test('1–2 MiB adversarial delimiters stay bounded in a terminable worker', {timeout:60000}, async()=>{
  const moduleUrl=new URL('../../shared/compose.ts',import.meta.url).href;
  await new Promise<void>((resolve,reject)=>{
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');
      (async()=>{const {parseCompose}=await import(${JSON.stringify(moduleUrl)});
      const patterns=[n=>'a|b\\n|---'+' '.repeat(n)+'x #ask',n=>'a|b\\n'+' '.repeat(n)+'| x #ask',
        n=>'['.repeat(n)+' #ask',n=>'[a](\\n\\n'.repeat(Math.floor(n/7))+' #ask',
        n=>'\\\\'.repeat(n)+' #ask',n=>'\\x60 '.repeat(Math.floor(n/2))+' #ask',
        n=>'<a>'.repeat(Math.floor(n/3))+' #ask',n=>('| : - ').repeat(Math.floor(n/6))+' #ask',
        n=>'" '.repeat(Math.floor(n/2))+' #ask',n=>'~~ '.repeat(Math.floor(n/3))+' #ask',
        n=>'\\r\\n \\t'.repeat(Math.floor(n/4))+' #ask',n=>'<!--'+' '.repeat(n)+' #ask',
        n=>'---\\n'.repeat(Math.floor(n/4))+' #ask',n=>'#'.repeat(n)+' #ask',
        n=>'['.repeat(n/2)+']'.repeat(n/2)+' #ask\\n\\n[ref]: https://example.test',
        n=>'<b>#1</b> '.repeat(Math.floor(n/10))+' #ask\\n\\n[ref]: https://example.test'];
      for(let p=0;p<patterns.length;p++){let previous=0;for(const size of [1048576,2097152]){
        const text=patterns[p](size),start=performance.now(),cpu=process.cpuUsage();parseCompose(text);
        const ms=performance.now()-start,used=process.cpuUsage(cpu),cpuMs=(used.user+used.system)/1000;
        if(cpuMs>5000 || (previous && cpuMs>Math.max(1500,previous*5)))throw Error('pattern '+p+' size '+size+' CPU ms '+cpuMs);
        parentPort.postMessage({p,size,ms,cpuMs});previous=cpuMs;
      }}parentPort.postMessage('done');})().catch(e=>{throw e;});`,{eval:true});
    const timeout=setTimeout(()=>{void worker.terminate();reject(new Error('adversarial scanner exceeded 50 seconds'));},50000);
    worker.on('message',message=>{if(message==='done'){clearTimeout(timeout);resolve();}else console.log('tag worst-case',message);});
    worker.on('error',error=>{clearTimeout(timeout);reject(error);});
    worker.on('exit',code=>{clearTimeout(timeout);if(code)reject(new Error('worker exit '+code));});
  });
});
