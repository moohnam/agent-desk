import type { SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';

/** Only a rejected personal subscription window triggers an account change. */
export function claudeQuotaReset(limit:SDKRateLimitInfo, now=Date.now()):number|undefined {
  const window=limit.rateLimitType;
  if(limit.status!=='rejected'||limit.limitScope||limit.errorCode||limit.isUsingOverage||limit.overageInUse||
     limit.overageStatus==='allowed'||limit.overageStatus==='allowed_warning')return;
  if(window!=='five_hour'&&window!=='seven_day'&&window!=='seven_day_sonnet'&&window!=='seven_day_opus')return;
  if (limit.resetsAt === undefined) return now+(window==='five_hour'?5:168)*3600000;
  const reset = limit.resetsAt * 1000;
  return Number.isFinite(reset) && reset > now ? reset : undefined;
}
