import { remoteLocation, sshAddressKey, type RemoteRunnerView } from '../../shared/remote.ts';
import type { CollaborationLink } from '../../shared/collaboration.ts';

export function projectAddress(text: string) {
  const token = text.trimStart().split(/\s/, 1)[0];
  if (token.includes('://') || !token.includes(':')) return;
  const named = /^@([^@#:\s]+):(.+)$/.exec(token);
  if (token.startsWith('@') && !named) return;
  try {
    const location = remoteLocation(named?.[2] ?? token);
    if (!location) return;
    const name = named?.[1] ?? location.path.split('/').filter(Boolean).at(-1);
    const message = text.trimStart().slice(token.length).trimStart();
    return { ...location, message, name, ...(named && {explicitName:named[1]}) };
  } catch { return; } // Incomplete address while typing.
}

export type AddressTarget =
  | { error: string }
  | { legacy: true }
  | { link: CollaborationLink }
  | { runner: RemoteRunnerView };

export function addressTarget(address: string, links: CollaborationLink[], runners: RemoteRunnerView[], named=false): AddressTarget {
  const key = sshAddressKey(address);
  const match = (item: {address: string}) => sshAddressKey(item.address) === key;
  const servers = links.filter(match), peers = runners.filter(match);
  if(named&&!servers.length)return {legacy:true};
  if (servers.length + peers.length > 1) return { error: '주소가 중복 등록되어 있습니다. 설정에서 한쪽 연결을 해제하세요' };
  if (servers.length) return { link: servers[0] };
  if (peers.length) return { runner: peers[0] };
  return { error: '이 허브에 등록된 주소가 없습니다. 사용자명과 서버 주소를 확인하세요' };
}
