import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { parseCompose, mentionsIn } from '../../shared/compose.ts';
import { connectorInputScopes } from '../../shared/connector-tags.ts';
import { codeMask, normalizeTagInput } from '../../shared/tag-syntax.ts';

const parser=unified().use(remarkParse).use(remarkGfm,{singleTilde:false}).use(remarkMath);
function oracleMask(text:string) {
  const chars=text.split('');
  const stack:any[]=[parser.parse(text)];
  while(stack.length) {
    const node=stack.pop();
    if(node.type==='code'||node.type==='inlineCode') {
      for(let i=node.position.start.offset;i<node.position.end.offset;i++)
        if(chars[i]!=='\n'&&chars[i]!=='\r')chars[i]='\0';
    } else for(const child of node.children??[])stack.push(child);
  }
  return chars.join('');
}

// Complete outputs are pinned independently of the implementation and oracle.
const tagSet='#auto #codex #sonnet #low #now #review #slack';
const empty={mention:undefined,mode:undefined,engine:undefined,model:undefined,
  effort:undefined,delivery:undefined,skills:[]};
const active={...empty,mode:'auto',engine:'codex',model:'sonnet',effort:'low',delivery:'now',skills:['review']};
test('only code is literal for every tag category, including nested fences and CR',()=>{
  const literal=[(s:string)=>'```\n'+s+'\n```',(s:string)=>'~~~\n'+s+'\n~~~',
    (s:string)=>'    '+s,(s:string)=>'` '+s+' `',(s:string)=>'> ```\n> '+s+'\n> ```',
    (s:string)=>'- ~~~\n  '+s+'\n  ~~~'];
  const applied:[(s:string)=>string,string][]=[
    [s=>'> '+s,'>       Slack'],[s=>'- '+s,'-       Slack'],
    [s=>'<!-- '+s+' -->','<!--       Slack -->'],[s=>'" '+s+' "','"       Slack "'],
    [s=>'[ '+s+' ]','[       Slack ]'],[s=>'~~ '+s+' ~~','~~       Slack ~~'],
    [s=>'| x | y |\n|-|-|\n| '+s+' | x |','| x | y |\n|-|-|\n|       Slack | x |'],
    [s=>'[r]: /url " '+s+' "','[r]: /url "       Slack "']];
  for(const eol of ['\n','\r','\r\n'])for(const wrap of literal) {
    const input=wrap(tagSet).replaceAll('\n',eol);
    assert.deepEqual(parseCompose(input,['review']),{...empty,body:normalizeTagInput(input).trim()},input);
    assert.deepEqual(connectorInputScopes('POST','/compose',{text:input}),[],input);
  }
  for(const [wrap,body] of applied) {
    const input=wrap(tagSet);
    assert.deepEqual(parseCompose(input,['review']),{...active,body},input);
    assert.deepEqual(connectorInputScopes('POST','/compose',{text:input}),['slack'],input);
  }
  assert.deepEqual(parseCompose('#ask #opus #high #later #auto #sonnet #low #now'),
    {...empty,mode:'auto',model:'sonnet',effort:'low',delivery:'now',body:''});
});

