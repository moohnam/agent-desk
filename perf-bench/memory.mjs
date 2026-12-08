// 활성 페이지 렌더러에서 GC 후 남아 있는 메모리의 스냅샷.
export async function rendererMemory(cdp) {
  await cdp.send('HeapProfiler.collectGarbage');
  const {usedSize} = await cdp.send('Runtime.getHeapUsage');
  const {nodes} = await cdp.send('Memory.getDOMCounters');
  return {jsHeapBytes: usedSize, domNodes: nodes};
}
