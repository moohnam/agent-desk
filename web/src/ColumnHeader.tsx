import type { ReactNode } from 'react';

/** Shared frame for the feed and its companion columns. */
export function ColumnHeader({children}: {children:ReactNode}) {
  return <header className="col-head feed-head">{children}</header>;
}
