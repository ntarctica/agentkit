import { layout } from '../arch-layout.js';
import { api, empty, errorLine, GLYPH, h, s } from '../lib.js';

// System map of one project: parts and links drawn by kind, a details panel, walk-through flows,
// a proposal view (diff against the current map) and a timeline from the map's git history.

const KIND_LABEL = {
  human: 'person',
  app: 'app',
  agent: 'agent',
  service: 'service',
  job: 'job',
  queue: 'queue',
  store: 'data store',
  external: 'external',
  other: 'other',
};
const FLOW_MS = 1800;
const FILE_CAP = 40;
// Characters that fit inside a box at the layout's NODE_W; full text stays in the details panel.
const NAME_CHARS = 20;
const SUB_CHARS = 23;
const clip = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

// Map shown with removed items from `prev` kept (drawn dashed), and a class per id from the diff.
function withDiff(map, prev, diff) {
  if (!map) return { map: null, cls: new Map() };
  const cls = new Map();
  if (diff) {
    for (const [kind, set] of [
      ['parts', diff.parts],
      ['links', diff.links],
    ]) {
      for (const id of set.added) cls.set(`${kind}:${id}`, 'added');
      for (const id of set.changed) cls.set(`${kind}:${id}`, 'changed');
      for (const id of set.removed) cls.set(`${kind}:${id}`, 'removed');
    }
  }
  const removedParts = (prev?.parts ?? []).filter((p) => cls.get(`parts:${p.id}`) === 'removed');
  const parts = [...map.parts, ...removedParts];
  const ids = new Set(parts.map((p) => p.id));
  const removedLinks = (prev?.links ?? []).filter((l) => cls.get(`links:${l.id}`) === 'removed' && ids.has(l.from) && ids.has(l.to));
  return { map: { ...map, parts, links: [...map.links, ...removedLinks] }, cls };
}

const mid = (p) => ({ x: (p[0].x + 3 * p[1].x + 3 * p[2].x + p[3].x) / 8, y: (p[0].y + 3 * p[1].y + 3 * p[2].y + p[3].y) / 8 });

