import type { CSSProperties, ReactNode } from 'react';

/** Shared frame for the feed and its companion columns. */
export function ColumnHeader({children, color}: {children:ReactNode; color?:string}) {
  return <header className={color ? 'col-head feed-head tinted' : 'col-head feed-head'} style={color ? { '--stripe':color } as CSSProperties : undefined}>{children}</header>;
}
