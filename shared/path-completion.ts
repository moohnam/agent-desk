export interface PathRequest { directory: string; prefix: string; directoriesOnly: boolean }
export interface PathEntry { name: string; directory: boolean }
export interface PathReport { requestId: string; entries?: PathEntry[]; truncated?: boolean; error?: string }
export function validPathRequest(value: unknown): value is PathRequest {
  if (!value || typeof value !== 'object') return false;
  const v=value as PathRequest;
  return typeof v.directory==='string' && v.directory.length<=4096 && /^(\/|~\/)/.test(v.directory) && !/[\0\r\n]/.test(v.directory)
    && typeof v.prefix==='string' && v.prefix.length<=255 && !/[/\0\r\n]/.test(v.prefix) && typeof v.directoriesOnly==='boolean';
}
export function validPathReport(value: unknown): value is PathReport {
  if (!value || typeof value!=='object')return false;
  const v=value as PathReport;
  return typeof v.requestId==='string' && (v.error===undefined || typeof v.error==='string')
    && (v.truncated===undefined || typeof v.truncated==='boolean')
    && (v.entries===undefined || Array.isArray(v.entries) && v.entries.length<=100 && v.entries.every(e=>e && typeof e.name==='string' && e.name.length<=255 && !/[/\0\r\n]/.test(e.name) && typeof e.directory==='boolean'));
}
