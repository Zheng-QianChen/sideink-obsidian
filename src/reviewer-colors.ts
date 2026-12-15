export type ReviewerColorKey = 'blue' | 'amber' | 'purple' | 'emerald' | 'rose' | 'orange' | 'teal' | 'indigo';

export interface ReviewerPaletteEntry {
  key: ReviewerColorKey;
  stroke: string;
  strokeDark: string;
}

export const REVIEWER_PALETTE: readonly ReviewerPaletteEntry[] = [
  { key: 'blue', stroke: '#2563eb', strokeDark: '#60a5fa' },
  { key: 'amber', stroke: '#d97706', strokeDark: '#fbbf24' },
  { key: 'purple', stroke: '#9333ea', strokeDark: '#c084fc' },
  { key: 'emerald', stroke: '#059669', strokeDark: '#34d399' },
  { key: 'rose', stroke: '#e11d48', strokeDark: '#fb7185' },
  { key: 'orange', stroke: '#ea580c', strokeDark: '#fb923c' },
  { key: 'teal', stroke: '#0891b2', strokeDark: '#22d3ee' },
  { key: 'indigo', stroke: '#4f46e5', strokeDark: '#818cf8' },
] as const;

const HUMAN_ORDER: readonly ReviewerColorKey[] = ['amber', 'blue', 'purple', 'emerald', 'rose', 'orange', 'indigo'];
export const AI_COLOR_KEY: ReviewerColorKey = 'teal';

const AI_NAME_RE =
  /^(?:ai(?:\b|[\s_-]*(?:审稿|助手|评论|编辑|评审|reviewer|commenter|assistant|agent|editor))|claude\b|gpt\b|gemini\b|codex\b|cursor\b|antigravity\b|deepseek\b|copilot\b|assistant\b)/i;

function fnvHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function resolveReviewerColor(author: string, authorRole?: 'human' | 'ai'): ReviewerColorKey {
  if (authorRole === 'ai' || AI_NAME_RE.test((author || '').trim())) {
    return AI_COLOR_KEY;
  }
  const norm = (author || 'Author').trim().toLowerCase();
  return HUMAN_ORDER[fnvHash(norm) % HUMAN_ORDER.length];
}

export function getReviewerHex(key: ReviewerColorKey): string {
  const found = REVIEWER_PALETTE.find((p) => p.key === key);
  return found ? found.stroke : '#d97706';
}

/**
 * Creates the Sideink C2 ("Continuous Slit") nib logo using pure SVG DOM APIs (zero HTML string injection!).
 */
export function createSideinkLogoSvg(doc: Document, size = 18): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 128 128');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('si-obs-logo');

  const mk = (tag: string, attrs: Record<string, string>) => {
    const el = doc.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };

  svg.append(
    mk('line', {
      x1: '84',
      y1: '14',
      x2: '84',
      y2: '114',
      stroke: 'currentColor',
      'stroke-opacity': '0.28',
      'stroke-width': '5',
      'stroke-linecap': 'round',
    }),
    mk('path', {
      d: 'M84 24C84 24 110 54 110 74C110 89 98.4 102 84 102C69.6 102 58 89 58 74C58 54 84 24 84 24Z',
      fill: '#0D9488',
    }),
    mk('line', {
      x1: '84',
      y1: '26',
      x2: '84',
      y2: '70',
      stroke: 'var(--background-primary, #ffffff)',
      'stroke-width': '4.5',
      'stroke-linecap': 'round',
    }),
    mk('circle', {
      cx: '84',
      cy: '74.5',
      r: '6',
      fill: 'var(--background-primary, #ffffff)',
    }),
    mk('rect', { x: '14', y: '38', width: '32', height: '10', rx: '5', fill: 'currentColor' }),
    mk('rect', { x: '14', y: '60', width: '24', height: '9', rx: '4.5', fill: 'currentColor', 'fill-opacity': '0.45' }),
    mk('circle', { cx: '24', cy: '90', r: '9', fill: '#E11D48' }),
  );
  return svg;
}
