import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Root,Element} from 'hast';
import {rehypeHexColor} from '../../web/src/markdownHexColor.ts';
import {rehypeMentions} from '../../web/src/markdownMentions.ts';
const el=(tagName:string,value:string,properties:Element['properties']={}):Element=>({type:'element',tagName,properties,children:[{type:'text',value}]});
const hexSpans=(root:Root)=>(root.children[0] as Element).children.filter(n=>n.type==='element') as Element[];
test('hex codes in prose are wrapped with their color and contrast flags',()=>{
 // A code glued to a following word character (Korean included) is a ref, not a color: #4f46e5와 stays plain.
 const root:Root={type:'root',children:[el('p','배경 #FFFFFF 글자 #4f46e5와 어두운 #0b0d11')]};
 rehypeHexColor()(root);
 const spans=hexSpans(root);
 assert.deepEqual(spans.map(s=>s.children[0]),[{type:'text',value:'#FFFFFF'},{type:'text',value:'#0b0d11'}]);
 // White vanishes on the light background, near-black on the dark one; mid tones need no chip.
 assert.deepEqual(spans.map(s=>Object.keys(s.properties).sort()),[['className','data-bright','style'],['className','data-dark','style']]);
 assert.equal(spans[0].properties.style,'--hex:#FFFFFF');
 // The written text is kept as-is; only the rendering changes.
 const p=root.children[0] as Element;
 assert.equal(p.children.filter(n=>n.type==='text').map(n=>(n as {value:string}).value).join(''),'배경  글자 #4f46e5와 어두운 ');
});
test('shorthand hex codes are recognized and expanded for the luminance check',()=>{
 // #fff expands to white (chip on light); mid-tone #0b0 needs no chip. Numeric-only runs like #000
 // are refs, not colors (PR #45 review), so they stay plain.
 const root:Root={type:'root',children:[el('p','#fff 와 #0b0 와 #000')]};
 rehypeHexColor()(root);
 assert.deepEqual(hexSpans(root).map(s=>[s.properties['data-bright']!==undefined,s.properties['data-dark']!==undefined]),[[true,false],[false,false]]);
});
test('hex codes glued to words, longer runs and protected nodes stay plain',()=>{
 const root:Root={type:'root',children:[el('p','abc#fffdef #fffffff #12345'),el('code','#FFFFFF'),el('pre','#FFFFFF'),el('a','#FFFFFF',{href:'https://example.com'}),el('span','#FFFFFF',{className:['katex']}),el('span','#FFFFFF',{className:['mention']})]};
 const before=structuredClone(root.children.slice(1));
 rehypeHexColor()(root);
 assert.equal((root.children[0] as Element).children.filter(n=>n.type==='element').length,0);
 assert.deepEqual(root.children.slice(1),before);
});
test('numeric refs and non-ASCII glued codes stay plain (PR #45 review)',()=>{
 // Issue/PR numbers are not colors: a code must contain at least one a-f letter.
 const root:Root={type:'root',children:[el('p','PR #123에서 고쳤습니다, 이슈 #452 확인, 코드 #100번 줄, @에이전트#123 이어서')]};
 rehypeHexColor()(root);
 assert.equal((root.children[0] as Element).children.filter(n=>n.type==='element').length,0);
 // A real color not glued to a word character is still rendered.
 const root2:Root={type:'root',children:[el('p','PR #123에서 #fff 로 고쳤습니다')]};
 rehypeHexColor()(root2);
 assert.deepEqual(hexSpans(root2).map(s=>s.children[0]),[{type:'text',value:'#fff'}]);
});
test('mentions do not re-wrap a hex code, and the plugin is idempotent',()=>{
 const root:Root={type:'root',children:[el('p','태그 #FFFFFF 그리고 @task')]};
 rehypeHexColor()(root);rehypeMentions()(root);
 const p=root.children[0] as Element;
 assert.deepEqual(p.children.filter(n=>n.type==='element').map(n=>(n as Element).properties.className),[['hex-color'],['mention']]);
 const once=structuredClone(root);rehypeHexColor()(root);assert.deepEqual(root,once);
});
