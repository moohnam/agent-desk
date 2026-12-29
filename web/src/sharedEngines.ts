import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { SharedEngines } from '../../shared/collaboration.ts';
import { catalogModelTags, type RunnerModelCatalog } from '../../shared/model-catalog.ts';
import { linkProblem, linkRequest } from './collaborationLinks.ts';
import { useModelCatalogs } from './modelCatalogs.ts';
import { refreshSkills, useSkills } from './skills.ts';

const kept = new Map<string, SharedEngines>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const EVERY = 60_000, RETRY = 5_000;

/** The hub reads tags with the models of its own computer, so those of remote runners are left out. */
const ownLists = (runners: RunnerModelCatalog[]) => runners.filter(r => !r.runnerId.startsWith('remote-')).map(r => r.catalogs);
export const sharedModelTags = (runners: RunnerModelCatalog[], skills: string[]) => catalogModelTags(ownLists(runners), skills);

/** What this computer can run a shared request with, and the tags the hub will read in one. `asks` false: only what others here have read. */
export function useSharedEngines(source: string | undefined, asks = true) {
  const engines = useSyncExternalStore(subscribe, () => source ? kept.get(source) : undefined);
  const [round, setRound] = useState(0);
  /** Why the last try failed; it is tried again by itself. */
  const [failed, setFailed] = useState<{ source: string; why: string }>();
  const catalogs = useModelCatalogs(), skills = useSkills();
  useEffect(() => {
    if (!source || !asks) return;
    let alive = true, timer: ReturnType<typeof setTimeout>;
    const read = () => void linkRequest<SharedEngines>(source, { action: 'engines' }).then(value => {
      if (!Array.isArray(value?.engines)) throw Error('엔진 목록을 확인하지 못했습니다');
      kept.set(source, value); listeners.forEach(fn => fn());
      if (alive) setFailed(undefined);
      // A model list that is still being read comes soon.
      return value.engines.some(e => e.available && value.engineChoice && !e.models.length) ? RETRY : EVERY;
    }).catch(error => { if (alive) setFailed({ source, why: linkProblem(error) }); return RETRY; }).then(wait => { if (alive) timer = setTimeout(read, wait); });
    read();
    return () => { alive = false; clearTimeout(timer); };
  }, [source, asks, round]);
  const names = useMemo(() => skills.map(s => s.name), [skills]);
  const modelTags = useMemo(() => sharedModelTags(catalogs.runners, names), [catalogs.runners, names]);
  const lists = useMemo(() => ownLists(catalogs.runners), [catalogs.runners]);
  const { refresh: refreshCatalogs } = catalogs;
  const refresh = useCallback(() => { setRound(n => n + 1); refreshCatalogs(); void refreshSkills(); }, [refreshCatalogs]);
  return { engines, modelTags, lists, skills: names, refresh,
    failed: failed && failed.source === source ? failed.why : undefined };
}
