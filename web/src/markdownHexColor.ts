import type { Root, Element, ElementContent, RootContent } from 'hast';

/** A hex-shaped run in prose: # followed by 3 or 6 hex digits, not glued to a word character
 *  (Korean included; \w only covers ASCII) before it. The code after it is validated separately,
 *  because a regex lookahead cannot see past the match itself. */
const HEX = /(^|[^\w#])#([0-9a-fA-F]{3,6})/g;
/** True when the run is exactly a standalone color: 3 or 6 digits, at least one a-f letter
 *  (so issue/PR numbers like #123 stay plain), and no word character right after it. */
const isStandaloneColor = (run: string) => /^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(run) && /[a-fA-F]/.test(run);

/** WCAG relative luminance of a hex color; shorthand digits are expanded first. */
function luminance(hex: string): number {
  const short = hex.slice(1);
  const value = short.length === 3 ? [...short].map((c) => c + c).join('') : short;
  const channel = (at: number) => {
    const s = parseInt(value.slice(at, at + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

// The column backgrounds a hex code is read against, from --col in styles.css.
const LIGHT_BG = luminance('#ffffff');
const DARK_BG = luminance('#14171d');
// Below this contrast the color disappears into the theme background; CSS then gives it a chip of its own color.
const MIN_CONTRAST = 2;
const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** Render hex color codes in prose in their own color, without rewriting code, links or the submitted source. */
export function rehypeHexColor() {
  return (root: Root) => {
    const walk = (parent: Root | Element) => {
      if (parent.type === 'element' && (['a','code','pre','math','script','style'].includes(parent.tagName)
        || (parent.properties.className as string[] | undefined)?.some(name => /^(katex|mention|hex)/.test(name)))) return;
      parent.children = (parent.children as RootContent[]).flatMap<RootContent>(child => {
        if (child.type === 'element') { walk(child); return [child]; }
        if (child.type !== 'text' || !child.value.includes('#')) return [child];
        const parts: ElementContent[] = []; let start = 0;
        for (const match of child.value.matchAll(HEX)) {
          const run = match[2];
          // A regex lookahead cannot see past the match, so the trailing boundary is checked here:
          // a word character right after (#100번, @에이전트#123) means it is a ref, not a color.
          const after = child.value[match.index! + match[1].length + run.length + 1];
          if (!isStandaloneColor(run) || (after !== undefined && /[\p{L}\p{N}_]/u.test(after))) continue;
          const hex = '#' + run;
          const at = match.index! + match[1].length;
          if (at > start) parts.push({type: 'text', value: child.value.slice(start, at)});
          const lum = luminance(hex);
          // The custom property travels as a CSS declaration string; react-markdown parses it into React's style object.
          const properties: Element['properties'] = {className: ['hex-color'], style: `--hex:${hex}`};
          if (contrast(lum, LIGHT_BG) < MIN_CONTRAST) properties['data-bright'] = '';
          if (contrast(lum, DARK_BG) < MIN_CONTRAST) properties['data-dark'] = '';
          parts.push({type: 'element', tagName: 'span', properties, children: [{type: 'text', value: hex}]});
          start = at + hex.length;
        }
        if (!parts.length) return [child];
        if (start < child.value.length) parts.push({type: 'text', value: child.value.slice(start)});
        return parts;
      }) as typeof parent.children;
    };
    walk(root);
  };
}
