import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const source=fs.readFileSync(new URL('../../web/src/useConfirm.tsx', import.meta.url),'utf8');
function setup(){
 const slots:any[]=[]; let cursor=0, cleanup:(()=>void)|undefined;
 const react={useState(initial:any){const i=cursor++;if(!(i in slots))slots[i]=initial;return[slots[i],(v:any)=>slots[i]=v]},useRef(initial:any){const i=cursor++;return slots[i]??={current:initial}},useCallback(fn:any){cursor++;return fn},useEffect(fn:()=>()=>void){const i=cursor++;if(!(i in slots)){slots[i]=true;cleanup=fn()}}};
 const jsx=(type:any,props:any)=>({type,props});const imports:Record<string,any>={react,'react/jsx-runtime':{jsx,jsxs:jsx},'react-dom':{createPortal:(node:any,target:any)=>({node,target})},'./Modal.tsx':{Modal:'Modal'}};
 const context:{exports:any;document:any;require:(name:string)=>any}={exports:{},document:{body:{}},require:name=>imports[name]};
 vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText,context);
 return{render(){cursor=0;return context.exports.useConfirm()},unmount(){cleanup?.()}};
}
test('confirmation preserves the original request, settles once and cancels on unmount', async()=>{
 for(const decision of [true,false]){
  const h=setup();const first=h.render();assert.equal(first.confirmation,null);
  let settled=0;const pending=first.confirm('original').then((v:boolean)=>{settled++;return v});
  const duplicate=first.confirm('replacement');assert.equal(await duplicate,false);
  let view=h.render();assert.equal(view.confirmation.node.props.children.props.children[0].props.children,'original');
  assert.equal(view.confirmation.target!==null,true);assert.equal(settled,0);
  const buttons=view.confirmation.node.props.children.props.children[1].props.children;
  buttons[decision?1:0].props.onClick();assert.equal(await pending,decision);assert.equal(settled,1);assert.equal(h.render().confirmation,null);
  const next=h.render().confirm('next');view=h.render();view.confirmation.node.props.onClose();assert.equal(await next,false);assert.equal(h.render().confirmation,null);
 }
 const h=setup();let settled=0;const pending=h.render().confirm('unmount').then((v:boolean)=>{settled++;return v});h.unmount();assert.equal(await pending,false);assert.equal(settled,1);h.unmount();assert.equal(settled,1);
});
