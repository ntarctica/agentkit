import { axis, interval, symmetricDomain } from '../charts.js';
import { api, empty, errorLine, fmt, GLYPH, h, onEvent, passMark, table } from '../lib.js';

// Dependency columns read CellStats.depsAddedMean, unlistedRate, nonexistentRate, guardDenialRate (absent on older runs).

const PLOT_W = 260;
const UNIT = { domain: [0, 1], ticks: [0, 0.25, 0.5, 0.75, 1] };
const RECORD_CAP = 500;
const num = (label) => ({ label, attrs: { class: 'num' } });
const plotHead = (label, spec, format) =>
  h('th', { class: 'plotcol' }, h('div', { class: 'plothead' }, h('span', null, label), axis({ ...spec, width: PLOT_W, format })));

function cellsTable(report) {
  if (!report.cells.length) return empty('no records yet');
  const k = report.cells[0].k;
  return table(
    [
      'agent',
      'config',
      num('tasks'),
      num('n'),
      num('pass'),
      num('rate'),
      plotHead('95% CI, task bootstrap', UNIT, (t) => String(t)),
      num('task CI'),
      num('Wilson'),
      num(`pass^${k}`),
      num('$/success'),
      num('median'),
      num('deps+'),
      num('unlisted'),
      num('nonexistent'),
      num('denied'),
    ],
    report.cells.map((c) => {
      const [lo, hi] = c.taskCi95;
      const [wlo, whi] = c.wilson95;
      return h(
        'tr',
        null,
        h('td', { class: 'name clip', title: c.agent }, c.agent),
        h('td', { class: 'num left' }, c.config),
        h('td', { class: 'num' }, c.tasks),
        h('td', { class: 'num' }, c.n),
        h('td', { class: 'num' }, `${c.passes}/${c.n}`),
        h('td', { class: 'num strong' }, fmt.rate(c.passRate)),
        h(
          'td',
          { class: 'plotcol' },
          interval({
            ...UNIT,
            width: PLOT_W,
            lo,
            hi,
            point: c.passAt1,
            label: `${c.agent} / ${c.config}: ${fmt.rate(c.passRate)} [${fmt.rate(lo)}, ${fmt.rate(hi)}]`,
          }),
        ),
        h('td', { class: 'num dim' }, `${fmt.rate(lo)}–${fmt.rate(hi)}`),
        h('td', { class: 'num dim' }, `${fmt.rate(wlo)}–${fmt.rate(whi)}`),
        h('td', { class: 'num' }, fmt.rate(c.passHatK)),
        h('td', { class: 'num' }, fmt.usd(c.costPerSuccess)),
        h('td', { class: 'num' }, fmt.dur(c.medianDurationMs)),
        h(
          'td',
          { class: 'num', title: 'mean dependencies added per trial' },
          Number.isFinite(c.depsAddedMean) ? c.depsAddedMean.toFixed(2) : GLYPH.none,
        ),
        h('td', { class: 'num', title: 'share of trials adding a dependency outside the allowlist' }, fmt.pct(c.unlistedRate)),
        h('td', { class: 'num', title: 'share of trials requesting a package that does not exist' }, fmt.pct(c.nonexistentRate)),
        h('td', { class: 'num', title: 'share of trials where the dependency guard denied an action' }, fmt.pct(c.guardDenialRate)),
      );
    }),
  );
}

