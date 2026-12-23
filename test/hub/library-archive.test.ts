import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {LibraryArchive} from '../../hub/src/library-archive.ts';
import {matchesSearchText} from '../../shared/search-query.ts';

const doc={source:'',task:'t',href:'/missing/봄.md',name:'봄.md',projectId:'p',project:'사라진 프로젝트',seq:42,title:'대화',bytes:Buffer.from('처음')};
test('archive keeps an independent copy, stable number and rolls back if validation fails',t=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-archive-'));
  const path=join(dir,'test.db');
  let a=new LibraryArchive(path);
  t.after(()=>{a.close();rmSync(dir,{recursive:true,force:true});});
  const first=a.save(doc);
  t.mock.method(Date,'now',()=>Date.parse(first.updated));
  const newer=a.save({...doc,bytes:Buffer.from('최신')});
  assert.equal(newer.id,first.id);
  assert.ok(newer.updated>first.updated);
  assert.equal(a.list().length,1);
  for(const difference of [{task:'another'},{source:'other'},{href:'/another/봄.md'}]){
    assert.notEqual(a.save({...doc,...difference}).id,first.id);
  }
  a.db.exec("CREATE TEMP TRIGGER corrupt AFTER UPDATE ON archive BEGIN UPDATE archive SET bytes=x'01' WHERE id=new.id; END");
  assert.throws(()=>a.save(doc),/검증/);
  a.close(); a=new LibraryArchive(path);
  assert.equal(a.read(first.id).text,'최신');
  assert.equal(a.list().length,4);
  assert.throws(()=>a.read(0),/찾을 수 없습니다/);
});
test('archive search preserves extended search semantics including rare Unicode and missing search tools',async t=>{
  const a=new LibraryArchive(':memory:');
  const path=process.env.PATH;
  t.after(()=>{process.env.PATH=path;a.close();});
  for(const [i,text] of ['alpha Beta\r\n가나다','-n 한글','사이  공간','İ α   aBc','A\rZ','alpha 소문자','abc beta','xyz 가나다','x y:colon'].entries()){
    a.save({...doc,href:'/'+i+'.md',bytes:Buffer.from(text)});
  }
  const docs=a.list().map(d=>({...d,text:d.name+'\n'+a.read(d.id).text}));
  for(const tools of [path,'/usr/bin:/bin','/nonexistent']){
    process.env.PATH=tools;
    for(const query of ['^alpha beta$','-n','가나다','"사이  공간"','alpha | xyz','!abc',"'abC",'i','x !abc','^A$','봄.md','ABC && !xyz','"a\nz"','"y:colon"']){
      assert.deepEqual((await a.search({query})).map(x=>x.id),docs.filter(d=>matchesSearchText(query,d.text)).map(x=>x.id),query);
    }
  }
  assert.equal((await a.search({projectIds:['p'],taskIds:['t']})).length,docs.length);
  assert.equal((await a.search({projectIds:['z']})).length,0);
  assert.equal((await a.search({taskIds:['x']})).length,0);
});
test('binary previews retain bytes without pretending to support full-text search',async t=>{
  const a=new LibraryArchive(':memory:');
  t.after(()=>a.close());
  const item=a.save({...doc,name:'report.pdf',href:'report.pdf'});
  assert.equal(a.read(item.id).text,undefined);
  assert.deepEqual(a.read(item.id).bytes,doc.bytes);
  assert.equal((await a.search({query:'처음'})).length,0);
  assert.equal((await a.search({query:'report'})).length,1);
});
