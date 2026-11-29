import { api, empty, errorLine, GLYPH, h, s } from '../lib.js';

const VERBS = ['fmt', 'check', 'test', 'contract', 'audit', 'build', 'run'];

// Link to the project's architecture view, with drift and proposal markers.
function mapCell(p) {
  const a = p.architecture;
  const href = `#/projects/${encodeURIComponent(p.name)}/architecture`;
  if (!a?.present) return h('td', null, h('a', { href, class: 'dim', title: 'no map yet; run /map in the project' }, 'none'));
  if (!a.valid) return h('td', null, h('a', { href, class: 'bad' }, 'invalid'));
  const drift = a.unmapped + a.emptyParts;
  return h(
    'td',
    null,
    h('a', { href }, 'map'),
    drift > 0 &&
      h('span', { class: 'badge warn', title: `${a.unmapped} unmapped files, ${a.emptyParts} empty parts` }, ` ${GLYPH.warn} ${drift}`),
    a.proposed && h('span', { class: 'badge proposal', title: 'a proposed change is waiting for review' }, ' proposal'),
  );
}

// Drawn rather than typed: the half-circle glyph is missing or undersized in common monospace fonts.
function verbIcon(state) {
  return s(
    'svg',
    { class: `verb-icon verb-${state}`, width: 12, height: 12, viewBox: '0 0 12 12', role: 'img', 'aria-label': state },
    s('title', null, state),
    state === 'implemented' && s('circle', { cx: 6, cy: 6, r: 5, fill: 'currentColor' }),
    state === 'stub' && s('path', { d: 'M6 1a5 5 0 0 0 0 10z', fill: 'currentColor' }),
    state !== 'implemented' && s('circle', { cx: 6, cy: 6, r: 4.25, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5 }),
  );
}
const ARM_MS = 4000;

function verbCell(state) {
  return h('td', { class: 'verb' }, verbIcon(state));
}

function statusBadge(p) {
  if (!p.managed) return h('span', { class: 'badge muted' }, `${GLYPH.none} unmanaged`);
  if (p.current) return h('span', { class: 'badge pass' }, `${GLYPH.pass} current`);
  return h('span', { class: 'badge warn' }, `${GLYPH.warn} ${p.drift.length} drift`);
}

function summarize(verb, r) {
  const parts = [`written ${r.written.length}`, `removed ${r.removed.length}`, `unchanged ${r.unchanged.length}`];
  if (r.conflicts.length) parts.push(`conflicts ${r.conflicts.length} (locally modified; force sync overwrites)`);
  return `${verb}: ${parts.join(' · ')}`;
}

