/** 최초 화면은 최신 연속 구간이면 충분하다. 전체 카드 검증은 사용자가 스크롤한 뒤 별도로 한다. */
export function initialCardProblems(expected: string[], shown: string[], newestAt: 'start' | 'end', newestVisible: boolean, fillsViewport: boolean) {
  if (!expected.length) return shown.length ? ['예상 밖 카드'] : [];
  const wanted = newestAt === 'start' ? expected.slice(0, shown.length) : expected.slice(-shown.length);
  return [
    ...(!shown.length || shown.length > expected.length || shown.some((key, i) => key !== wanted[i]) ? ['최신 연속 구간 불일치'] : []),
    ...(!newestVisible ? ['최신 카드가 최초 화면에 없음'] : []),
    ...(shown.length < expected.length && !fillsViewport ? ['카드가 최초 화면을 채우지 않음'] : []),
  ];
}
