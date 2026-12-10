import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DocumentPreviews } from '../../hub/src/document-previews.ts';
import { previewFormat } from '../../shared/file-preview.ts';

function fixture(name:string,source:string|Buffer,allowed=()=>true) {
  let reads=0;
  const cache=new DocumentPreviews(async(_source,_task,_href,_base,receive)=>{
    reads++;
    return receive(new Response(typeof source==='string'?source:Uint8Array.from(source),{headers:{'x-desk-filename':name,'content-length':String(Buffer.byteLength(source))}}));
  });
  return {cache,open:()=>cache.prepare('runner','task',name,false,allowed,undefined,'owner'),reads:()=>reads};
}

test('all text formats retain source, including syntax errors, without issuing HTML script permission',async()=>{
  for(const name of ['source.txt','data.json','data.jsonl','config.yaml','config.yml','config.toml']) {
    const source='한글 <script>alert(1)</script>\r\n{broken: true}\n';
    const f=fixture(name,source);
    try {
      const ready=await f.open();
      assert.equal(ready.kind,'text');assert.equal(ready.format,previewFormat(name)?.format);
      assert.equal(ready.page?.text,source);assert.equal(ready.page?.firstLine,1);assert.equal(ready.page?.totalLines,2);
      assert.equal(ready.page?.before,0);assert.equal(ready.scriptVersion,undefined);
    }finally{await f.cache.close();}
  }
});

test('log tails page backward with exact original line numbers and reuse one immutable runner transfer',async()=>{
  const lines=Array.from({length:30_000},(_,i)=>`${i+1}: 한글 로그 ${'x'.repeat(i%20)}\r\n`);
  const f=fixture('server.log',lines.join(''));
  try {
    const ready=await f.open();let page=ready.page!;
    assert.equal(page.totalLines,lines.length);assert.ok(page.firstLine>1);assert.ok(page.before>0);
    assert.equal(page.text,lines.slice(page.firstLine-1).join(''));
    const id=ready.url.split('/')[2];let text=page.text;
    while(page.before>0){
      const previous=await f.cache.textPage(id,page.before,'owner');
      assert.ok(previous.before<page.before);assert.equal(previous.text,lines.slice(previous.firstLine-1,page.firstLine-1).join(''));
      text=previous.text+text;page=previous;
    }
    assert.equal(page.firstLine,1);assert.equal(text,lines.join(''));assert.equal(f.reads(),1);
    await assert.rejects(f.cache.textPage(id,123,'owner'),{status:400});
    await assert.rejects(f.cache.textPage(id,0,'another-owner'),{status:404});
  }finally{await f.cache.close();}
});

test('long UTF-8 log lines stitch without missing bytes or losing their source line number',async()=>{
  const source='first\n'+'한글🦀'.repeat(80_000)+'\nlast';
  const f=fixture('long.log',source);
  try {
    const ready=await f.open();let page=ready.page!,text=page.text;
    while(page.before){page=await f.cache.textPage(ready.url.split('/')[2],page.before,'owner');text=page.text+text;}
    assert.equal(text,source);assert.equal(page.firstLine,1);assert.equal(page.totalLines,3);assert.doesNotMatch(text,/�/);
  }finally{await f.cache.close();}
});

test('empty text and single-line logs have exact line counts and revoked grants stop paging',async()=>{
  for(const source of ['', '\n', 'hello', 'hello\n']) {
    let allowed=true;const f=fixture('count.log',source,()=>allowed);
    try {
      const ready=await f.open();assert.equal(ready.page?.totalLines,source===''?0:1);assert.equal(ready.page?.text,source);
      allowed=false;await assert.rejects(f.cache.textPage(ready.url.split('/')[2],0,'owner'),{status:404});
    }finally{await f.cache.close();}
  }
});

test('text previews enforce UTF-8, reject binary bytes, and keep separate 5 MB text and 50 MB log limits',async()=>{
  for(const body of [Buffer.from([0x61,0,0x62]),Buffer.from([0xff])]) {
    const f=fixture('bad.txt',body);
    try{await assert.rejects(f.open(),{status:415});}finally{await f.cache.close();}
  }
  const large='x'.repeat(5*1024*1024+1);
  for(const name of ['large.txt','large.json','large.log']) {
    const f=fixture(name,large);
    try {
      if(name.endsWith('.log'))assert.ok((await f.open()).page!.before>0);
      else await assert.rejects(f.open(),{status:413});
    }finally{await f.cache.close();}
  }
  const cache=new DocumentPreviews(async(_s,_t,_h,_b,receive)=>receive(new Response('x',{headers:{'x-desk-filename':'huge.log','content-length':String(50*1024*1024+1)}})));
  try{await assert.rejects(cache.prepare('','t','huge.log',false,()=>true),{status:413});}finally{await cache.close();}
});

test('tables preserve UTF-8 data and refuse unsupported encodings before rendering',async()=>{
  const source='이름\t수량\r\n사과\t10';
  for (const name of ['table.tsv','table.csv']) {
    for (const invalid of [Buffer.from('\uFEFF'+source,'utf16le'),Buffer.from([0xc3,0x28]),Buffer.from([0x61,0,0x62])]) {
      const f=fixture(name,invalid);
      try { await assert.rejects(f.open(),{status:415,message:/UTF-8/}); }
      finally { await f.cache.close(); }
    }
    const f=fixture(name,'\uFEFF'+source);
    try { assert.equal((await f.open()).text,source); }
    finally { await f.cache.close(); }
  }
});

test('미리보기 형식은 등록한 확장자만 선택한다', () => {
  assert.equal(previewFormat('file.constructor'), undefined);
  assert.equal(previewFormat('file.JSON')?.kind, 'text');
});
