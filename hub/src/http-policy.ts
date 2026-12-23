import { HttpError } from './errors.ts';
import { localOrigin } from './open.ts';

// Applied after authentication. Route-specific resource checks stay with handlers.
const rules = {
  connectors: ['client', '외부 서비스 연결은 현재 허브 머신에서만 사용할 수 있습니다'],
  personal: ['strict', '개인 허브에서만 사용할 수 있습니다'],
  github: ['both', 'GitHub는 허브가 실행 중인 기기에서만 사용할 수 있습니다.'],
  updates: ['machine', '업데이트 확인과 승인은 이 머신에서만 할 수 있습니다.'],
  instructions: ['machine', '기본 지침은 허브가 실행 중인 기기에서만 편집할 수 있습니다'],
  ssh: ['origin', '허브 머신에서만 SSH 연결을 관리할 수 있습니다'],
  sshApprove: ['origin', '허브 머신에서만 승인할 수 있습니다'],
  attach: ['client', '공유 러너 연결은 허브 머신에서만 등록할 수 있습니다'],
  editLink: ['client', '공유 러너 연결은 허브 머신에서만 변경할 수 있습니다'],
  detach: ['client', '공유 러너 연결은 허브 머신에서만 제거할 수 있습니다'],
  peer: ['client', '허브 연결 승인은 허브 머신에서만 할 수 있습니다'],
  reveal: ['origin', '이 기기에서는 열 수 없습니다. 허브 머신에서 열어 주세요.'],
  readAccess: ['client', '이 Mac에서만 볼 수 있습니다'],
  approveAccess: ['client', '이 Mac에서만 허용할 수 있습니다'],
  token: ['client', '이 Mac에서만 바꿀 수 있습니다'],
  device: ['client', '이 Mac에서만 바꿀 수 있습니다'],
  removeDevice: ['client', '이 Mac에서만 끊을 수 있습니다'],
  open: ['client', '이 기기에서는 열 수 없습니다. Mac에서 열어 주세요.'],
} as const;
type Action = keyof typeof rules;
export function httpPermissions(client:boolean, machine:boolean, originHeader?:string) {
  const safeOrigin=localOrigin(originHeader);
  const checks={client,machine,both:client && machine,origin:client && safeOrigin,strict:client && machine && safeOrigin};
  const allows=(action:Action)=>Object.hasOwn(rules,action) && checks[rules[action][0]];
  return {allows,require(action:Action){
    if(!allows(action))throw new HttpError(403,Object.hasOwn(rules,action)?rules[action][1]:'허용되지 않은 요청입니다');
  }};
}
