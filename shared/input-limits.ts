import { HttpError } from './http-error.ts';
export const MAX_INPUT_BYTES = 64 * 1024;
export const MAX_INPUT_DEPTH = 32;
export class InputLimitError extends HttpError {
  constructor(message: string) { super(400, message); }
}
export function checkInputSize(text: string): void {
  // Count UTF-8 without Node/DOM dependencies or allocating an encoded copy.
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0)!;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes > MAX_INPUT_BYTES) break;
  }
  if (bytes > MAX_INPUT_BYTES)
    throw new InputLimitError('메시지 본문은 64KiB까지 보낼 수 있습니다. 글을 나누거나 파일로 첨부해 주세요.');
}
export function inputDepthExceeded(): never {
  throw new InputLimitError('목록·인용은 32단계까지 중첩할 수 있습니다. 중첩을 줄이거나 파일로 첨부해 주세요.');
}
