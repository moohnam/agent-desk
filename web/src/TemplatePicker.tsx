import { FileText, Plus, Settings2 } from 'lucide-react';
import { Select } from './Select.tsx';
import type { PromptTemplate } from '../../shared/prompt-templates.ts';
import './template-picker.css';

/** Picking a template sends with it; nothing stays picked. */
export function TemplatePicker({items,loading,disabled,blocked=false,empty=false,describe,onPick,onAdd,onManage}:{
  items:PromptTemplate[];loading:boolean;disabled:boolean;/** Nothing can be sent, but templates can be added. */blocked?:boolean;/** Nothing to send. */empty?:boolean;
  /** What picking it does beyond the usual, said before its text. */describe?:(template:PromptTemplate)=>string|undefined;
  onPick:(template:PromptTemplate)=>void;onAdd:()=>void;onManage:()=>void;
}) {
  return <div className="template-picker">
    <Select className="template-trigger" aria-label="템플릿으로 전송" title="고른 템플릿과 선택한 내용을 바로 보냅니다" action={loading&&!items.length?'템플릿 불러오는 중…':'템플릿으로 전송'} disabled={disabled||blocked||loading}
      onValueChange={id=>{const item=items.find(item=>item.id===id);if(item)onPick(item);}} icon={<FileText size={14}/>} optionsClassName="template-options"
      footer={<button type="button" className="template-manage" aria-label="템플릿 관리" onClick={onManage}><Settings2 size={14}/>템플릿 관리</button>}>
      {items.length?items.map(item=><option key={item.id} value={item.id} disabled={empty} data-note={describe?.(item)} data-description={item.text}>{item.name}</option>):<option value="" disabled>저장한 템플릿이 없습니다</option>}
    </Select>
    <button type="button" className="template-add" aria-label="템플릿 추가" title="템플릿 추가" disabled={disabled||loading||items.length>=100} onClick={onAdd}><Plus size={16}/></button>
  </div>;
}
