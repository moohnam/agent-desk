import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Fixed at process start: checking out another commit cannot relabel a running process. */
export const RUNTIME_VERSION: string | null = (() => {
  const configured = process.env.AGENT_DESK_RELEASE_SHA;
  if (configured && /^[a-f0-9]{40}$/.test(configured)) return configured;
  try {
    const value = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8', timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^[a-f0-9]{40}$/.test(value) ? value : null;
  } catch { return null; }
})();
export const VERSION_GUIDANCE = '허브와 러너의 버전이 다르거나 확인되지 않습니다. 양쪽을 같은 버전으로 업데이트한 뒤 다시 연결하세요.';
export const sameRuntimeVersion = (value: unknown) => RUNTIME_VERSION !== null && value === RUNTIME_VERSION;
