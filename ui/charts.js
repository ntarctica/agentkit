import { s } from './lib.js';

// Interval plots drawn as one small SVG per table row. Every row of a table is built with the same
// domain and width, so the x positions line up down the column and read as a single shared axis.

const PAD = 10;
const ROW_H = 22;

function scale(domain, width) {
  const [d0, d1] = domain;
  return (v) => PAD + ((Math.min(d1, Math.max(d0, v)) - d0) / (d1 - d0)) * (width - 2 * PAD);
}

export function axis({ domain, ticks, width, format }) {
  const x = scale(domain, width);
  return s(
    'svg',
    { class: 'plot axis', width, height: 16, viewBox: `0 0 ${width} 16`, 'aria-hidden': 'true' },
    ticks.map((t, i) =>
      s(
        'text',
        {
          x: x(t),
          y: 11,
          'text-anchor': i === 0 ? 'start' : i === ticks.length - 1 ? 'end' : 'middle',
          dx: i === 0 ? -PAD + 2 : i === ticks.length - 1 ? PAD - 2 : 0,
        },
        format(t),
      ),
    ),
  );
}

export function interval({ domain, ticks, width, lo, hi, point, tone, label, reference }) {
  const x = scale(domain, width);
  const mid = ROW_H / 2;
  const [d0, d1] = domain;
  return s(
    'svg',
    { class: `plot interval ${tone ?? ''}`, width, height: ROW_H, viewBox: `0 0 ${width} ${ROW_H}`, role: 'img', 'aria-label': label },
    s('title', null, label),
    ticks.map((t) => s('line', { class: t === reference ? 'ref' : 'grid', x1: x(t), x2: x(t), y1: 0, y2: ROW_H })),
    s('line', { class: 'span', x1: x(lo), x2: x(hi), y1: mid, y2: mid }),
    lo >= d0 && s('line', { class: 'cap', x1: x(lo), x2: x(lo), y1: mid - 4, y2: mid + 4 }),
    hi <= d1 && s('line', { class: 'cap', x1: x(hi), x2: x(hi), y1: mid - 4, y2: mid + 4 }),
    s('circle', { class: 'pt', cx: x(point), cy: mid, r: 4 }),
  );
}

// Symmetric domain around zero that covers every interval, rounded out to a tenth.
export function symmetricDomain(values) {
  const m = Math.max(0.1, ...values.map((v) => Math.abs(v)));
  const r = Math.min(1, Math.ceil(m * 10 - 1e-9) / 10);
  return { domain: [-r, r], ticks: [-r, -r / 2, 0, r / 2, r] };
}