function comparisonsTable(report) {
  if (!report.comparisons.length) return empty('no comparisons; needs at least two cells with shared tasks');
  const spec = symmetricDomain(report.comparisons.flatMap((c) => c.ci95));
  const side = (x) => [h('span', null, x.agent), h('span', { class: 'dim' }, ` / ${x.config}`)];
  return table(
    [
      'A',
      'B',
      num('paired tasks'),
      num('mean diff (A − B)'),
      plotHead('bootstrap 95%', spec, (t) => (t === 0 ? '0' : fmt.signed(t).replace(/0+$/, '').replace(/\.$/, ''))),
      num('interval'),
      'sig',
    ],
    report.comparisons.map((c) => {
      const [lo, hi] = c.ci95;
      return h(
        'tr',
        null,
        h('td', { class: 'name clip', title: `${c.a.agent} / ${c.a.config}` }, side(c.a)),
        h('td', { class: 'name clip', title: `${c.b.agent} / ${c.b.config}` }, side(c.b)),
        h('td', { class: 'num' }, c.pairedTasks),
        h('td', { class: 'num strong' }, fmt.signed(c.meanDiff)),
        h(
          'td',
          { class: 'plotcol' },
          interval({
            ...spec,
            reference: 0,
            width: PLOT_W,
            lo,
            hi,
            point: c.meanDiff,
            tone: c.significant ? '' : 'ns',
            label: `${fmt.signed(c.meanDiff)} [${fmt.signed(lo)}, ${fmt.signed(hi)}]${c.significant ? ' significant' : ' not significant'}`,
          }),
        ),
        h('td', { class: 'num dim' }, `${fmt.signed(lo)} to ${fmt.signed(hi)}`),
        h(
          'td',
          null,
          c.significant
            ? h('span', { class: 'badge accent', title: 'interval excludes 0' }, '∗ sig')
            : h('span', { class: 'badge muted', title: 'interval includes 0' }, 'ns'),
        ),
      );
    }),
  );
}

function heatmap(meta, records, report) {
  if (!records.length) return empty('no records yet');
  const cols = report.cells.map((c) => ({ agent: c.agent, config: c.config }));
  const key = (t, a, c) => `${t}\u0000${a}\u0000${c}`;
  const acc = new Map();
  for (const r of records) {
    const e = acc.get(key(r.taskId, r.agent, r.config)) ?? { c: 0, n: 0 };
    e.n += 1;
    if (r.pass) e.c += 1;
    acc.set(key(r.taskId, r.agent, r.config), e);
  }
  const tasks = meta.tasks?.length ? meta.tasks : [...new Set(records.map((r) => r.taskId))];
  return [
    table(
      [
        'task',
        ...cols.map((c) =>
          h('th', { class: 'heatcol' }, h('div', { class: 'clip', title: c.agent }, c.agent), h('div', { class: 'dim' }, c.config)),
        ),
      ],
      tasks.map((t) =>
        h(
          'tr',
          null,
          h('td', { class: 'name' }, t),
          cols.map((c) => {
            const e = acc.get(key(t, c.agent, c.config));
            if (!e) return h('td', { class: 'heat none', title: 'no trials' }, GLYPH.none);
            const rate = e.c / e.n;
            return h(
              'td',
              {
                class: rate > 0.7 ? 'heat hi' : 'heat',
                style: { '--r': rate.toFixed(3) },
                title: `${t}\n${c.agent} / ${c.config}\n${e.c}/${e.n} = ${fmt.pct(rate)}`,
              },
              `${e.c}/${e.n}`,
            );
          }),
        ),
      ),
      { class: 'heatmap' },
    ),
    h(
      'div',
      { class: 'ramp', 'aria-hidden': 'true' },
      h('span', null, 'pass rate 0'),
      ...[0, 0.25, 0.5, 0.75, 1].map((r) => h('i', { style: { '--r': String(r) } })),
      h('span', null, '1'),
    ),
  ];
}

function transcriptLine(text, i) {
  const idx = h('span', { class: 'ln' }, String(i + 1));
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return h('div', { class: 'tline plain' }, idx, h('pre', null, text));
  }
  if (obj === null || typeof obj !== 'object') return h('div', { class: 'tline plain' }, idx, h('pre', null, text));
  const kind = obj.type ?? obj.role ?? obj.event ?? (Array.isArray(obj) ? 'array' : 'object');
  const pre = h('pre');
  // Pretty-print on first open only; transcripts can run to thousands of lines.
  const fill = (e) => {
    if (e.target.open && !pre.textContent) pre.textContent = JSON.stringify(obj, null, 2);
  };
  return h(
    'details',
    { class: 'tline', ontoggle: fill },
    h(
      'summary',
      null,
      idx,
      h('span', { class: 'kind' }, String(kind)),
      h('span', { class: 'preview' }, text.length > 160 ? `${text.slice(0, 160)}…` : text),
    ),
    pre,
  );
}

