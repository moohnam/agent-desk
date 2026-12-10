import {usageIdentities,type AccountProfileView} from '../../../shared/account-profiles.ts';
import { randomUUID } from 'node:crypto';
import type { EngineUsage } from '../../../shared/api.ts';
import type { EngineName } from '../../../shared/compose.ts';
import { usageEngine, usageKey, validUsageProfile, type UsageReading, type UsageReport, type UsageRequest } from '../../../shared/runner-usage.ts';
import { HttpError } from '../errors.ts';
import type { RemoteRunners } from './remote-hub.ts';

export interface UsageQuery { runner: string; engine: EngineName; refresh: boolean; profileId?: string }
export function usageQuery(params: URLSearchParams): UsageQuery | undefined {
  const runner = params.get('runner');
  const engine = params.get('engine');
  const profileId = params.get('profile') ?? undefined;
  if (!validUsageProfile(engine, profileId)) throw new HttpError(400, 'Claude 계정 식별자를 확인하세요');
  if (runner === null && engine === null) return;
  if (!runner || runner.length > 128 || !usageEngine(engine)) throw new HttpError(400, '조회할 러너와 엔진을 지정하세요');
  return { runner, engine, refresh: params.get('refresh') === '1', ...(profileId && {profileId}) };
}

export function workspaceUsage(remotes: RemoteRunners, includeLocal: boolean, query?: UsageQuery) {
  const targets = remotes.usageTargets(includeLocal);
  if (!query) return targets;
  const matches = targets.filter(target => target.id === query.runner || target.runnerId === query.runner);
  const id = query.runner === 'default' ? targets[0]?.id : matches.length === 1 ? matches[0].id : undefined;
  if (!id || !targets.some(target => target.id === id)) throw new HttpError(404, '등록되지 않은 러너입니다');
  return remotes.readUsage(id, query.engine, query.refresh, query.profileId);
}

const CACHE_MS = 60_000;
const PROBE_MS = 38_000;

type Pending = {
  request: UsageRequest;
  result: Promise<UsageReading>;
  finish: (reading: UsageReading) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** Metadata requests are short-lived and independent of the durable session queue. */
export class UsageProbe {
  private pending = new Map<string, Pending>();
  private lastSuccess = new Map<string, EngineUsage>();
  private lastAttempt = new Map<string, { at: number; reading: UsageReading }>();

  private identities = new Map<string,string>();

  observeProfiles(view: AccountProfileView) {
    const next = usageIdentities(view);
    for (const profileId of new Set([...this.identities.keys(), ...next.keys()])) {
      if (this.identities.get(profileId) === next.get(profileId)) continue;
      const key = usageKey('claude', profileId || undefined);
      this.lastSuccess.delete(key);
      this.finish(key, {status: 'error', message: '로그인 계정이 바뀌어 사용량을 다시 조회합니다.'});
      this.lastAttempt.delete(key);
    }
    this.identities = next;
  }

  requests() { return [...this.pending.values()].map(({ request }) => request); }

  offline(engine: EngineName, profileId?: string): UsageReading {
    return { ...(profileId && {profileId}), status: 'offline', value: this.lastSuccess.get(usageKey(engine, profileId)) };
  }

  read(engine: EngineName, refresh: boolean, online: () => boolean,
    dispatch?: (request: UsageRequest) => void, profileId?: string): Promise<UsageReading> {
    const key = usageKey(engine, profileId);
    const pending = this.pending.get(key);
    if (pending) return pending.result;
    const last = this.lastAttempt.get(key);
    if (last && (!refresh && Date.now() - last.at < CACHE_MS
      || refresh && last.reading.status === 'ready' && Date.now() - last.at < 5000)) return Promise.resolve(last.reading);

    const request = { requestId: randomUUID(), engine, refresh, ...(profileId && {profileId}) };
    if (this.pending.size >= 24) return Promise.resolve({... (profileId && {profileId}), status: 'error', message: '사용량 조회가 많습니다. 잠시 후 다시 시도하세요.'});
    const { promise, resolve } = Promise.withResolvers<UsageReading>();
    const timer = setTimeout(() => this.finish(key, online()
      ? { status: 'error', message: '러너의 사용량 조회 응답 시간이 초과되었습니다.', value: this.lastSuccess.get(key) }
      : this.offline(engine, profileId)), PROBE_MS);
    timer.unref();
    this.pending.set(key, { request, result: promise, finish: resolve, timer });
    try { dispatch?.(request); }
    catch { this.finish(key, this.offline(engine, profileId)); }
    return promise;
  }

  accept(report: UsageReport) {
    const pending = [...this.pending.entries()].find(([, p]) => p.request.requestId === report.requestId);
    if (!pending || pending[1].request.engine !== report.value.engine) return;
    const [key, {request}] = pending;
    if (request.profileId !== report.profileId) {
      this.lastSuccess.delete(key);
      this.finish(key, {status: 'unsupported', message: '러너의 계정별 사용량 조회 지원을 확인하세요.'});
      return;
    }
    const value = report.value;
    if (value.error || value.auth === 'signed-out') {
      if (value.auth === 'signed-out') this.lastSuccess.delete(key);
      this.finish(key, { status: 'error', message: value.error, value: this.lastSuccess.get(key), auth: value.auth });
    } else {
      this.lastSuccess.delete(key);
      this.lastSuccess.set(key, value);
      if (this.lastSuccess.size > 64) this.lastSuccess.delete(this.lastSuccess.keys().next().value!);
      this.finish(key, { status: 'ready', value });
    }
  }

  private finish(key: string, reading: UsageReading) {
    const pending = this.pending.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(key);
    reading = {...reading, ...(pending.request.profileId && {profileId: pending.request.profileId})};
    if (reading.status !== 'offline') {
      this.lastAttempt.delete(key);
      this.lastAttempt.set(key, { at: Date.now(), reading });
      if (this.lastAttempt.size > 64) this.lastAttempt.delete(this.lastAttempt.keys().next().value!);
    }
    pending.finish(reading);
  }

  disconnect() {
    for (const [key, {request}] of this.pending) this.finish(key, this.offline(request.engine, request.profileId));
  }
}
