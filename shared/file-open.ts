/** Apps are named to the page by bundle ID; the hub finds and launches them. */
export interface FileApp { id: string; name: string }
/** `problem`: why a remembered app cannot open the file now. */
export type SavedFileApp = FileApp & { problem?: string };
export interface FileOpenOptions {
  /** The real pathname, sent back only to detect that the link moved. */
  path: string;
  /** Lower case with its dot; empty when no app can be remembered. */
  ext: string;
  choosable: boolean;
  editable: boolean;
  /** Null for a runnable file without a linked app. */
  primary: (SavedFileApp & { linked: boolean }) | null;
  editor: SavedFileApp | null;
}
export interface FileAppList {
  system: FileApp | null; recommended: FileApp[]; apps: FileApp[];
  linked: FileApp | null; editor: FileApp | null;
}
