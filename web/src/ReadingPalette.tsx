import { useColors } from './readingColors.ts';
import { useReading } from './reading.ts';

export function ReadingPalette() {
  const { prefs } = useReading();
  const palette = useColors(prefs.scheme);
  if (!palette) return null;
  const rules = Object.entries(palette.colors).map(([role,color]) => '--read-' + role + ':' + color).join(';');
  const customQuote = palette.changes.quote || palette.changes.quoteBg;
  const scope = '.reading-palette-' + prefs.scheme;
  // Conversation cards wrap the Markdown node. CSS variables inherit downwards only.
  return <style>{`.conversation {--prompt-rail:${palette.colors.quoteLine}}
    ${scope}, .post:has(> .main > .reading-cards${scope}) {${rules}${customQuote ? ';--prompt-color-weight:100%' : ''}}`}</style>;
}
