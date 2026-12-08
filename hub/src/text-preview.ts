import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { HttpError } from './errors.ts';
import type { TextPreviewPage } from '../../shared/file-preview.ts';

const PAGE_BYTES = 128 * 1024;
/** Only metadata is retained; even a newline-only 50 MB log has bounded memory use. */
export class TextSnapshot {
  private cursors=new Map<number,number>();
  readonly path:string;readonly size:number;readonly totalLines:number;
  private constructor(path:string,size:number,newlines:number,totalLines:number) {this.path=path;this.size=size;this.totalLines=totalLines;this.cursors.set(size,newlines);this.cursors.set(0,0);}
  static async inspect(path:string) {
    const size=(await stat(path)).size;
    let newlines=0,last=-1;
    const decoder=new TextDecoder('utf-8',{fatal:true});
    try {
      for await (const chunk of createReadStream(path)) {
        const bytes=chunk as Buffer;
        if(bytes.includes(0))throw new HttpError(415,'바이너리 파일은 텍스트로 미리 볼 수 없습니다');
        decoder.decode(bytes,{stream:true});
        for(const byte of bytes)if(byte===10)newlines++;
        last=bytes.at(-1)??last;
      }
      decoder.decode();
    }catch(error){if(error instanceof TypeError)throw new HttpError(415,'UTF-8 텍스트 파일만 미리 볼 수 있습니다');throw error;}
    return new TextSnapshot(path,size,newlines,newlines+(size>0&&last!==10?1:0));
  }
  async page(before=this.size):Promise<TextPreviewPage> {
    if(!Number.isSafeInteger(before)||!this.cursors.has(before))throw new HttpError(400,'잘못된 텍스트 위치입니다');
    let start=Math.max(0,before-PAGE_BYTES);
    const file=await open(this.path,'r');
    let bytes:Buffer;
    try {
      bytes=Buffer.alloc(before-start);
      let read=0;
      while(read<bytes.length){const part=await file.read(bytes,read,bytes.length-read,start+read);if(!part.bytesRead)throw new HttpError(409,'미리보기 사본을 다시 열어 주세요');read+=part.bytesRead;}
    }finally{await file.close();}
    let partialFirstLine=start>0;
    if(start>0){
      const newline=bytes.indexOf(10);
      // Prefer complete lines; exceptionally long lines continue across bounded pages.
      const trim=newline>=0&&newline<bytes.length-1?newline+1:0;
      let offset=trim;
      while(offset<bytes.length&&(bytes[offset]&0xc0)===0x80)offset++;
      start+=offset;bytes=bytes.subarray(offset);partialFirstLine=trim===0;
    }
    // Count from a coarse byte cursor without retaining an unbounded line-offset index.
    let preceding=this.cursors.get(before)!;
    for(const byte of bytes)if(byte===10)preceding--;
    this.cursors.set(start,preceding);
    return {text:bytes.toString('utf8'),firstLine:preceding+1,totalLines:this.totalLines,before:start,partialFirstLine};
  }
}
