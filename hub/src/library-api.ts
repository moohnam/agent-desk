import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from './errors.ts';
import type { httpPermissions } from './http-policy.ts';
import type { Library } from './library.ts';

type Transport = {
  readJson:(req:IncomingMessage,limit?:number)=>Promise<Record<string,any>>;
  send:(res:ServerResponse,status:number,data:unknown)=>void;
};

// Authorize before opening either database, parsing a password or reading a file.
export async function libraryApi(req:IncomingMessage,res:ServerResponse,url:URL,
  permissions:ReturnType<typeof httpPermissions>,getLibrary:()=>Library,{readJson,send}:Transport){
  permissions.require('personal');
  res.setHeader('cache-control','no-store');
  const path=url.pathname;
  if(req.method==='GET'){
    if(path==='/api/library-storage')return send(res,200,await getLibrary().storage.read(url.searchParams.has('refresh')));
    if(path==='/api/library/backup')return send(res,200,getLibrary().backup.status());
    const match=/^\/api\/library\/archive\/([1-9]\d*)$/.exec(path);
    if(match){
      const backup=url.searchParams.get('backup');
      if(backup==='')throw new HttpError(400,'백업을 선택하세요');
      const {bytes}=getLibrary().document(Number(match[1]),backup??undefined);
      res.writeHead(200,{'content-type':'application/octet-stream','x-content-type-options':'nosniff',
        'content-disposition':'attachment','content-security-policy':"sandbox; default-src 'none'"});
      return res.end(bytes);
    }
  }
  if(req.method==='POST'&&req.headers['content-type']?.split(';')[0].trim().toLowerCase()==='application/json'){
    const body=await readJson(req,16384);
    switch(path){
      case '/api/library-storage/clear':return send(res,200,await getLibrary().storage.clear(body.generation));
      case '/api/library/backup':return send(res,200,await getLibrary().backup.action(body));
      case '/api/library/archive':return send(res,200,await getLibrary().save(body.id));
      case '/api/library/search':return send(res,200,await getLibrary().search(body));
      case '/api/library/thread':
        if(typeof body.backup!=='string'||!body.backup||typeof body.id!=='string'||!body.id)
          throw new HttpError(400,'백업과 작업 ID가 필요합니다');
        return send(res,200,getLibrary().thread(body.id,body.backup));
    }
  }
  throw new HttpError(404,'지원하지 않는 보관함 요청입니다');
}
