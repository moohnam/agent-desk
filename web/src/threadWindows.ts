/** Native bridge is injected only on trusted desktop hub pages. */
export interface ThreadWindowTarget {
  taskId: string;
  postId?: number;
  fileHref?: string;
  referencesVisible?: boolean;
  codeVisible?: boolean;
  subagentsVisible?: boolean;
}
export interface MainWindowTarget {
  fileHref?: string;
  taskId?: string;
  postId?: number;
  queue?: boolean;
}
declare global {
  interface Window {
    __AGENT_DESK_WINDOWS__?: {
      detach(target: ThreadWindowTarget): Promise<void>;
      openMain(target: MainWindowTarget): Promise<void>;
      close(): Promise<void>;
      sync(): Promise<void>;
    };
    __AGENT_DESK_THREAD_WINDOW__?: ThreadWindowTarget;
    __AGENT_DESK_DETACHED_TASKS__?: string[];
  }
}
