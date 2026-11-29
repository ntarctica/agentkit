// DOM, fetch, formatting and SSE helpers shared by all views. No innerHTML anywhere: transcript and
// project content is untrusted and only ever reaches the DOM as text nodes.

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function setAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') for (const [p, val] of Object.entries(v)) el.style.setProperty(p, val);
    else if (k === 'value' || k === 'checked' || k === 'selected' || k === 'disabled' || k === 'open') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  return el;
}

export function h(tag, attrs, ...children) {
  return append(setAttrs(document.createElement(tag), attrs), children);
}

export function s(tag, attrs, ...children) {
  return append(setAttrs(document.createElementNS('http://www.w3.org/2000/svg', tag), attrs), children);
}

export async function api(path, opts = {}) {
  const init = { method: opts.method ?? 'GET', headers: {} };
  if (opts.body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, init);
  if (opts.text && res.ok) return res.text();
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) {
    const err = new Error(body.error ?? `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// ---- formatting ----

export const GLYPH = { pass: '✓', fail: '✗', warn: '△', none: '–' };

export const fmt = {
  rate: (x) => (Number.isFinite(x) ? x.toFixed(3) : GLYPH.none),
  pct: (x) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : GLYPH.none),
  signed(x) {
    if (!Number.isFinite(x)) return GLYPH.none;
    const r = Number(x.toFixed(3)); // sign follows the rounded value, so -0.0004 prints as 0.000
    return `${r > 0 ? '+' : r < 0 ? '\u2212' : ''}${Math.abs(r).toFixed(3)}`;
  },
  usd: (x) => (Number.isFinite(x) ? `$${x.toFixed(x < 10 ? 3 : 2)}` : GLYPH.none),
  int: (x) => (Number.isFinite(x) ? x.toLocaleString('en-US') : GLYPH.none),
  dur(ms) {
    if (!Number.isFinite(ms)) return GLYPH.none;
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const sec = ms / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const m = Math.floor(sec / 60);
    if (m < 60) return `${m}m ${String(Math.round(sec - m * 60)).padStart(2, '0')}s`;
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  },
  time(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return GLYPH.none;
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  },
};

export function passMark(pass) {
  return h('span', { class: pass ? 'mark pass' : 'mark fail', title: pass ? 'pass' : 'fail' }, pass ? GLYPH.pass : GLYPH.fail);
}

export function empty(text) {
  return h('p', { class: 'empty' }, text);
}

export function errorLine(err) {
  return h('p', { class: 'error' }, `error: ${err?.message ?? err}`);
}

export function table(headers, rows, attrs = {}) {
  const head = headers.map((c) =>
    c instanceof Node ? c : h('th', typeof c === 'object' ? c.attrs : null, typeof c === 'object' ? c.label : c),
  );
  return h('div', { class: 'scroll' }, h('table', attrs, h('thead', null, h('tr', null, head)), h('tbody', null, rows)));
}

// ---- server-sent events ----
// One EventSource for the page. `live` holds the records of the run in progress so a view opened
// mid-run can show what arrived while it was not mounted.

export const live = { busy: false, records: [], error: null };
const listeners = new Set();
let source = null;

function emit(type, data) {
  for (const fn of listeners) fn(type, data);
}

export function connectEvents() {
  if (source) return;
  source = new EventSource('/api/events');
  source.addEventListener('status', (e) => {
    const { busy } = JSON.parse(e.data);
    if (busy && !live.busy) {
      live.records = [];
      live.error = null;
    }
    live.busy = busy;
    emit('status', live);
  });
  source.addEventListener('record', (e) => {
    const r = JSON.parse(e.data);
    live.busy = true;
    live.records.push(r);
    emit('record', r);
  });
  source.addEventListener('run-finished', (e) => {
    live.busy = false;
    emit('run-finished', JSON.parse(e.data));
  });
  source.addEventListener('run-failed', (e) => {
    live.busy = false;
    live.error = JSON.parse(e.data).error;
    emit('run-failed', live.error);
  });
}

export function onEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
