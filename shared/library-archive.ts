/** The origin labels belong to the saved copy and survive deletion of the task. */
export interface ArchiveInfo {
  id:number; source:string; task:string; href:string; name:string;
  projectId:string; project:string; seq:number; title:string; updated:string; size:number;
}
export interface ArchiveFilter {
  query?:string; projectIds?:string[]; taskIds?:string[];
}
