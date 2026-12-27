import assert from 'node:assert/strict';
import {test} from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import puppeteer from 'puppeteer-core';
import hljs from 'highlight.js/lib/common';
import {codeUrls,linkedCode} from '../../web/src/codeUrls.ts';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';

test('코드 URL은 구문 강조·선택 텍스트를 보존하고 외부 링크로 열린다',async()=>{
 for(const tail of ['?', '!', ';', ',', '.', ':']) {
  const value='https://example.com/search?q=why'+tail;
  assert.equal(codeUrls('"'+value+'"')[0].href,value);
 }
 assert.equal(codeUrls('curl "https://o\'connor@example.com/path"').length,0);
 assert.equal(codeUrls('curl "https://example.com/O\'Brien"')[0].href,"https://example.com/O'Brien");
 assert.equal(codeUrls('curl https://example.org/api|jq .')[0].href,'https://example.org/api');
 for(const prefix of ['const x=1;\r\n','const x=1;\r\n'.repeat(20)]) {
  const source=prefix+'const url="https://example.com/path";';
  const markup=renderToStaticMarkup(React.createElement('code',null,linkedCode(source,hljs.highlight(source,{language:'javascript'}).value)));
  assert.match(markup,/>https:\/\/example\.com\/path<\/span><\/a>/);
 }
 assert.equal(codeUrls(`sh -c 'curl "https://example.org/api"'`)[0].href,'https://example.org/api');
 assert.equal(codeUrls(`curl -H "X-Name: 'Alice" https://example.org/api|jq .`)[0].href,'https://example.org/api');
 assert.equal(codeUrls(`const message = "hello 'world";\n// https://example.org/O'Brien`)[0].href,"https://example.org/O'Brien");
 for(const command of [
  `sh -c 'curl -H "Origin: https://example.com" https://example.org/api'`,
  `sh -c "curl -H 'Origin: https://example.com' https://example.org/api"`,
 ])assert.deepEqual(codeUrls(command).map(x=>x.href),['https://example.com/','https://example.org/api']);
 for(const source of ['https://example.com"oops','https://example.com\'oops','https://example.com&bad','https://example.com,bad']) {
  assert.ok(codeUrls(source).every(x=>!/['",&%]/.test(new URL(x.href).hostname)));
 }
 for(const [source,expected] of [
  ["curl -H 'Origin: https://example.com'",['https://example.com/']],
  ["sh -c 'curl https://example.org/api'",['https://example.org/api']],
  ['curl https://example.com&&echo ok',['https://example.com/']],
  ['ALLOWED_ORIGINS=https://a.test,https://b.test',['https://a.test/','https://b.test/']],
  ['curl https://example.com/api?q=a&&b',['https://example.com/api?q=a&&b']],
 ]) assert.deepEqual(codeUrls(source).map(x=>x.href),expected);
 const text='const url = "https://example.com/a_(b)?x=1&y=2"; // (https://example.org/path).';
 assert.deepEqual(codeUrls(text).map(x=>x.href),['https://example.com/a_(b)?x=1&y=2','https://example.org/path']);
 assert.equal(codeUrls('https://example.org/test'+')'.repeat(80000))[0].href,'https://example.org/test');
 assert.equal(codeUrls('file:///tmp/a javascript:alert(1) https://user:pass@example.org').length,0);
 const browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
 try{
 const page=await browser.newPage();
 for(const highlight of [false,true]){
  const markup=renderToStaticMarkup(React.createElement('pre',null,React.createElement('code',null,linkedCode(text,highlight?hljs.highlight(text,{language:'javascript'}).value:undefined))));
  await page.setContent(markup);
  assert.equal(await page.$eval('code',e=>e.textContent),text);
  assert.equal(await page.$$eval('a',els=>els.length),2);
  assert.ok((await page.$$eval('a',els=>els.map(a=>a.href))).every(h=>h.startsWith('https://example.')));
  assert.ok(await page.$$eval('a',els=>els.every(a=>a.target==='_blank'&&a.rel.includes('noopener'))));
  if(highlight)assert.ok(await page.$('.hljs-keyword'));
  assert.equal(await page.$eval('code',e=>{const r=document.createRange();r.selectNodeContents(e);getSelection().removeAllRanges();getSelection().addRange(r);return getSelection().toString();}),text);
  await page.evaluate(()=>{getSelection().removeAllRanges();document.addEventListener('click',e=>{const a=e.target.closest('a');if(a){e.preventDefault();window.clicked=a.href;}});});
  await page.click('a');assert.equal(await page.evaluate(()=>window.clicked),'https://example.com/a_(b)?x=1&y=2');
 }
 const plain=renderToStaticMarkup(React.createElement(Markdown,{remarkPlugins:[gfm]},'https://example.com/query?q=1&b=2'));
 await page.setContent(plain);assert.equal(await page.$eval('a',a=>a.href),'https://example.com/query?q=1&b=2');
 }finally{await browser.close();}
});

test('실제 큰따옴표는 경계이고 인코딩된 큰따옴표는 URL에 남는다',()=>{
 for(const suffix of ['', '!', '?']){
  const url='https://example.org/path'+suffix;
  for(const text of [`const message = "hello ${url}";`, `curl -H "Origin: ${url}"`])
   assert.equal(codeUrls(text)[0].href,url);
 }
 const encoded='https://example.org/a%22b?q=%22value%22';
 assert.equal(codeUrls(`const message = "hello ${encoded}";`)[0].href,encoded);
});


test('모호한 혼합 인용 주소는 링크 없이 원문을 보존한다',()=>{
 for(const source of [
  ...["Brien", "_Brien", "-Brien", "/Brien", ";Brien", "한글"].map(tail=>`const message = "hello 'world https://example.org/O'${tail}";`),
  `const message = 'hello "world https://example.org/path';`,
  `const message = "hello 'world https://example.org/path";`,
 ]) {
  assert.deepEqual(codeUrls(source),[]);
  for(const html of [undefined,hljs.highlight(source,{language:'javascript'}).value]) {
   const markup=renderToStaticMarkup(React.createElement('code',null,linkedCode(source,html)));
   assert.doesNotMatch(markup,/<a[ >]/);
  }
 }
 assert.equal(codeUrls(`python -c 'print("https://example.org/api","ok")'`)[0].href,'https://example.org/api');
 for(const source of [
  `sh -c 'curl -H "Origin: https://example.com/a%22b?q=%22x%22" https://example.org/api'`,
  `sh -c "curl -H 'Origin: https://example.com/a%22b?q=%22x%22' https://example.org/api"`,
 ])assert.deepEqual(codeUrls(source).map(x=>x.href),['https://example.com/a%22b?q=%22x%22','https://example.org/api']);
});
