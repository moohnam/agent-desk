import { splitId } from './federation.ts';

export async function archiveDocument(taskId:string,path:string,previewId?:string) {
  const headers={'content-type':'application/json'};
  const [source,task_id]=splitId(taskId);
  let id=previewId;
  if(!id){
    const response=await fetch('/api/preview',{method:'POST',headers,body:JSON.stringify({source,task_id,href:path,refresh:true})});
    const doc=await response.json();
    if(!response.ok)throw new Error(doc.error??'문서를 먼저 열어 주세요');
    id=doc.url.split('/')[2];
  }
  const body=JSON.stringify({id});
  try{
    const response=await fetch('/api/library/archive',{method:'POST',headers,body});
    const data=await response.json();
    if(!response.ok)throw new Error(data.error??'문서 보관에 실패했습니다');
    return (source&&source!=='local-authority'?'공유 권한이 회수돼도 개인 사본은 유지됩니다. ':'')+`보관함 #${data.id}에 저장했습니다.`;
  } finally {
    if(!previewId)void fetch('/api/preview',{method:'DELETE',headers,body,keepalive:true}).catch(()=>{});
  }
}
