export interface UsagePart<T> {
  bytes:number;
  partial:boolean;
  items:T[];
}
export interface UsageThread {id:string; projectId:string; project:string; title:string; seq:number; bytes:number}
export interface UsageUpload {name:string; bytes:number; threads:string[]}
export interface UsageDocument {name:string; size:number; project:string; title:string; seq:number}
export interface StorageReport {
  measured:string;
  generation:string;
  records:UsagePart<UsageThread>;
  uploads:UsagePart<UsageUpload>;
  documents:UsagePart<UsageDocument>;
  cache:{bytes:number;clearable:number};
}
