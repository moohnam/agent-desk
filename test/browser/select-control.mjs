import assert from 'node:assert/strict';
export async function chooseSelect(page,selector,value){
 const node=typeof selector==='string'?await page.$(selector):selector;
 assert.ok(node,'선택기를 찾을 수 없습니다: '+selector);
 // A shared request's models go in between its options once the engines are known, and move what is about to be pressed.
 await page.waitForFunction(node=>{const options=node.closest('.shared-options');return !options||!options.querySelector('select[aria-label="엔진"]').disabled;},{polling:100},node);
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
