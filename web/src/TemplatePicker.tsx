import { FileText, Plus, Settings2 } from 'lucide-react';
import { Select } from './Select.tsx';
import type { PromptTemplate } from '../../shared/prompt-templates.ts';
import './template-picker.css';

export function TemplatePicker({items,value,loading,disabled,onChange,onAdd,onManage}:{
  items:PromptTemplate[];value:string;loading:boolean;disabled:boolean;
  onChange:(id:string)=>void;onAdd:()=>void;onManage:()=>void;
}) {
  return <div className="template-picker">
    <Select className="template-trigger" aria-label="코드 프롬프트 템플릿" value={value} disabled={disabled||loading} onValueChange={onChange} icon={<FileText size={14}/>} optionsClassName="template-options"
      footer={<button type="button" className="template-manage" aria-label="템플릿 관리" onClick={onManage}><Settings2 size={14}/>템플릿 관리</button>}>
      <option value="" data-description="선택한 내용만 담습니다.">{loading&&!items.length?'템플릿 불러오는 중…':'템플릿 없이 인용'}</option>
      {items.map(item=><option key={item.id} value={item.id} data-description={item.text}>{item.name}</option>)}
    </Select>
    <button type="button" className="template-add" aria-label="템플릿 추가" title="템플릿 추가" disabled={disabled||loading||items.length>=100} onClick={onAdd}><Plus size={16}/></button>
  </div>;
}
