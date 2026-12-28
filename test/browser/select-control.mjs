import assert from 'node:assert/strict';
/** A shared request's models go in between its options once the engines are known, and move all that is below them in the drawer or thread. */
export const settled=(page,node)=>page.waitForFunction(node=>{
 const engine=node.closest('.compose, .thread')?.querySelector('.shared-options select[aria-label="엔진"]');return !engine?.disabled;
},{polling:100},node);
export async function chooseSelect(page,selector,value){
 const node=typeof selector==='string'?await page.$(selector):selector;
 assert.ok(node,'선택기를 찾을 수 없습니다: '+selector);
 await settled(page,node);
 const data=await node.evaluate((node,value)=>{
  const wrapper=node.closest('.select-control');const select=wrapper?.querySelector('select');
  if(!wrapper||!select)return null;
  const option=[...select.options].find(o=>o.value===value);if(!option||option.disabled)throw Error('선택할 수 없는 값: '+value);
  const key='picker-'+crypto.randomUUID();wrapper.dataset.testPicker=key;return {key,label:option.label};
 },value);
 if(!data)return node.select(value);
 await page.click(`[data-test-picker="${data.key}"] .select-trigger`);
 const search=await page.$('.select-search');if(search)await search.type(data.label);
 const option=await page.waitForSelector('.select-options [role="option"][data-value='+JSON.stringify(value)+']:not(:disabled)');
 await option.click();await page.waitForSelector('.select-popup',{hidden:true});
}
