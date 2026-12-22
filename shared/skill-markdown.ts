const header = /^---(\r?\n)([\s\S]*?)\r?\n---([^\r\n]*)(?:\r?\n|$)/;
const deliveryKey = /^(?:desk-delivery|"desk-delivery"|'desk-delivery')[ \t]*:[ \t]*/;

export function frontmatter(md: string): Record<string, string> {
  const m = header.exec(md);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of m[2].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

export const skillDeliveryModes = ['auto', 'inline', 'file'] as const;
export type SkillDelivery = typeof skillDeliveryModes[number];

function deliveryHeader(md: string) {
  const m = header.exec(md);
  if (!m || !/^[ \t]*(?:#.*)?$/.test(m[3])) return;
  return m;
}

export function skillDelivery(md: string): SkillDelivery | undefined {
  const block = deliveryHeader(md);
  if (!block) return;
  const keys = block[2].split(/\r?\n/).filter(line => deliveryKey.test(line));
  if (!keys.length) return 'auto';
  if (keys.length > 1) return;
  const mode = keys[0].replace(deliveryKey, '').replace(/[ \t]+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
  return skillDeliveryModes.find(value => value === mode);
}

export function skillBody(md: string) {
  const block = deliveryHeader(md);
  return block ? md.slice(block[0].length) : '';
}

export function setSkillDelivery(md: string, mode: SkillDelivery) {
  const block = deliveryHeader(md);
  if (!block) return md;
  const key = 'desk-delivery: ' + mode;
  const lines = block[2].split(/\r?\n/);
  const i = lines.findIndex(line => deliveryKey.test(line));
  if (i < 0) lines.push(key);
  else lines[i] = key + (lines[i].match(/[ \t]+#.*$/)?.[0] ?? '');
  return '---' + block[1] + lines.join(block[1]) + md.slice(3 + block[1].length + block[2].length);
}