export function renderProjects(root) {
  let projects = [];
  const expanded = new Set();
  const notes = new Map(); // name -> { text, bad }
  const pending = new Set();
  let armed = null; // project name whose Force sync is waiting for the confirming click
  let armTimer = null;

  const body = h('div', null, empty('loading'));
  root.append(
    h(
      'div',
      { class: 'bar' },
      h('h1', null, 'Projects'),
      h(
        'div',
        { class: 'legend', 'aria-label': 'verb states' },
        h('span', null, 'verbs'),
        ...['implemented', 'stub', 'missing'].map((st) => h('span', null, verbIcon(st), ` ${st}`)),
      ),
    ),
    body,
  );

  function disarm() {
    armed = null;
    clearTimeout(armTimer);
  }

  async function act(p, verb, bodyJson) {
    disarm();
    pending.add(p.name);
    notes.delete(p.name);
    paint();
    const base = `/api/projects/${encodeURIComponent(p.name)}`;
    try {
      const r = await api(`${base}/${verb}`, { method: 'POST', body: bodyJson ?? {} });
      notes.set(p.name, { text: summarize(bodyJson?.force ? 'force sync' : verb, r), bad: r.conflicts.length > 0 });
      const fresh = await api(base);
      projects = projects.map((x) => (x.name === p.name ? fresh : x));
    } catch (e) {
      notes.set(p.name, { text: `${verb} failed: ${e.message}`, bad: true });
    }
    pending.delete(p.name);
    paint();
  }

  function actions(p) {
    const busy = pending.has(p.name);
    if (!p.managed) return h('button', { disabled: busy, onclick: () => act(p, 'init') }, busy ? 'Init…' : 'Init');
    const isArmed = armed === p.name;
    return [
      h('button', { disabled: busy, onclick: () => act(p, 'sync', { force: false }) }, busy ? 'Sync…' : 'Sync'),
      h(
        'button',
        {
          class: isArmed ? 'danger armed' : 'danger',
          disabled: busy,
          title: 'overwrites locally modified managed files',
          onclick: () => {
            if (isArmed) return act(p, 'sync', { force: true });
            disarm();
            armed = p.name;
            armTimer = setTimeout(() => {
              armed = null;
              paint();
            }, ARM_MS);
            paint();
          },
        },
        isArmed ? 'Confirm overwrite' : 'Force sync',
      ),
    ];
  }

  function detail(p) {
    const note = notes.get(p.name);
    const open = expanded.has(p.name);
    if (!note && !open) return null;
    return h(
      'tr',
      { class: 'detail' },
      h('td'),
      h(
        'td',
        { colspan: 5 + VERBS.length },
        note && h('p', { class: note.bad ? 'note bad' : 'note' }, note.text),
        open &&
          (p.drift.length
            ? h(
                'ul',
                { class: 'drift' },
                p.drift.map((d) => h('li', null, h('span', { class: `kind kind-${d.kind}` }, d.kind), h('code', null, d.path))),
              )
            : h('p', { class: 'empty' }, p.managed ? 'no drift' : 'not managed; init writes .agentkit/lock.json and the managed files')),
      ),
    );
  }

  function row(p) {
    const open = expanded.has(p.name);
    const toggle = () => {
      if (open) expanded.delete(p.name);
      else expanded.add(p.name);
      paint();
    };
    return [
      h(
        'tr',
        { class: open ? 'open' : null },
        h(
          'td',
          { class: 'tight' },
          h(
            'button',
            { class: 'ghost', 'aria-expanded': String(open), 'aria-label': `drift for ${p.name}`, onclick: toggle },
            open ? '▾' : '▸',
          ),
        ),
        h('td', { class: 'name', title: p.path }, p.name),
        h('td', { class: 'num left' }, p.managed ? `${p.kitVersion ?? '?'}@${(p.kitSha ?? '').slice(0, 7) || '?'}` : GLYPH.none),
        h('td', null, statusBadge(p)),
        mapCell(p),
        VERBS.map((v) => verbCell(p.verbs?.[v] ?? 'missing')),
        h('td', { class: 'actions' }, actions(p)),
      ),
      detail(p),
    ];
  }

  function paint() {
    if (!projects.length) return body.replaceChildren(empty('no git repositories under root'));
    const head = ['', 'project', 'kit', 'status', 'architecture', ...VERBS.map((v) => ({ label: v, attrs: { class: 'verb' } })), ''];
    body.replaceChildren(
      h(
        'div',
        { class: 'scroll' },
        h(
          'table',
          { class: 'projects' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              head.map((c) => h('th', c.attrs ?? null, c.label ?? c)),
            ),
          ),
          h('tbody', null, projects.map(row)),
        ),
      ),
      h(
        'p',
        { class: 'foot' },
        `${projects.length} projects · ${projects.filter((p) => p.current).length} current · ${projects.filter((p) => p.managed && !p.current).length} drifted · ${projects.filter((p) => !p.managed).length} unmanaged`,
      ),
    );
  }

  api('/api/projects').then(
    (list) => {
      projects = list;
      for (const p of list) if (p.managed && !p.current && list.length <= 12) expanded.add(p.name);
      paint();
    },
    (e) => body.replaceChildren(errorLine(e)),
  );

  return disarm;
}
