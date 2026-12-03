import { PROTOCOL_VERSION } from '../../shared/protocol.ts';

// Bump the feature revision only when a required cross-process contract changes.
// Git commits, dirty trees and deployment environment variables are not wire versions.
export const RUNTIME_COMPATIBILITY = `desk-${PROTOCOL_VERSION}/features-1`;
export const VERSION_GUIDANCE = '허브와 러너의 통신 규격·기능 버전이 호환되지 않습니다. 양쪽을 호환되는 버전으로 업데이트한 뒤 다시 연결하세요.';
export const sameRuntimeCompatibility = (value: unknown) => value === RUNTIME_COMPATIBILITY;