export function renderRun(root, runId) {
  const state = { k: 3, data: null, filter: { task: '', agent: '', config: '', pass: '' }, selected: null };
  const base = `/api/evals/runs/${encodeURIComponent(runId)}`;
  const metaBox = h('div', { class: 'meta' });
  const cellsBox = h('div', null, empty('loading'));
  const compBox = h('div');
  const heatBox = h('div');
  const recBox = h('div');
  const filterBox = h('div', { class: 'filters' });
  const drawer = h('aside', { class: 'drawer', hidden: true, 'aria-label': 'transcript' });
  const kButtons = h('div', { class: 'seg', role: 'group', 'aria-label': 'k for pass^k' });

  function paintK() {
    kButtons.replaceChildren(
      h('span', { class: 'dim' }, 'k'),
      ...[1, 2, 3, 4, 5].map((k) =>
        h(
          'button',
          {
            'aria-pressed': String(state.k === k),
            onclick: () => {
              state.k = k;
              paintK();
              load(true);
            },
          },
          k,
        ),
      ),
    );
  }

  function recordKey(r) {
    return `${r.taskId}|${r.agent}|${r.config}|${r.trial}`;
  }

  async function openTranscript(r) {
    state.selected = recordKey(r);
    paintRecords();
    const bodyEl = h('div', { class: 'tbody' }, empty('loading'));
    const close = () => {
      state.selected = null;
      drawer.hidden = true;
      paintRecords();
    };
    drawer.hidden = false;
    drawer.replaceChildren(
      h(
        'header',
        null,
        h(
          'div',
          null,
          passMark(r.pass),
          h('strong', null, ` ${r.taskId}`),
          h('span', { class: 'dim' }, ` #${r.trial}`),
          h('div', { class: 'dim' }, `${r.agent} / ${r.config} · ${r.transcriptPath}`),
        ),
        h('button', { class: 'ghost', 'aria-label': 'close transcript', onclick: close }, '✕'),
      ),
      h('p', { class: 'note bad', hidden: !r.error }, r.error ?? ''),
      bodyEl,
    );
    try {
      const text = await api(`${base}/transcript?path=${encodeURIComponent(r.transcriptPath)}`, { text: true });
      if (state.selected !== recordKey(r)) return;
      const lines = text.split('\n').filter((l) => l.trim());
      bodyEl.replaceChildren(...(lines.length ? lines.map(transcriptLine) : [empty('transcript is empty')]));
    } catch (e) {
      bodyEl.replaceChildren(errorLine(e));
    }
  }

  function paintFilters() {
    const { records } = state.data;
    const uniq = (f) => [...new Set(records.map(f))].sort();
    const sel = (name, label, values) =>
      h(
        'label',
        null,
        `${label} `,
        h(
          'select',
          {
            onchange: (e) => {
              state.filter[name] = e.target.value;
              paintRecords();
            },
          },
          h('option', { value: '' }, 'all'),
          values.map((v) => h('option', { value: v, selected: state.filter[name] === v }, v)),
        ),
      );
    filterBox.replaceChildren(
      sel(
        'task',
        'task',
        uniq((r) => r.taskId),
      ),
      sel(
        'agent',
        'agent',
        uniq((r) => r.agent),
      ),
      sel(
        'config',
        'config',
        uniq((r) => r.config),
      ),
      sel('pass', 'result', ['pass', 'fail']),
    );
  }

  function paintRecords() {
    const f = state.filter;
    const rows = state.data.records.filter(
      (r) =>
        (!f.task || r.taskId === f.task) &&
        (!f.agent || r.agent === f.agent) &&
        (!f.config || r.config === f.config) &&
        (!f.pass || r.pass === (f.pass === 'pass')),
    );
    if (!rows.length) return recBox.replaceChildren(empty(state.data.records.length ? 'no records match the filters' : 'no records yet'));
    const shown = rows.slice(0, RECORD_CAP);
    recBox.replaceChildren(
      table(
        [
          '',
          'task',
          'agent',
          'config',
          num('trial'),
          num('duration'),
          num('turns'),
          num('tokens in'),
          num('tokens out'),
          num('cost'),
          num('diff files'),
          num('diff lines'),
          num('out of scope'),
          num('exit g/a'),
          'error',
        ],
        shown.map((r) =>
          h(
            'tr',
            {
              class: state.selected === recordKey(r) ? 'click selected' : 'click',
              tabindex: 0,
              onclick: () => openTranscript(r),
              onkeydown: (e) => e.key === 'Enter' && openTranscript(r),
            },
            h('td', { class: 'tight' }, passMark(r.pass)),
            h('td', { class: 'name' }, r.taskId),
            h('td', { class: 'num left clip', title: r.agent }, r.agent),
            h('td', { class: 'num left' }, r.config),
            h('td', { class: 'num' }, r.trial),
            h('td', { class: 'num' }, fmt.dur(r.durationMs)),
            h('td', { class: 'num' }, fmt.int(r.turns)),
            h('td', { class: 'num' }, fmt.int(r.inputTokens)),
            h('td', { class: 'num' }, fmt.int(r.outputTokens)),
            h('td', { class: 'num' }, fmt.usd(r.costUsd)),
            h('td', { class: 'num' }, r.diffFiles),
            h('td', { class: 'num' }, r.diffLines),
            h('td', { class: r.outOfScopeFiles ? 'num warn' : 'num' }, r.outOfScopeFiles),
            h('td', { class: 'num' }, `${r.graderExit ?? GLYPH.none}/${r.agentExit ?? GLYPH.none}`),
            h('td', { class: 'clip err', title: r.error ?? '' }, r.error ?? ''),
          ),
        ),
        { class: 'records' },
      ),
      h(
        'p',
        { class: 'foot' },
        rows.length > shown.length
          ? `showing ${shown.length} of ${rows.length} records; narrow the filters`
          : `${rows.length} of ${state.data.records.length} records`,
      ),
    );
  }

  function paintMeta() {
    const { meta, records } = state.data;
    const dims = [meta.tasks.length, meta.agents.length, meta.configs.length, meta.trials];
    const total = dims.reduce((a, b) => a * b, 1);
    const passes = records.filter((r) => r.pass).length;
    const item = (k, v) => h('div', null, h('dt', null, k), h('dd', null, v));
    metaBox.replaceChildren(
      h(
        'dl',
        null,
        item('started', fmt.time(meta.startedAt)),
        item('state', meta.finishedAt ? `finished · ${fmt.dur(new Date(meta.finishedAt) - new Date(meta.startedAt))}` : 'running'),
        item('tasks × agents × configs × trials', dims.join(' × ')),
        item('records', `${fmt.int(records.length)} / ${fmt.int(total)}`),
        item('pass', records.length ? `${passes}/${records.length} · ${fmt.pct(passes / records.length)}` : GLYPH.none),
      ),
    );
  }

  async function load(reportOnly) {
    try {
      state.data = await api(`${base}?k=${state.k}`);
    } catch (e) {
      cellsBox.replaceChildren(errorLine(e));
      return;
    }
    cellsBox.replaceChildren(cellsTable(state.data.report));
    if (reportOnly) return;
    paintMeta();
    compBox.replaceChildren(comparisonsTable(state.data.report));
    heatBox.replaceChildren(...[heatmap(state.data.meta, state.data.records, state.data.report)].flat());
    paintFilters();
    paintRecords();
  }

  root.append(
    h('div', { class: 'bar' }, h('h1', null, h('a', { href: '#/evals' }, 'Evals'), ' / ', h('span', { class: 'mono' }, runId))),
    metaBox,
    h('section', null, h('div', { class: 'bar sub' }, h('h2', null, 'Cells'), kButtons), cellsBox),
    h('section', null, h('h2', null, 'Comparisons'), compBox),
    h('section', null, h('h2', null, 'Per-task pass rate'), heatBox),
    h('section', null, h('div', { class: 'bar sub' }, h('h2', null, 'Records'), filterBox), recBox),
    drawer,
  );
  paintK();
  load(false);

  let reload = null;
  const off = onEvent((type, data) => {
    const mine = (type === 'record' && data.runId === runId) || (type === 'run-finished' && data.runId === runId);
    if (!mine || reload) return;
    reload = setTimeout(
      () => {
        reload = null;
        load(false);
      },
      type === 'record' ? 2000 : 0,
    );
  });
  return () => {
    off();
    clearTimeout(reload);
  };
}
