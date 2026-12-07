import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import { discoverSources } from './federation.ts';
import { resolveMessageTarget } from './messageLinks.ts';
import { isMessageEvent, type MessageTarget } from '../../shared/message-links.ts';
import type { HubEvent } from './types.ts';

interface MessageWindow { taskId: string; eventId: number; events: HubEvent[]; more: boolean; newer: boolean }
type Navigation = { status: 'idle' } | { status: 'loading'; previous?: MessageWindow }
  | { status: 'ready'; window: MessageWindow; paging: 'older' | 'newer' | null }
  | { status: 'error'; message: string; previous?: MessageWindow };

export function useMessageNavigation() {
  const [state, setState] = useState<Navigation>({ status: 'idle' });
  const current = useRef(state);
  const publish = (value: Navigation) => { current.current = value; setState(value); };
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const shown = (value: Navigation) => value.status === 'ready' ? value.window : 'previous' in value ? value.previous : undefined;
  const reset = () => { request.current?.abort(); publish({ status: 'idle' }); };
  const open = async (target: MessageTarget) => {
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    const previous = shown(current.current);
    publish({ status: 'loading', previous });
    try {
      await discoverSources();
      if (controller.signal.aborted) return;
      const resolved = await resolveMessageTarget(target);
      if (controller.signal.aborted) return;
      const page = await api.events(resolved.taskId, { around: resolved.eventId }, controller.signal);
      if (controller.signal.aborted) return;
      if (typeof page.newer !== 'boolean' || !page.events.some(event => event.id === resolved.eventId && isMessageEvent(event)))
        throw new Error('메시지를 찾지 못했거나 허브가 메시지 링크를 지원하지 않습니다');
      const window = { ...resolved, events: page.events, more: page.more, newer: page.newer };
      publish({ status: 'ready', window, paging: null });
      return resolved;
    } catch (error) {
      if (!controller.signal.aborted) publish({ status: 'error', message: error instanceof Error ? error.message : '메시지를 열지 못했습니다', previous });
    }
  };
  const page = async (direction: 'older' | 'newer') => {
    const held = current.current;
    if (held.status !== 'ready' && held.status !== 'error' || held.status === 'ready' && held.paging) return;
    const window = shown(held);
    if (!window) return;
    const controller = request.current!;
    publish({ status: 'ready', window, paging: direction });
    try {
      const response = await api.events(window.taskId, direction === 'older' ? { before: window.events[0].id } : { after: window.events.at(-1)!.id, bounded: true }, controller.signal);
      if (controller.signal.aborted) return;
      if (direction === 'newer' && !response.incremental) throw new Error('허브가 다음 기록 조회를 지원하지 않습니다');
      publish({ status: 'ready', paging: null, window: { ...window,
        events: direction === 'older' ? [...response.events, ...window.events] : [...window.events, ...response.events],
        more: direction === 'older' ? response.more : window.more,
        newer: direction === 'newer' ? response.more : window.newer } });
    } catch (error) {
      if (!controller.signal.aborted) publish({ status: 'error', previous: window, message: error instanceof Error ? error.message : '기록을 불러오지 못했습니다' });
    }
  };
  // The newest live event seen per task, whatever the window was doing then (loading, paging, an error): a window
  // that ends before it no longer reaches the end, so it offers the next page again.
  const [live, setLive] = useState<Record<string, number>>({});
  const noteLive = useCallback((taskId: string, eventId: number) => {
    setLive(previous => (previous[taskId] ?? 0) >= eventId ? previous : { ...previous, [taskId]: eventId });
  }, []);
  const base = shown(state);
  const behind = !!base && !base.newer && (live[base.taskId] ?? 0) > (base.events.at(-1)?.id ?? 0);
  return { state, window: behind ? { ...base!, newer: true } : base, open, reset, page, noteLive, active: state.status !== 'idle' };
}
