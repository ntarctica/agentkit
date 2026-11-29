import { connectEvents, h, live, onEvent } from './lib.js';
import { renderArchitecture } from './views/architecture.js';
import { renderEvals } from './views/evals.js';
import { renderProjects } from './views/projects.js';
import { renderRun } from './views/run.js';
import { renderTasks } from './views/tasks.js';

const view = document.getElementById('view');
const runState = document.getElementById('run-state');
let cleanup = null;

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  if (parts[0] === 'evals' && parts[1]) return { name: 'evals', render: (el) => renderRun(el, parts[1]) };
  if (parts[0] === 'evals') return { name: 'evals', render: renderEvals };
  if (parts[0] === 'tasks') return { name: 'tasks', render: renderTasks };
  if (parts[0] === 'projects' && parts[1] && parts[2] === 'architecture') {
    return { name: 'projects', render: (el) => renderArchitecture(el, parts[1]) };
  }
  return { name: 'projects', render: renderProjects };
}

function route() {
  if (typeof cleanup === 'function') cleanup();
  const { name, render } = parseRoute();
  for (const a of document.querySelectorAll('#nav a')) a.toggleAttribute('aria-current', a.dataset.route === name);
  // A fresh container per navigation: late async work from the previous view writes to a detached node.
  const el = h('div', { class: 'view' });
  view.replaceChildren(el);
  cleanup = render(el) ?? null;
}

function paintRunState() {
  runState.replaceChildren(
    live.busy
      ? h('a', { href: '#/evals', class: 'running' }, h('span', { class: 'pulse' }, '●'), ` eval running · ${live.records.length} records`)
      : h('span', { class: 'idle' }, 'idle'),
  );
}

if (!location.hash) location.replace('#/projects');
window.addEventListener('hashchange', route);
onEvent(paintRunState);
connectEvents();
paintRunState();
route();
