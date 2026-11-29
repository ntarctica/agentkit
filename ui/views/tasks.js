import { api, empty, errorLine, fmt, h, table } from '../lib.js';

export function renderTasks(root) {
  const body = h('div', null, empty('loading'));
  root.append(h('div', { class: 'bar' }, h('h1', null, 'Tasks')), body);
  api('/api/evals/tasks').then(
    (tasks) => {
      if (!tasks.length) return body.replaceChildren(empty('no tasks; add one with `agentkit eval mine <repo> <commit> --grader <cmd>`'));
      body.replaceChildren(
        table(
          ['id', 'source', { label: 'grader files', attrs: { class: 'num' } }, { label: 'timeout', attrs: { class: 'num' } }, 'prompt'],
          tasks.map((t) =>
            h(
              'tr',
              null,
              h('td', { class: 'name' }, t.id),
              h('td', { class: 'num left' }, t.meta?.source ?? ''),
              h('td', { class: 'num', title: t.graderFiles.join('\n') }, t.graderFiles.length),
              h('td', { class: 'num' }, fmt.dur(t.timeoutSec * 1000)),
              h('td', { class: 'clip', title: t.prompt }, t.prompt.split('\n').find((l) => l.trim()) ?? ''),
            ),
          ),
        ),
        h('p', { class: 'foot' }, `${tasks.length} tasks`),
      );
    },
    (e) => body.replaceChildren(errorLine(e)),
  );
}