export function renderArchitecture(root, project) {
  const base = `/api/projects/${encodeURIComponent(project)}/architecture`;
  const st = {
    view: null,
    mode: 'current',
    history: null,
    historyIdx: 0,
    selected: null,
    flow: null,
    step: 0,
    details: new Map(),
    fit: true,
  };
  let timer = null;
  let disposed = false;
  const body = h('div', { class: 'arch' }, empty('loading'));
  root.append(h('div', { class: 'bar' }, h('h1', null, h('a', { href: '#/projects', class: 'dim' }, 'Projects'), ` / ${project}`)), body);

  const stopFlow = () => {
    clearInterval(timer);
    timer = null;
  };

  // The map currently on screen, with diff classes.
  function shown() {
    const v = st.view;
    if (st.mode === 'proposed') return { ...withDiff(v.proposed, v.map, v.diff), title: 'Proposed change' };
    if (st.mode === 'history' && st.history?.length) {
      const e = st.history[st.historyIdx];
      const prev = st.historyIdx > 0 ? st.history[st.historyIdx - 1].map : null;
      return { ...withDiff(e.map, prev, e.diff), title: e.subject };
    }
    return { map: v.map, cls: new Map(), title: v.map?.name ?? project };
  }

  function flowFocus(map) {
    if (!st.flow) return null;
    const flow = map.flows.find((f) => f.id === st.flow);
    if (!flow) return null;
    const active = flow.steps[st.step]?.ref;
    const visited = new Set(flow.steps.slice(0, st.step).map((x) => x.ref));
    return { flow, active, visited };
  }

  function select(kind, id) {
    st.selected = st.selected?.id === id && st.selected?.kind === kind ? null : { kind, id };
    if (kind === 'part' && st.selected && st.mode === 'current' && !st.details.has(id)) {
      st.details.set(id, 'loading');
      api(`${base}/parts/${encodeURIComponent(id)}`).then(
        (d) => {
          st.details.set(id, d);
          if (!disposed) paint();
        },
        (e) => {
          st.details.set(id, { error: e.message });
          if (!disposed) paint();
        },
      );
    }
    paint();
  }

  function drawMap(map, cls) {
    const { width, height, nodes, edges } = layout(map, { width: 980 });
    const focus = flowFocus(map);
    const state = (kind, id) => {
      const parts = [cls.get(`${kind === 'part' ? 'parts' : 'links'}:${id}`) ?? ''];
      if (st.selected?.kind === kind && st.selected.id === id) parts.push('selected');
      if (focus) {
        if (focus.active === id) parts.push('active');
        else if (focus.visited.has(id)) parts.push('visited');
        else parts.push('faded');
      }
      return parts.filter(Boolean).join(' ');
    };
    const partOf = new Map(map.parts.map((p) => [p.id, p]));
    const linkOf = new Map(map.links.map((l) => [l.id, l]));
    return s(
      'svg',
      {
        class: 'archmap',
        viewBox: `0 0 ${width} ${height}`,
        // Fit: scale to the canvas width; otherwise natural size with horizontal scrolling.
        width: st.fit ? '100%' : width,
        height: st.fit ? null : height,
        role: 'img',
        'aria-label': `system map of ${map.name}`,
      },
      s(
        'defs',
        null,
        s(
          'marker',
          { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
          s('path', { d: 'M0,0 L10,5 L0,10 z', class: 'arrowhead' }),
        ),
      ),
      edges.map((e) => {
        const l = linkOf.get(e.id);
        const [a, b, c, d] = e.points;
        const path = `M${a.x},${a.y} C${b.x},${b.y} ${c.x},${c.y} ${d.x},${d.y}`;
        const m = mid(e.points);
        return s(
          'g',
          { class: `edge link-${l.kind} ${state('link', e.id)}`, onclick: () => select('link', e.id) },
          s('title', null, `${partOf.get(l.from)?.name} → ${partOf.get(l.to)?.name}: ${l.summary}`),
          s('path', { d: path, class: 'hit' }),
          s('path', { d: path, class: 'line', 'marker-end': 'url(#arrow)' }),
          s('text', { x: m.x, y: m.y - 5, 'text-anchor': 'middle', class: 'edge-label' }, l.kind),
        );
      }),
      nodes.map((n) => {
        const p = partOf.get(n.id);
        return s(
          'g',
          {
            class: `node kind-${p.kind} ${state('part', n.id)}`,
            transform: `translate(${n.x},${n.y})`,
            tabindex: 0,
            role: 'button',
            'aria-label': `${p.name}, ${KIND_LABEL[p.kind] ?? p.kind}`,
            onclick: () => select('part', n.id),
            onkeydown: (ev) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                select('part', n.id);
              }
            },
          },
          s('title', null, `${p.name}${p.tech ? ` (${p.tech})` : ''}: ${p.summary}`),
          s('rect', { width: n.w, height: n.h, rx: 8 }),
          s('rect', { width: 5, height: n.h, rx: 2, class: 'stripe' }),
          s('text', { x: 16, y: 25, class: 'node-name' }, clip(p.name, NAME_CHARS)),
          s(
            'text',
            { x: 16, y: 45, class: 'node-kind' },
            clip([KIND_LABEL[p.kind] ?? p.kind, p.tech].filter(Boolean).join(' · '), SUB_CHARS),
          ),
        );
      }),
    );
  }

  function panel(map) {
    const focus = flowFocus(map);
    if (focus) {
      const { flow } = focus;
      const step = flow.steps[st.step];
      const go = (i) => {
        st.step = Math.max(0, Math.min(flow.steps.length - 1, i));
        paint();
      };
      return h(
        'aside',
        { class: 'panel' },
        h('h2', null, flow.name),
        h('p', { class: 'dim' }, `Step ${st.step + 1} of ${flow.steps.length}`),
        h('p', { class: 'step-note' }, step?.note ?? ''),
        h(
          'div',
          { class: 'buttons' },
          h('button', { onclick: () => (stopFlow(), go(st.step - 1)), disabled: st.step === 0 }, '‹ Back'),
          h('button', { onclick: () => (stopFlow(), go(st.step + 1)), disabled: st.step >= flow.steps.length - 1 }, 'Next ›'),
          h(
            'button',
            {
              onclick: () => {
                if (timer) return (stopFlow(), paint());
                if (st.step >= flow.steps.length - 1) st.step = 0;
                timer = setInterval(() => {
                  if (st.step >= flow.steps.length - 1) stopFlow();
                  else st.step++;
                  paint();
                }, FLOW_MS);
                paint();
              },
            },
            timer ? 'Pause' : 'Play',
          ),
          h(
            'button',
            {
              class: 'ghost',
              onclick: () => {
                stopFlow();
                st.flow = null;
                paint();
              },
            },
            'Close',
          ),
        ),
        h(
          'ol',
          { class: 'steps' },
          flow.steps.map((x, i) =>
            h(
              'li',
              { class: i === st.step ? 'current' : i < st.step ? 'done' : null },
              h('button', { class: 'link', onclick: () => (stopFlow(), go(i)) }, x.note),
            ),
          ),
        ),
      );
    }

    if (st.selected?.kind === 'part') {
      const p = map.parts.find((x) => x.id === st.selected.id);
      if (p) {
        const d = st.details.get(p.id);
        return h(
          'aside',
          { class: 'panel' },
          h('h2', null, p.name),
          h('p', { class: 'dim' }, [KIND_LABEL[p.kind] ?? p.kind, p.tech].filter(Boolean).join(' · ')),
          h('p', null, p.summary),
          linksOf(map, p.id),
          p.paths?.length
            ? h(
                'div',
                null,
                h('h3', null, 'Paths'),
                h(
                  'ul',
                  { class: 'paths' },
                  p.paths.map((x) => h('li', null, h('code', null, x))),
                ),
              )
            : null,
          st.mode !== 'current'
            ? h('p', { class: 'dim' }, 'Files and commits are shown for the current map.')
            : !p.paths?.length
              ? null
              : d === 'loading' || d === undefined
                ? empty('loading files')
                : d.error
                  ? h('p', { class: 'note bad' }, d.error)
                  : [
                      h('h3', null, `Files (${d.files.length})`),
                      d.files.length
                        ? h(
                            'ul',
                            { class: 'paths' },
                            d.files.slice(0, FILE_CAP).map((f) => h('li', null, h('code', null, f))),
                            d.files.length > FILE_CAP ? h('li', { class: 'dim' }, `${d.files.length - FILE_CAP} more`) : null,
                          )
                        : h('p', { class: 'note bad' }, 'No files match these paths.'),
                      h('h3', null, 'Recent commits'),
                      d.commits.length
                        ? h(
                            'ul',
                            { class: 'commits' },
                            d.commits.map((c) =>
                              h(
                                'li',
                                null,
                                h('code', null, c.sha.slice(0, 7)),
                                ` ${c.subject} `,
                                h('span', { class: 'dim' }, c.date.slice(0, 10)),
                              ),
                            ),
                          )
                        : h('p', { class: 'dim' }, 'none'),
                    ],
        );
      }
    }

    if (st.selected?.kind === 'link') {
      const l = map.links.find((x) => x.id === st.selected.id);
      if (l) {
        const name = (id) => map.parts.find((p) => p.id === id)?.name ?? id;
        return h(
          'aside',
          { class: 'panel' },
          h('h2', null, `${name(l.from)} → ${name(l.to)}`),
          h('p', { class: 'dim' }, l.kind),
          h('p', null, l.summary),
        );
      }
    }

    return h(
      'aside',
      { class: 'panel' },
      h('h2', null, map.name),
      h('p', null, map.summary),
      h('h3', null, 'Walk through'),
      map.flows.length
        ? h(
            'ul',
            { class: 'flows' },
            map.flows.map((f) =>
              h(
                'li',
                null,
                h(
                  'button',
                  {
                    onclick: () => {
                      st.flow = f.id;
                      st.step = 0;
                      st.selected = null;
                      paint();
                    },
                  },
                  `▶ ${f.name}`,
                ),
              ),
            ),
          )
        : h('p', { class: 'dim' }, 'No flows in this map.'),
      h('p', { class: 'dim hint' }, 'Click a part or link for details.'),
    );
  }

  function linksOf(map, id) {
    const name = (x) => map.parts.find((p) => p.id === x)?.name ?? x;
    const out = map.links.filter((l) => l.from === id);
    const inc = map.links.filter((l) => l.to === id);
    if (!out.length && !inc.length) return null;
    return h(
      'ul',
      { class: 'rel' },
      out.map((l) => h('li', null, `${l.kind} → ${name(l.to)}`, h('span', { class: 'dim' }, ` · ${l.summary}`))),
      inc.map((l) => h('li', null, `${name(l.from)} → ${l.kind}`, h('span', { class: 'dim' }, ` · ${l.summary}`))),
    );
  }

  function toolbar() {
    const v = st.view;
    const tab = (mode, label, enabled = true) =>
      h(
        'button',
        {
          class: st.mode === mode ? 'on' : null,
          'aria-pressed': String(st.mode === mode),
          disabled: !enabled,
          onclick: () => setMode(mode),
        },
        label,
      );
    const hasProposal = v.proposed !== null || v.proposedErrors.length > 0;
    return h(
      'div',
      { class: 'seg', role: 'group', 'aria-label': 'map version' },
      tab('current', 'Current', v.map !== null),
      tab('proposed', hasProposal ? 'Proposed ●' : 'Proposed', hasProposal),
      tab('history', 'History'),
      h(
        'button',
        {
          class: 'fit',
          'aria-pressed': String(st.fit),
          title: 'scale the map to the window width',
          onclick: () => {
            st.fit = !st.fit;
            paint();
          },
        },
        'Fit width',
      ),
    );
  }

  function setMode(mode) {
    stopFlow();
    st.mode = mode;
    st.flow = null;
    st.selected = null;
    if (mode === 'history' && st.history === null) {
      st.history = 'loading';
      api(`${base}/history`).then(
        (hist) => {
          st.history = hist;
          st.historyIdx = Math.max(0, hist.length - 1);
          if (!disposed) paint();
        },
        (e) => {
          st.history = { error: e.message };
          if (!disposed) paint();
        },
      );
    }
    paint();
  }

  function timeline() {
    if (st.mode !== 'history') return null;
    if (st.history === 'loading') return empty('loading history');
    if (st.history?.error) return h('p', { class: 'note bad' }, st.history.error);
    if (!st.history.length) return h('p', { class: 'dim' }, 'The map has no commits yet.');
    const e = st.history[st.historyIdx];
    const count = (d) => d.added.length + d.removed.length + d.changed.length;
    const changes = ['parts', 'links', 'flows']
      .filter((k) => count(e.diff[k]))
      .map((k) => {
        const d = e.diff[k];
        return [
          d.added.length && `+${d.added.length}`,
          d.removed.length && `−${d.removed.length}`,
          d.changed.length && `~${d.changed.length}`,
        ]
          .filter(Boolean)
          .concat(k)
          .join(' ');
      });
    return h(
      'div',
      { class: 'timeline' },
      h('input', {
        type: 'range',
        min: 0,
        max: st.history.length - 1,
        value: st.historyIdx,
        'aria-label': 'map version',
        oninput: (ev) => {
          st.historyIdx = Number(ev.target.value);
          st.selected = null;
          st.flow = null;
          paint();
        },
      }),
      h(
        'div',
        { class: 'entry' },
        h('strong', null, e.subject),
        h('span', { class: 'dim' }, ` · ${e.date.slice(0, 10)} · ${e.sha.slice(0, 7)} · ${st.historyIdx + 1}/${st.history.length}`),
        h('div', { class: 'dim' }, changes.length ? changes.join(' · ') : 'no structural change'),
        e.decisions.length
          ? h(
              'ul',
              { class: 'decisions' },
              e.decisions.map((d) => h('li', null, d)),
            )
          : null,
        e.errors.length
          ? h(
              'ul',
              { class: 'note bad' },
              e.errors.map((x) => h('li', null, x)),
            )
          : null,
      ),
    );
  }

  function banners() {
    const v = st.view;
    const out = [];
    const errs = (title, list) =>
      list.length &&
      h(
        'div',
        { class: 'banner bad' },
        h('strong', null, title),
        h(
          'ul',
          null,
          list.map((x) => h('li', null, x)),
        ),
      );
    out.push(errs('architecture.json is invalid', v.errors));
    out.push(errs('architecture.proposed.json is invalid', v.proposedErrors));
    if (st.mode === 'current' && v.drift && (v.drift.unmapped.length || v.drift.emptyParts.length)) {
      out.push(
        h(
          'details',
          { class: 'banner warn' },
          h(
            'summary',
            null,
            `${GLYPH.warn} The map is out of date: ${v.drift.unmapped.length} files belong to no part, ${v.drift.emptyParts.length} parts match no files. Run /architecture or /map to update it.`,
          ),
          v.drift.emptyParts.length ? h('p', null, 'Empty parts: ', v.drift.emptyParts.join(', ')) : null,
          v.drift.unmapped.length
            ? h(
                'ul',
                { class: 'paths' },
                v.drift.unmapped.slice(0, FILE_CAP).map((f) => h('li', null, h('code', null, f))),
              )
            : null,
        ),
      );
    }
    if (st.mode === 'proposed') {
      out.push(
        h(
          'p',
          { class: 'legend' },
          h('span', { class: 'sw added' }),
          ' added ',
          h('span', { class: 'sw changed' }),
          ' changed ',
          h('span', { class: 'sw removed' }),
          ' removed',
        ),
      );
    }
    return out.filter(Boolean);
  }

  function paint() {
    if (disposed) return;
    const v = st.view;
    if (!v.map && !v.proposed && st.mode !== 'history') {
      body.replaceChildren(
        ...banners(),
        empty(
          v.errors.length
            ? 'Fix the map to see it.'
            : 'No architecture map yet. Run /map in this project to draft one; it appears here for review.',
        ),
      );
      return;
    }
    if (st.mode === 'current' && !v.map) st.mode = 'proposed';
    const { map, cls } = shown();
    body.replaceChildren(
      h('div', { class: 'archbar' }, toolbar(), timeline()),
      ...banners(),
      map
        ? h('div', { class: 'archgrid' }, h('div', { class: 'canvas' }, drawMap(map, cls)), panel(map))
        : empty('No valid map at this point.'),
    );
  }

  api(base).then(
    (v) => {
      st.view = v;
      paint();
    },
    (e) => body.replaceChildren(errorLine(e)),
  );

  return () => {
    disposed = true;
    stopFlow();
  };
}
