/** Stable slots; each theme supplies a readable version of the same hue/lightness family. */
export const TASK_PALETTE = Array.from({ length: 30 }, (_, i) => ({
  h: (i % 10) * 36 + 15, l: [0.48, 0.60, 0.72][Math.floor(i / 10)], c: 0.13,
}));
const KEY = 'agent-desk.task-colors.v1';
type ColorStorage = Pick<Storage, 'getItem' | 'setItem'>;
const hash = (id: string) => { let h = 0; for (const c of id) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0; return h; };
const distance = (a: number, b: number) => {
  const x = TASK_PALETTE[a], y = TASK_PALETTE[b];
  return (x.l - y.l) ** 2 + 2 * x.c ** 2 * (1 - Math.cos((x.h - y.h) * Math.PI / 180));
};

export function createTaskColors(storage?: ColorStorage) {
  const assigned = new Map<string, number>();
  try {
    const rows: unknown = JSON.parse(storage?.getItem(KEY) ?? '[]');
    if (Array.isArray(rows)) for (const row of rows) {
      if (Array.isArray(row) && typeof row[0] === 'string' && Number.isInteger(row[1]) && row[1] >= 0 && row[1] < 30)
        assigned.set(row[0], row[1]);
    }
  } catch { /* Storage is optional; keep assignments in memory when unavailable. */ }
  const assign = (columns: readonly (readonly string[])[]) => {
    const groups = columns.map(ids => [...new Set(ids)]);
    const counts = groups.map(ids => {
      const slots = Array<number>(30).fill(0);
      for (const id of ids) { const slot = assigned.get(id); if (slot != null) slots[slot]++; }
      return slots;
    });
    const memberships = new Map<string, number[]>();
    groups.forEach((ids, index) => ids.forEach(id => {
      if (!assigned.has(id)) memberships.set(id, [...(memberships.get(id) ?? []), index]);
    }));
    // Sorted IDs make simultaneous first assignments independent of post/column ordering.
    for (const id of [...memberships.keys()].sort()) {
      const member = memberships.get(id)!;
      const used = Array.from({ length: 30 }, (_, slot) => member.reduce((n, group) => n + counts[group][slot], 0));
      const start = hash(id) % 30;
      let chosen = start, bestUse = Infinity, bestDistance = -1;
      for (let n = 0; n < 30; n++) {
        const candidate = (start + n) % 30;
        const separation = Math.min(...used.flatMap((count, slot) => count ? [distance(candidate, slot)] : []));
        if (used[candidate] < bestUse || (used[candidate] === bestUse && separation > bestDistance)) {
          chosen = candidate; bestUse = used[candidate]; bestDistance = separation;
        }
      }
      assigned.set(id, chosen);
      for (const group of member) counts[group][chosen]++;
    }
    if (memberships.size) try { storage?.setItem(KEY, JSON.stringify([...assigned])); } catch { /* Keep in-memory colors. */ }
  };
  const slot = (id: string) => { if (!assigned.has(id)) assign([[id]]); return assigned.get(id)!; };
  return { assign, slot };
}

let registry: ReturnType<typeof createTaskColors> | undefined;
function colors() {
  if (!registry) {
    let storage: ColorStorage | undefined;
    try { storage = globalThis.localStorage; } catch { /* Browser may block storage access. */ }
    registry = createTaskColors(storage);
  }
  return registry;
}
export const assignTaskColors = (columns: readonly (readonly string[])[]) => colors().assign(columns);
export const taskColor = (id: string) => `var(--task-${colors().slot(id) + 1})`;
