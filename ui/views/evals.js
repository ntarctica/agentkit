import { api, empty, errorLine, fmt, h, live, onEvent, passMark, table } from '../lib.js';

const TICKER_MAX = 60;

function runsTable(runs) {
  if (!runs.length) return empty('no runs');
  const sorted = [...runs].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return table(
    [
      'run',
      'started',
      { label: 'tasks × agents × configs × trials', attrs: { class: 'num' } },
      { label: 'n', attrs: { class: 'num' } },
      'state',
    ],
    sorted.map((m) => {
      const dims = [m.tasks.length, m.agents.length, m.configs.length, m.trials];
      const took = m.finishedAt ? new Date(m.finishedAt) - new Date(m.startedAt) : null;
      return h(
        'tr',
        null,
        h('td', { class: 'name' }, h('a', { href: `#/evals/${encodeURIComponent(m.runId)}` }, m.runId)),
        h('td', { class: 'num left' }, fmt.time(m.startedAt)),
        h('td', { class: 'num' }, dims.join(' × ')),
        h('td', { class: 'num' }, fmt.int(dims.reduce((a, b) => a * b, 1))),
        h(
          'td',
          null,
          m.finishedAt
            ? h('span', { class: 'badge muted' }, `finished · ${fmt.dur(took)}`)
            : h('span', { class: 'badge accent' }, '● running'),
        ),
      );
    }),
  );
}

function tickerRow(r) {
  return h(
    'li',
    null,
    passMark(r.pass),
    h('span', { class: 'grow' }, r.taskId),
    h('span', null, r.agent),
    h('span', { class: 'dim' }, r.config),
    h('span', { class: 'dim' }, `#${r.trial}`),
    h('span', { class: 'dur' }, fmt.dur(r.durationMs)),
    r.error && h('span', { class: 'err', title: r.error }, 'error'),
  );
}

export function renderEvals(root) {
  const runsBox = h('div', null, empty('loading'));
  const tickerHead = h('span', { class: 'dim' });
  const tickerList = h('ol', { class: 'ticker' });
  const tickerBox = h('section', null, h('h2', null, 'Live records ', tickerHead), tickerList);
  const formMsg = h('p', { class: 'note', hidden: true });
  const taskSelect = h('select', { multiple: true, size: 7, id: 'f-tasks' });
  const agents = h('textarea', {
    id: 'f-agents',
    rows: 4,
    spellcheck: 'false',
    placeholder: 'claude:claude-sonnet-5-5\ncodex:gpt-5.2-codex',
  });
  const configs = h('input', { id: 'f-configs', type: 'text', value: 'default', spellcheck: 'false' });
  const trials = h('input', { id: 'f-trials', type: 'number', min: 1, max: 1000, step: 1, value: 5 });
  const submit = h('button', { type: 'submit', class: 'primary' }, 'Start run');

  function say(text, bad) {
    formMsg.hidden = !text;
    formMsg.className = bad ? 'note bad' : 'note';
    formMsg.textContent = text ?? '';
  }

  function loadRuns() {
    api('/api/evals/runs').then(
      (runs) => runsBox.replaceChildren(runsTable(runs)),
      (e) => runsBox.replaceChildren(errorLine(e)),
    );
  }

  function paintTicker() {
    const n = live.records.length;
    const passes = live.records.filter((r) => r.pass).length;
    submit.disabled = live.busy;
    submit.textContent = live.busy ? 'Run in progress' : 'Start run';
    tickerHead.textContent = live.busy
      ? `${n} records · ${passes} pass · ${n - passes} fail`
      : n
        ? `last run: ${n} records · ${passes} pass`
        : '';
    if (!n) return tickerList.replaceChildren(h('li', { class: 'empty' }, live.busy ? 'waiting for first record' : 'no run in progress'));
    tickerList.replaceChildren(...live.records.slice(-TICKER_MAX).reverse().map(tickerRow));
  }

  async function start(e) {
    e.preventDefault();
    const body = {
      agents: agents.value
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean),
      configs: configs.value
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
      trials: Number(trials.value),
    };
    const picked = [...taskSelect.selectedOptions].map((o) => o.value);
    if (picked.length) body.taskIds = picked;
    if (!body.agents.length) return say('agents: at least one spec required', true);
    if (!body.configs.length) return say('configs: at least one required', true);
    if (!Number.isInteger(body.trials) || body.trials < 1) return say('trials: positive integer required', true);
    submit.disabled = true;
    try {
      await api('/api/evals/runs', { method: 'POST', body });
      say('run started');
      setTimeout(loadRuns, 500);
    } catch (err) {
      say(err.status === 409 ? 'busy: a run is already in progress' : err.message, true);
      submit.disabled = live.busy;
    }
  }

  root.append(
    h('div', { class: 'bar' }, h('h1', null, 'Evals')),
    h(
      'div',
      { class: 'split' },
      h('div', { class: 'stack' }, h('section', null, h('h2', null, 'Runs'), runsBox), tickerBox),
      h(
        'form',
        { class: 'panel form', onsubmit: start },
        h('h2', null, 'New run'),
        h('label', { for: 'f-agents' }, 'agents ', h('span', { class: 'dim' }, 'one spec per line')),
        agents,
        h('p', { class: 'hint' }, 'claude:<model> | codex:<model> | cmd:<shell template> | fake:pass|fail|flaky'),
        h(
          'div',
          { class: 'pair' },
          h('div', null, h('label', { for: 'f-configs' }, 'configs ', h('span', { class: 'dim' }, 'comma list')), configs),
          h('div', null, h('label', { for: 'f-trials' }, 'trials'), trials),
        ),
        h('label', { for: 'f-tasks' }, 'tasks ', h('span', { class: 'dim' }, 'none selected = all')),
        taskSelect,
        h('div', { class: 'row' }, submit, formMsg),
      ),
    ),
  );

  api('/api/evals/tasks').then(
    (tasks) =>
      taskSelect.replaceChildren(
        ...(tasks.length ? tasks.map((t) => h('option', { value: t.id }, t.id)) : [h('option', { disabled: true }, 'no tasks')]),
      ),
    () => taskSelect.replaceChildren(h('option', { disabled: true }, 'tasks unavailable')),
  );
  loadRuns();
  paintTicker();

  return onEvent((type, data) => {
    paintTicker();
    if (type === 'run-finished') {
      say(`run ${data.runId} finished`);
      loadRuns();
    }
    if (type === 'run-failed') {
      say(`run failed: ${data}`, true);
      loadRuns();
    }
  });
}