test('r23/r24 code boundaries remain protected while surrounding markup applies tags',()=>{
  const rows:[string,'auto'|'default'][]=[
    ['#ask\n\n``` a`b\n```\n#auto','default'],
    ['#ask\n\n<!-- note -->\n    #auto','default'],
    ['#ask\n\nheading\n===\n    #auto','default'],
    ['#ask\r```\r#auto\r','default'],
    ['#ask\n\\``x #auto example`','default'],
    ['#auto\n`one\n\n#ask\n\ntwo`','default'],
    ['#ask\n\n- first `\n- next` #auto example','auto'],
    ['#ask\n\n> first `\n> next` #auto example','auto'],
    ['#ask\n\n> `first\n> #auto example`','default'],
    ['#ask\n\n<div>\n    #auto','auto'],
    ['#ask\n\n| a | b |\n|-|-|\n#auto','auto'],
    ['#ask\n\n1. first\nlazy\n2. #auto example','auto'],
  ];
  for(const [text,mode] of rows) {
    assert.equal(parseCompose(text).mode,mode,text);
    assert.equal(codeMask(text),oracleMask(text),text);
    const connector=text.replaceAll('#auto','#slack').replaceAll('#ask','text');
    const expected=[...oracleMask(connector).matchAll(/(^|\s)#slack(?=\s|$)/g)].length?['slack']:[];
    assert.deepEqual(connectorInputScopes('POST','/compose',{text:connector}),expected,text);
  }
});

// The reviewer r24 corpus generator, fixed seed; no skipped Markdown contexts.
const SEED=101;
let s = SEED;
const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const prefixes = ['', '', '', '', '- ', '* ', '+ ', '1. ', '2. ', '2) ', '10. ', '> ', '> > ', '>', '  ', '   ', '    ', '      ', '\t', '> - ', '- > ', '  - ', '1. - ', '- [ ] ', '2024. '];
const words = ['a', 'b', 'x y', '#auto', '#auto', '#slack', '#ask', '`', '``', '`#auto`', '|', '| a |', '|-|', '---', '===', '<div>', '</div>', '<b>', '</b>', '<!--', '-->', '[a]', '[a]: /u', '[x](y)', ']', '[', '(', ')', '\\', '\\`', '$', '$$', '~~', '~~a', 'a~~', '```', '~~~', '#', '##', '[^1]', '[^1]:', '**', '*', '_', '<https://x>', '&amp;', ':-:', '|:-|', 'q'];
const blocks = [
  () => pick(['- ', '* ', '1. ', '2. ', '10) ']) + 'item ' + pick(['#auto', '#slack', 'x']) + pick(['', '\n  more #auto', '\n\n  para #auto', '\nlazy #auto', '\nlazy\nlazy2 #auto', '\n    deep #auto']),
  () => '> quote ' + pick(['#auto', 'x']) + pick(['', '\n> more #auto', '\nlazy #auto', '\n>\n> #auto']),
  () => pick(['```', '~~~', '````', ' ```', '   ~~~']) + pick(['', 'js', ' a`b']) + '\n#auto\n' + pick(['```', '~~~', '````', '', ' ```', '    ```']),
  () => '    code #auto',
  () => pick(['| a | b |', 'a | b', '|a|', 'a\\|b | c']) + '\n' + pick(['|-|-|', '--- | ---', '|:-|', '|-|', ':-: | -']) + '\n' + pick(['| #auto | x |', '#auto | x', '| #auto |', 'x #auto']),
  () => pick(['<div>', '<details>', '<pre>', '<!--', '<b>', '<table>', '<p>', '<script>', '<?x', '<!X', '<![CDATA[']) + pick(['', ' #auto', '\n#auto']) + pick(['', '\n</div>', '\n-->', '\n</b>', '\n</pre>', '\n?>', '\n]]>', '>']),
  () => '[' + pick(['a', 'ref', 'A b']) + ']: ' + pick(['/u', '<x y>', '/u "t #auto"', '\n  /u', '/u\n  "t\n#auto"']),
  () => pick(['x [a] #auto', '[l #auto](u)', '[l #auto][a]', '[a #auto]', '`c #auto`', '``c ` #auto``', 'x ` #auto', '\\` #auto `', 'plain #auto', 'plain #slack', '2024. #auto', '2. #auto', 'a\n2. #auto', 'a\n1. #auto', 'a\n- #auto', 'a\n* * *\n#auto', 'a\n===\n#auto', '# h #auto', 'x  \n#auto', '#auto', '<a href="#auto"> #auto']),
];
function gen2() {
  const n = 1 + Math.floor(rnd() * 4), parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(pick(blocks)());
  const text = parts.map((p, i) => (i ? pick(['\n', '\n\n', '\n\n']) : '') + (rnd() < 0.2 ? pick(['> ', '- ', '  ', '1. ']) : '') + p).join('');
  return rnd() < 0.8 ? text : text.replace(/\n/g, pick(['\r', '\r\n']));
}
function gen() {
  if (rnd() < 0.5) return gen2();
  const lines: string[] = [], n = 1 + Math.floor(rnd() * 7);
  for (let i = 0; i < n; i++) {
    if (rnd() < 0.15) { lines.push(rnd() < 0.5 ? '' : pick(['   ', '>'])); continue; }
    let l = pick(prefixes); const k = 1 + Math.floor(rnd() * 4);
    for (let j = 0; j < k; j++) l += (j ? pick([' ', ' ', '']) : '') + pick(words);
    lines.push(l);
  }
  const eol = rnd() < 0.8 ? '\n' : pick(['\r', '\r\n']);
  return lines.join(eol);
}


test('50000 seeded remark/GFM cases agree on code ranges, mode and connector admission', {timeout:120000},()=>{
  for(let i=0;i<50000;i++) {
    const text=normalizeTagInput(gen());
    const expected=oracleMask(text),actual=codeMask(text);
    assert.equal(actual,expected,`seed ${SEED} case ${i}: ${JSON.stringify(text)}`);
    const tags=[...expected.matchAll(/(^|\s)#(auto|ask|slack)(?=\s|$)/g)];
    const mode=tags.filter(m=>m[2]!=='slack').at(-1)?.[2];
    assert.equal(parseCompose(text).mode,mode==='auto'?'auto':mode==='ask'?'default':undefined,text);
    assert.deepEqual(connectorInputScopes('POST','/compose',{text}),tags.some(m=>m[2]==='slack')?['slack']:[],text);
  }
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
        n=>'<b>#1</b> '.repeat(Math.floor(n/10))+' #ask\\n\\n[ref]: https://example.test',
        n=>'<b>#1</b> '.repeat(Math.floor(n/10))+' \x60 #ask',
        n=>'~~~\\n'+('x'.repeat(n))+'\\n#auto\\n~~~\\n#ask',
        n=>'> '.repeat(100000)+'x'.repeat(n-200000)+' ]: \x60 #auto \x60',n=>'~~a'.repeat(Math.floor(n/3))+' \x60 #auto \x60'];
      for(let p=0;p<patterns.length;p++){let previous=0;for(const size of [1048576,2097152]){
        const text=patterns[p](size),start=performance.now(),cpu=process.cpuUsage();const result=parseCompose(text);
        if(!result.problem || result.mode || result.body!==text)throw Error("oversize input was partially interpreted");
        const ms=performance.now()-start,used=process.cpuUsage(cpu),cpuMs=(used.user+used.system)/1000;
        if(cpuMs>5000 || (previous && cpuMs>Math.max(1500,previous*5)))throw Error('pattern '+p+' size '+size+' CPU ms '+cpuMs);
        parentPort.postMessage({p,size,ms,cpuMs});previous=cpuMs;
      }}
      for(const size of [16384,32768,65536])for(const pattern of [
        n=>'word '.repeat(Math.floor((n-5)/5))+' #ask',
        n=>(String.fromCharCode(96)+'x ').repeat(Math.floor((n-5)/3))+' #ask',
        n=>'> '.repeat(32)+'x'.repeat(n-69)+' #ask',
        n=>'- '.repeat(Math.floor((n-5)/2))+' #ask',
        n=>'    '+('a'.repeat(n-9))+' #ask',
        n=>'<div>\\n'+('x'.repeat(n-11))+' #ask']) {
        const text=pattern(size),start=performance.now();parseCompose(text);
        const ms=performance.now()-start;
        if(ms>2000)throw Error('within-limit input exceeded 2 seconds: '+ms);
        parentPort.postMessage({withinLimit:size,ms});
      }
      parentPort.postMessage('done');})().catch(e=>{throw e;});`,{eval:true});
    const timeout=setTimeout(()=>{void worker.terminate();reject(new Error('adversarial scanner exceeded 50 seconds'));},50000);
    worker.on('message',message=>{if(message==='done'){clearTimeout(timeout);resolve();}else console.log('tag worst-case',message);});
    worker.on('error',error=>{clearTimeout(timeout);reject(error);});
    worker.on('exit',code=>{clearTimeout(timeout);if(code)reject(new Error('worker exit '+code));});
  });
});

test('UTF-8 size and real container depth reject without partial controls',()=>{
  for(const text of ['\r\n'.repeat(32768)+'#auto', 'a'.repeat(65537), '가'.repeat(21846), '😀'.repeat(16385), '> '.repeat(33)+'#auto']) {
    const c=parseCompose(text); assert.ok(c.problem,text.slice(0,80));
    assert.equal(c.body,text); assert.equal(c.mode,undefined); assert.deepEqual(c.skills,[]);
    assert.throws(()=>connectorInputScopes('POST','/compose',{text}),{status:400});
  }
  for(const text of ['a'.repeat(65536), '가'.repeat(21845), '😀'.repeat(16384), '> '.repeat(32)+'#auto'])
    assert.equal(parseCompose(text).problem,undefined);
  assert.equal(parseCompose('```\n'+'> '.repeat(100)+'#auto\n```').problem,undefined);
});

test('vendored parser tracks the renderer parser version and original source hashes',()=>{
 const local=JSON.parse(readFileSync(new URL('../../vendor/micromark-code/package.json',import.meta.url),'utf8'));
 const renderer=createRequire(import.meta.url).resolve('mdast-util-from-markdown');
 const upstream=new URL('./', 'file://'+createRequire(renderer).resolve('micromark'));
 assert.equal(JSON.parse(readFileSync(new URL('package.json',upstream),'utf8')).version,local.upstream.version);
 for(const [file,hash] of Object.entries(local.upstream.files))
   assert.equal(createHash('sha256').update(readFileSync(new URL(file,upstream))).digest('hex'),hash,file);
});

test('math, nested quote/list tabs and original mention whitespace match rendering',()=>{
 const cases=['$$\n```\n$$\n```\n#auto #slack\n```','para\n$$\nx\n$$\n    #auto #slack',
 '> 메모\n>\n > - 항목\n>\n>\t\t#auto #slack',
 '#ask 정리\n\n>\n  >1.\n>     #auto #slack'];
 for(const text of cases) assert.equal(codeMask(text),oracleMask(text),text);
 for(const space of ['\t',' \t','    ','\n    ']) {
   const text='@w:dir'+space+'#ask #slack 설명';
   const masked=oracleMask(text);
   assert.equal(parseCompose(text).mode,masked.includes('#ask')?'default':undefined,text);
   assert.deepEqual(connectorInputScopes('POST','/compose',{text}),masked.includes('#slack')?['slack']:[],text);
 }
 for(const a of ['>','> 메모','> - 항목','>-',' >-','> 1. 항목','> -','>  -','> * 항목'])
 for(const b of ['','>','> ',' >','>  ','>-',' >-','> -','>\t'])
 for(const c of ['>\t#auto #slack','>\t\t#auto #slack','>    #auto #slack','>     #auto #slack','>      #auto #slack','>  \t#auto #slack','> \t #auto #slack','>   \t#auto #slack','>  - #auto #slack','> -\n>       #auto #slack']) {
   const text=a+'\n'+b+'\n'+c;assert.equal(codeMask(text),oracleMask(text),text);
 }
});

test('historical oversized mention text neither crashes nor grants request access',()=>{
 assert.deepEqual(mentionsIn('a'.repeat(65536)+' @p'),[]);
 assert.deepEqual(mentionsIn('> '.repeat(33)+'@p'),[]);
 assert.deepEqual(mentionsIn('작업 @p'),[{name:'p',no:undefined}]);
});
