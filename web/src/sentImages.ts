const SENT = /\n\n첨부 이미지: ((?:`[^`\n]+`|"[^"\n]+")(?: (?:`[^`\n]+`|"[^"\n]+"))*)\s*$/;
/** Splits the line `withImages` appends back off a sent message, so the thread can show the images. */
export function sentImages(text: string): {text: string; paths: string[]} {
  const match = SENT.exec(text);
  if (!match) return {text, paths: []};
  const paths = [...match[1].matchAll(/`([^`\n]+)`|"([^"\n]+)"/g)].map(part => part[1] ?? part[2]);
  return {text: text.slice(0, match.index), paths};
}
