import { useState } from 'react';

export function ImagePreview({url,name}:{url:string;name:string}) {
  const [fit,setFit]=useState(true),[error,setError]=useState(false);
  return <div className="image-preview">
    <div className="media-preview-tools" role="group" aria-label="이미지 보기">
      <button className="btn" aria-pressed={fit} onClick={()=>setFit(true)}>화면에 맞춤</button>
      <button className="btn" aria-pressed={!fit} onClick={()=>setFit(false)}>원본 크기</button>
    </div>
    {error?<p className="error" role="alert">이미지를 표시할 수 없습니다.</p>:
      <div className={`image-preview-scroll ${fit?'fit':''}`}><img src={url} alt={name} onError={()=>setError(true)}/></div>}
  </div>;
}
