import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import ts from 'typescript';
import puppeteer from 'puppeteer-core';

test('Markdown copy preserves selected lists and links without changing other selections', {timeout:30000}, async()=>{
 const browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
 try {
  const page=await browser.newPage();
  const source=await readFile(new URL('../../web/src/markdownSelection.ts',import.meta.url),'utf8');
  await page.addScriptTag({content:ts.transpileModule(source.replaceAll('export function','function'),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText+'\nwindow.copySelection=markdownSelectionText;window.installCopy=installMarkdownCopy;'});
  const copy=async(html,selector,partial)=>{
   await page.setContent(html);
   return page.evaluate(({selector,partial})=>{
    window.installCopy();
    const el=document.querySelector(selector), range=document.createRange();range.selectNodeContents(el);
    if(partial){range.setStart(el.firstChild,partial[0]);range.setEnd(el.firstChild,partial[1]);}
    const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
    const data=new DataTransfer(),event=new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:data});el.dispatchEvent(event);
    if(event.defaultPrevented && data.getData('text/html')) throw new Error('구조를 잃은 HTML보다 목록·링크를 보존한 텍스트를 붙여넣어야 합니다.');
    return {text:data.getData('text/plain'),handled:event.defaultPrevented};
   },{selector,partial});
  };
  assert.deepEqual(await copy('<div class="md"><ol start="3"><li>첫째</li><li>둘째<ul><li>하위 <a href="https://example.com/a">링크</a></li></ul></li></ol></div>','.md'),{text:'3. 첫째\n4. 둘째\n  - 하위 [링크](<https://example.com/a>)',handled:true});
  assert.equal((await copy('<div class="md"><ol start="3"><li>첫째</li><li id="pick">둘째</li><li>셋째</li></ol></div>','#pick')).text,'4. 둘째');
  assert.equal((await copy('<div class="md"><p>이전</p><p><a id="pick" href="/docs/a b.md">설명 링크</a></p><p>이후</p></div>','#pick',[3,5])).text,'[링크](</docs/a%20b.md>)');
  assert.equal((await copy('<div class="md"><ul><li><p>첫 문단</p><p>둘째 문단</p></li></ul></div>','.md')).text,'- 첫 문단\n  \n  둘째 문단');
  assert.equal((await copy('<div class="md"><ul><li>앞<ul><li>안쪽</li></ul><p>뒤</p></li></ul></div>','.md')).text,'- 앞\n  - 안쪽\n  뒤');
  assert.equal((await copy('<div class="md"><ul><li>목록</li></ul><table><thead><tr><th>이름</th><th>주소</th></tr></thead><tbody><tr><td>하나</td><td><a href="https://example.com">문서</a></td></tr><tr><td></td><td>둘</td></tr></tbody></table></div>','.md')).text,'- 목록\n\n이름\t주소\n하나\t[문서](<https://example.com>)\n\t둘');
  assert.equal((await copy('<div class="md"><ul><li><div class="markdown-copy-block"><pre><code>  first\n    second</code></pre><button>복사</button></div></li></ul></div>','.md')).text,'-   first\n      second');
  assert.equal((await copy('<div class="md"><p>앞</p><ul><li>중간</li></ul><p>뒤</p></div>','.md')).text,'앞\n\n- 중간\n\n뒤');
  const code = '  const x = 1;\n    const y = 2;';
  assert.equal((await copy('<div class="md"><ul><li><pre><code>'+code+'</code></pre></li></ul></div>','code')).handled,false);
  assert.equal(await page.evaluate(()=>getSelection().toString()),code);
  assert.equal((await copy('<div class="md"><ul><li>설명 <code>  x  </code></li></ul></div>','code',[1,4])).handled,false);
  assert.equal(await page.evaluate(()=>getSelection().toString()),'x');
  for(const [html,selector] of [
   ['<div class="md"><p>일반 텍스트</p></div>','p'],
   ['<div class="md"><pre><code>- 코드의 목록</code></pre></div>','code'],
   ['<div><ul><li>HTML 원문</li></ul></div>','li'],
   ['<div class="textLayer">PDF 원문</div>','.textLayer'],
   ['<div class="md"><textarea>초안</textarea></div>','textarea'],
  ]) assert.equal((await copy(html,selector)).handled,false);
  await page.setContent('<div class="md"><ul><li>앞</li><li>뒤</li></ul></div>');
  assert.equal(await page.evaluate(()=>{const items=document.querySelectorAll('li');getSelection().setBaseAndExtent(items[1].firstChild,1,items[0].firstChild,0);return window.copySelection(getSelection());}),'- 앞\n- 뒤');
 } finally {await browser.close();}
});
