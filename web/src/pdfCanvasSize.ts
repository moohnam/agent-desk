const MAX_PIXELS = 16 * 1024 * 1024;
const MAX_SIDE = 8192;

/** Bound the backing bitmap while keeping the PDF viewport at the requested zoom. */
export function pdfCanvasSize(width: number, height: number, deviceRatio: number) {
  if (![width, height].every(value => Number.isFinite(value) && value > 0)) {
    throw new Error('PDF 페이지 크기가 올바르지 않습니다.');
  }
  const ratio = Math.min(deviceRatio || 1, 2, MAX_SIDE / width, MAX_SIDE / height,
    Math.sqrt(MAX_PIXELS / width) / Math.sqrt(height));
  return {
    width: Math.max(1, Math.floor(width * ratio)),
    height: Math.max(1, Math.floor(height * ratio)),
  };
}
