import test from 'node:test';
import assert from 'node:assert/strict';
import type { Root, Element, RootContent, ElementContent } from 'hast';
import { rehypeHexColor } from '../../web/src/markdownHexColor.ts';

const el = (tagName: string, content?: string | ElementContent[]): Element => ({type:'element',tagName,properties:{},children:typeof content==='string'?[{type:'text',value:content}]:(content??[])});
const hexSpans = (root: Root) => {
  const out: Element[] = [];
  const walk = (node: Root | Element) => { for (const child of node.children as RootContent[]) { if (child.type === 'element') { if ((child.properties.className as string[] | undefined)?.includes('hex-color')) out.push(child); else walk(child); } } };
  walk(root);
  return out;
};

test('only full 6-digit codes are colored, with contrast flags',()=>{
 // Numeric-only #000000 is a color too (final rule); white needs a chip on light, near-black on dark.
 const root:Root={type:'root',children:[el('p','배경 #FFFFFF 글자 #4f46e5와 어두운 #0b0d11')]};
 rehypeHexColor()(root);
 const spans=hexSpans(root);
 assert.deepEqual(spans.map(s=>s.children[0]),[{type:'text',value:'#FFFFFF'},{type:'text',value:'#4f46e5'},{type:'text',value:'#0b0d11'}]);
 // White vanishes on the light background, near-black on the dark one; mid tones need no chip.
 assert.deepEqual(spans.map(s=>Object.keys(s.properties).sort()),[['className','data-bright','style'],['className','style'],['className','data-dark','style']]);
 assert.equal(spans[0].properties.style,'--hex:#FFFFFF');
 // The written text is kept as-is; only the rendering changes.
 const p=root.children[0] as Element;
 assert.equal(p.children.filter(n=>n.type==='text').map(n=>(n as {value:string}).value).join(''),'배경  글자 와 어두운 ');
});

test('numeric-only and glued-to-ASCII codes stay plain (PR #45 final rule)',()=>{
 // Colored: Korean particle right after is fine; numeric-only 6 digits are colors too.
 const root:Root={type:'root',children:[el('p','#FF5733입니다 #0b0d11로 #000000 (#abc123)')]};
 rehypeHexColor()(root);
 assert.deepEqual(hexSpans(root).map(s=>s.children[0]),[{type:'text',value:'#FF5733'},{type:'text',value:'#0b0d11'},{type:'text',value:'#000000'},{type:'text',value:'#abc123'}]);
 // Plain: 3-digit shorthand, refs, and longer hashes that must not be partially colored.
 const root2:Root={type:'root',children:[el('p','#fff #fff는 #abc PR #452 @에이전트#123 #ffffff80 #1234567')]};
 rehypeHexColor()(root2);
 assert.equal(hexSpans(root2).length,0);
});

test('hex codes glued to words, longer runs and protected nodes stay plain',()=>{
 // abc#fffdef is glued; #fffffff has 7 digits; #12345 has only 5. None may be colored.
 const root:Root={type:'root',children:[el('p','abc#fffdef #fffffff #12345')]};
 rehypeHexColor()(root);
 assert.equal(hexSpans(root).length,0);
 // Code blocks, links and math are never rewritten; the source text stays intact.
 const link=el('a','#FFFFFF'); link.properties.href='#FFFFFF';
 const math={type:'raw',value:'#FFFFFF'} as unknown as ElementContent;
 const root2:Root={type:'root',children:[el('p',[el('code','#FFFFFF'),link,math])]};
 rehypeHexColor()(root2);
 assert.equal(hexSpans(root2).length,0);
});

test('mentions do not re-wrap a hex code, and the plugin is idempotent',async()=>{
 const { rehypeMentions } = await import('../../web/src/markdownMentions.ts');
 const root:Root={type:'root',children:[el('p','배경 #FFFFFF')]};
 rehypeHexColor()(root);
 rehypeMentions()(root);
 assert.equal(hexSpans(root).length,1);
 const before=JSON.stringify(root);
 rehypeHexColor()(root); // running twice must not double-wrap or corrupt the tree
 assert.equal(JSON.stringify(root),before);
});
