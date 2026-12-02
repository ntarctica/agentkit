// Renders the collected tour data as one self-contained HTML page: inline CSS and JS, no network loads.

import type { TourData, TourPart } from './collect.ts';
import type { Layout } from './layout.ts';

// biome-ignore lint/suspicious/noExplicitAny: the data object is plain JSON assembled by collect()
type Any = any;
type Ev = { path: string; lines?: [number, number]; note?: string };

export const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const isHttp = (u: unknown): u is string => {
  if (typeof u !== 'string') return false;
  try {
    const p = new URL(u).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
};

// An anchor for http(s) URLs only; any other value is shown as escaped text.
const anchor = (url: unknown, inner: string): string => (isHttp(url) ? `<a href="${esc(url)}">${inner}</a>` : inner);

export function codeUrl(
  d: { repo?: { owner: string; name: string } | null; head?: string | null; [k: string]: unknown },
  path: string,
  lines?: [number, number],
): string | null {
  if (!d.repo || !d.head || path.startsWith('/') || path.split('/').includes('..')) return null;
  const anchor = lines ? `#L${lines[0]}-L${lines[1]}` : '';
  return `https://github.com/${d.repo.owner}/${d.repo.name}/blob/${d.head}/${path}${anchor}`;
}

function codeLink(d: TourData, e: Ev): string {
  const label = `${e.path}${e.lines ? `:${e.lines[0]}-${e.lines[1]}` : ''}`;
  const url = codeUrl(d, e.path, e.lines);
  const note = e.note ? ` <span class="muted">${esc(e.note)}</span>` : '';
  return `${anchor(url, `<code>${esc(label)}</code>`)}${note}`;
}

function diagram(d: TourData, lay: Layout, level: 'system' | 'parts', uid: string): string {
  const name = new Map<string, string>([
    ...d.parts.map((p: TourPart) => [p.id, p.name] as const),
    ...d.groups.map((g: Any) => [g.id, g.name] as const),
  ]);
  const kind = new Map(d.parts.map((p: TourPart) => [p.id, p.kind]));
  const change = new Map<string, string>([
    ...d.parts.filter((p: TourPart) => p.change).map((p: TourPart) => [p.id, p.change as string] as const),
    ...Object.entries(d.groupChanges as Record<string, string>),
    ...(['added', 'removed', 'changed'] as const).flatMap((k) =>
      ((d.diff?.links?.[k] as string[] | undefined) ?? []).map((id) => [id, k] as const),
    ),
  ]);
  const groupIds = new Set(d.groups.map((g: Any) => g.id));
  const pad = 8;
  const w = lay.width + pad * 2;
  const h = lay.height + pad * 2;
  const attrChange = (id: string) => (change.has(id) ? ` data-change="${change.get(id)}"` : '');
  const box = (b: { id: string; x: number; y: number; w: number; h: number }, isGroup: boolean): string => {
    const label = esc(name.get(b.id) ?? b.id);
    const tag = isGroup
      ? `<g data-group="${esc(b.id)}"${attrChange(b.id)} class="group">`
      : `<g data-part="${esc(b.id)}"${attrChange(b.id)} data-kind="${esc(kind.get(b.id) ?? '')}" class="part" tabindex="0" role="button">`;
    const ty = isGroup && level === 'parts' ? b.y + 18 : b.y + b.h / 2 + 5;
    const tx = isGroup && level === 'parts' ? b.x + 12 : b.x + b.w / 2;
    const anchor = isGroup && level === 'parts' ? 'start' : 'middle';
    return `${tag}<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8"/><text x="${tx}" y="${ty}" text-anchor="${anchor}">${label}</text></g>`;
  };
  const out: string[] = [];
  out.push(
    `<svg class="diagram" data-level="${level}" viewBox="${-pad} ${-pad} ${w} ${h}" width="${w}" role="img" aria-label="${esc(d.name)} ${level} diagram">`,
  );
  out.push(
    `<defs><marker id="arrow-${uid}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="arrowhead"/></marker></defs>`,
  );
  if (level === 'parts') for (const g of lay.groups) out.push(box(g, true));
  for (const l of lay.links) {
    if (l.points.length < 2) continue;
    const dd = `M${l.points.map(([x, y]) => `${x} ${y}`).join(' L')}`;
    const info = d.links.find((k: Any) => k.id === l.id) as Any;
    const c = info ? change.get(info.id) : undefined;
    const title = info ? `<title>${esc(`${info.kind}: ${info.summary}`)}</title>` : '';
    out.push(
      `<path data-link="${esc(l.id)}" d="${dd}" fill="none" marker-end="url(#arrow-${uid})" class="link"${c ? ` data-change="${c}"` : ''}>${title}</path>`,
    );
  }
  for (const b of lay.parts) out.push(box(b, level === 'system' && groupIds.has(b.id)));
  out.push('</svg>');
  return out.join('');
}

const list = (items: string[]): string => (items.length ? `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>` : '');

function prLink(d: TourData, n: number): string {
  const pr = (d.prs as Any[] | null)?.find((p) => p.number === n);
  return anchor(pr?.url, `#${n}`);
}

function refHtml(d: TourData, r: Any): string {
  if (r.evidence) return codeLink(d, r.evidence);
  if (r.pr !== undefined) return prLink(d, r.pr);
  if (r.hardProblem !== undefined) {
    const hp = (d.hardProblems as Any[]).find((p) => p.number === r.hardProblem);
    return `<a href="#hp-${r.hardProblem}">Hard problem ${r.hardProblem}${hp ? `: ${esc(hp.title)}` : ''}</a>`;
  }
  if (r.decision !== undefined) {
    const dec = (d.decisions as Any[]).find((x) => x.id === r.decision);
    return `<a href="#decision-${esc(r.decision)}">Decision: ${esc(dec?.title ?? r.decision)}</a>`;
  }
  if (r.source) return sourceHtml(r.source);
  return '';
}

const sourceHtml = (s: Any): string =>
  `${anchor(s.url, esc(s.title))} <span class="muted">(accessed ${esc(s.accessed)})</span>${s.claim ? ` ${esc(s.claim)}` : ''}`;

function storyHtml(d: TourData, s: Any): string {
  const arc = ['context', 'tension', 'options', 'decision', 'debate', 'outcome', 'open']
    .map((f) => `<dt>${f}</dt><dd>${esc(s.arc[f])}</dd>`)
    .join('');
  const beats = (s.beats as Any[])
    .map(
      (b, i) =>
        `<li class="beat" data-beat="${i}" data-highlight="${esc(b.highlight.join(' '))}"><p>${esc(b.text)}</p>${list(b.refs.map((r: Any) => refHtml(d, r)))}</li>`,
    )
    .join('');
  return `<article class="story" id="story-${esc(s.id)}"><h3>${esc(s.title)}</h3><p class="hook">${esc(s.hook)}</p>
<dl class="arc">${arc}</dl>
<div class="stage">${diagram(d, d.layout.parts, 'parts', `s-${s.id}`)}</div>
<div class="controls"><button type="button" data-step="-1">Previous</button><span class="pos"></span><button type="button" data-step="1">Next</button></div>
<ol class="beats">${beats}</ol></article>`;
}

function panelHtml(d: TourData, p: TourPart): string {
  const rel = (ids: string[], id: string) => ids.includes(id);
  const decisions = (d.decisions as Any[]).filter(
    (x) =>
      rel(x.refs, p.id) || x.refs.some((r: string) => (d.links as Any[]).some((l) => l.id === r && (l.from === p.id || l.to === p.id))),
  );
  const hps = (d.hardProblems as Any[]).filter((h) => h.parts.includes(p.id));
  const prs = ((d.prs as Any[] | null) ?? []).filter((r) => r.parts.includes(p.id));
  const debates = (d.debates as Any[]).filter((x) => x.parts.includes(p.id));
  const sec = (title: string, body: string) => (body ? `<h4>${title}</h4>${body}` : '');
  const risk =
    p.risk === 'high' ? 'PRs touching this need a human approval.' : 'PRs touching this can merge on their own when checks pass.';
  return `<div class="panel" id="panel-${esc(p.id)}" hidden>
<h3>${esc(p.name)} <span class="tag">${esc(p.kind)}</span></h3><p>${esc(p.summary)}</p>
${p.tech ? `<p class="muted">Tech: ${esc(p.tech)}</p>` : ''}
${sec('Code paths', list(p.paths.map((x) => `<code>${esc(x)}</code>`)))}
${sec('Entry files', list(p.entry.map((e) => codeLink(d, e))))}
${sec('Evidence', list(p.evidence.map((e) => codeLink(d, e))))}
${sec('Decisions', list(decisions.map((x) => `<a href="#decision-${esc(x.id)}">${esc(x.title)}</a>`)))}
${sec('Hard problems', list(hps.map((h) => `<a href="#hp-${h.number}">${h.number}. ${esc(h.title)}</a>`)))}
${sec('Pull requests', list(prs.map((r) => `${prLink(d, r.number)} ${esc(r.title)}`)))}
${sec('Review debates', list(debates.map((x) => `${prLink(d, x.pr)} ${esc(x.severity)}: ${esc(x.claim)} <span class="muted">${esc(x.outcome)}</span>`)))}
${sec('Tests', list(p.testFiles.map((f) => codeLink(d, { path: f }))))}
<p class="risk risk-${p.risk}">${risk}</p></div>`;
}

function system(d: TourData): string {
  const g = (d.groups as Any[]).map((x) => `<li><strong>${esc(x.name)}</strong> ${esc(x.summary)}</li>`);
  return `<section id="system"><h2>${esc(d.name)}</h2><p class="pitch">${esc(d.summary)}</p>
<div class="stage">${diagram(d, d.layout.system, 'system', 'sys')}</div>${list(g)}</section>`;
}

function stories(d: TourData): string {
  if (!d.stories.length) return '';
  return `<section id="stories"><h2>Stories</h2><p class="muted">Step through each story with the buttons or the arrow keys; the diagram highlights what the step is about.</p>${(d.stories as Any[]).map((s) => storyHtml(d, s)).join('')}</section>`;
}

function flows(d: TourData): string {
  if (!d.flows.length) return '';
  const links = new Map((d.links as Any[]).map((l) => [l.id, l]));
  const name = new Map((d.parts as TourPart[]).map((p) => [p.id, p.name]));
  const body = (d.flows as Any[])
    .map((f) => {
      const steps = (f.steps as Any[]).map((s) => {
        const l = links.get(s.ref);
        const path = l ? `${esc(name.get(l.from) ?? l.from)} to ${esc(name.get(l.to) ?? l.to)}: ` : '';
        return `${path}${esc(s.note ?? l?.summary ?? '')}`;
      });
      return `<h3>${esc(f.name)}</h3><ol>${steps.map((s) => `<li>${s}</li>`).join('')}</ol>`;
    })
    .join('');
  return `<section id="flows"><h3 class="sub">Flows</h3>${body}</section>`;
}

function decisions(d: TourData): string {
  if (!d.decisions.length) return '';
  const body = (d.decisions as Any[])
    .map(
      (x) => `<article class="card" id="decision-${esc(x.id)}"><h4>${esc(x.title)}</h4><p><strong>Chose:</strong> ${esc(x.chose)}</p>
${x.alternatives.length ? `<p><strong>Not chosen</strong></p>${list(x.alternatives.map((a: Any) => `${esc(a.option)}: ${esc(a.whyNot)}`))}` : ''}
${x.tradeoffs.length ? `<p><strong>Tradeoffs</strong></p>${list(x.tradeoffs.map(esc))}` : ''}
<p><strong>Evidence</strong></p>${list(x.evidence.map((e: Ev) => codeLink(d, e)))}
${x.sources?.length ? `<p><strong>Sources</strong></p>${list(x.sources.map(sourceHtml))}` : ''}
<p class="muted">Touches: ${x.refs.map((r: string) => `<code>${esc(r)}</code>`).join(' ')}</p></article>`,
    )
    .join('');
  return `<section id="decisions"><h3 class="sub">Decisions</h3>${body}</section>`;
}

function hardProblems(d: TourData): string {
  if (!d.hardProblems.length && !d.narratives.length) return '';
  const field = (label: string, v?: string) => (v ? `<p><strong>${label}:</strong> ${esc(v)}</p>` : '');
  const problems = (d.hardProblems as Any[])
    .map(
      (h) => `<article class="card" id="hp-${h.number}"><h4>${h.number}. ${esc(h.title)} <span class="tag">${esc(h.status)}</span></h4>
${field('Problem', h.problem)}${field('Approach', h.approach)}${field('Solution', h.solution)}${field('Tradeoff', h.tradeoff)}
${h.prs.length ? `<p>PRs: ${h.prs.map((n: number) => prLink(d, n)).join(', ')}</p>` : ''}
${h.parts.length ? `<p class="muted">Parts: ${h.parts.map((x: string) => `<code>${esc(x)}</code>`).join(' ')}</p>` : ''}</article>`,
    )
    .join('');
  const narr = (d.narratives as Any[])
    .map((n) => `<article class="card"><h4>${esc(n.title)}</h4><div class="prose">${esc(n.body)}</div></article>`)
    .join('');
  return `<section id="hard-problems"><h3 class="sub">Hard problems</h3>${problems}${narr}</section>`;
}

function debates(d: TourData): string {
  if (!d.debates.length) return '';
  const rows = (d.debates as Any[])
    .map(
      (x) =>
        `<tr><td>${prLink(d, x.pr)}</td><td>${esc(x.severity)}</td><td>${esc(x.claim)}<br><code>${esc(x.file)}</code></td><td>${esc(x.outcome)}</td><td>${x.parts.map(esc).join(', ')}</td></tr>`,
    )
    .join('');
  return `<section id="debates"><h3 class="sub">Review debates</h3><table><thead><tr><th>PR</th><th>Severity</th><th>Finding</th><th>Outcome</th><th>Parts</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

function historySection(d: TourData): string {
  if (!d.history.length) return '';
  const rows = (d.history as Any[])
    .map((h) => {
      const df = h.diff;
      const n = (k: string) => df.parts[k].length + df.links[k].length;
      const counts = `+${n('added')} -${n('removed')} ~${n('changed')}`;
      return `<li><span class="muted">${esc(String(h.date).slice(0, 10))}</span> ${esc(h.subject)} <span class="muted">(${counts})</span>${h.decisions.length ? list(h.decisions.map(esc)) : ''}</li>`;
    })
    .join('');
  return `<section id="history"><h3 class="sub">How the map changed</h3><ul class="timeline">${rows}</ul></section>`;
}

function reference(d: TourData): string {
  const note =
    d.prs === null
      ? `<p class="note">Pull requests were not available (${esc(d.prsNote)}), so the pull request and review sections are left out.</p>`
      : '';
  const list3 = (set: Any) =>
    ['added', 'removed', 'changed']
      .map((k) => `${k[0].toUpperCase()}${k.slice(1)}: ${esc((set[k] as string[]).join(', ') || 'none')}.`)
      .join(' ');
  const none =
    d.diff && ['parts', 'links'].every((s) => ['added', 'removed', 'changed'].every((k) => (d.diff[s][k] as string[]).length === 0));
  const diffNote = d.diff
    ? `<p class="note">Proposed map. ${none ? 'No changes.' : `Parts. ${list3(d.diff.parts)} Links. ${list3(d.diff.links)}`}</p>`
    : '';
  const panels = (d.parts as TourPart[]).map((p) => panelHtml(d, p)).join('');
  return `<section id="reference"><h2>Reference</h2>${note}${diffNote}
<section id="parts"><h3 class="sub">Parts</h3><p class="muted">Select a part for its code, evidence, decisions and risk.</p>
<div class="stage">${diagram(d, d.layout.parts, 'parts', 'ref')}</div><div id="panels">${panels}</div></section>
${flows(d)}${decisions(d)}${hardProblems(d)}${debates(d)}${historySection(d)}</section>`;
}

function shipping(d: TourData): string {
  const h = d.harness;
  const verbs = (h.verbs as Any[])
    .map(
      (v) =>
        `<tr><td><code>verbs/${esc(v.name)}</code></td><td>${esc(v.contract)}${v.stub ? ' <span class="tag">stub</span>' : ''}</td></tr>`,
    )
    .join('');
  const steps = (h.workflow as Any[]).map((s) => `<li><strong>${esc(s.name)}</strong> ${esc(s.summary)}</li>`).join('');
  const impl = (h.implementers as Any[])
    .map((i) => `<li><strong>${esc(i.name)}</strong> <span class="tag">${esc(i.model)}</span> ${esc(i.description)}</li>`)
    .join('');
  return `<section id="shipping"><h2>Shipping a change</h2>
<p>Every change reaches main through a pull request. Work follows these steps, and the verbs below are the gates.</p>
<ol>${steps}</ol>
<h3 class="sub">Verbs</h3><table><thead><tr><th>Verb</th><th>Contract</th></tr></thead><tbody>${verbs}</tbody></table>
${impl ? `<h3 class="sub">Implementers</h3><ul>${impl}</ul>` : ''}
<h3 class="sub">Risk</h3>
<p>A pull request is high risk when it touches a file matching these patterns, or has more than ${esc(h.risk.maxLowLines)} changed lines or ${esc(h.risk.maxLowFiles)} files. High risk waits for a human approval; low risk merges itself when checks pass.</p>
${list((h.risk.high as string[]).map((x) => `<code>${esc(x)}</code>`))}
<h3 class="sub">Protected paths</h3><p>These wait for a person even when yolo mode is on.</p>
${list((h.protected as string[]).map((x) => `<code>${esc(x)}</code>`))}</section>`;
}

const CSS = `
:root{--bg:#fff;--fg:#1c1f24;--muted:#5f6670;--line:#d5d9df;--card:#f5f7fa;--accent:#2b6cb0;--hl:#f6c343;--add:#2f855a;--rem:#c53030;--chg:#b7791f}
@media (prefers-color-scheme:dark){:root{--bg:#14171b;--fg:#e6e8eb;--muted:#9aa3ad;--line:#2f353c;--card:#1c2127;--accent:#7fb2ee;--hl:#d9a920;--add:#5fc08a;--rem:#f08080;--chg:#e0b050}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1000px;margin:0 auto;padding:24px 20px 120px}
h2{font-size:1.6rem;margin:2.5rem 0 .5rem}h3{margin:1.5rem 0 .4rem}h3.sub{border-bottom:1px solid var(--line);padding-bottom:.2rem}h4{margin:.8rem 0 .3rem}
a{color:var(--accent)}code{font:.85em ui-monospace,Menlo,Consolas,monospace;background:var(--card);padding:0 .25em;border-radius:4px}
.muted{color:var(--muted)}.pitch{font-size:1.15rem}.hook{font-size:1.05rem;font-style:normal;color:var(--muted)}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:.6rem 1rem;margin:.8rem 0}
.tag{font-size:.75rem;border:1px solid var(--line);border-radius:999px;padding:0 .5em;color:var(--muted);font-weight:normal}
.note{border-left:4px solid var(--chg);background:var(--card);padding:.5rem .8rem}
.stage{overflow:auto;border:1px solid var(--line);border-radius:8px;padding:8px;margin:.8rem 0}
svg.diagram{max-width:none;height:auto}
svg text{fill:var(--fg);font:13px system-ui,sans-serif;pointer-events:none}
.part rect{fill:var(--card);stroke:var(--accent);stroke-width:1.5}.part{cursor:pointer}
.part[data-kind=external] rect{stroke-dasharray:5 3}.part[data-kind=human] rect{rx:24}.part[data-kind=store] rect{stroke:var(--chg)}
.group rect{fill:none;stroke:var(--line);stroke-width:1.5;stroke-dasharray:2 3}
.link{stroke:var(--muted);stroke-width:1.5}.arrowhead{fill:var(--muted)}
.dim{opacity:.18}.hl rect{stroke:var(--hl);stroke-width:3}.link.hl{stroke:var(--hl);stroke-width:3}
[data-change=added] rect,path[data-change=added]{stroke:var(--add);stroke-width:3}
[data-change=removed] rect,path[data-change=removed]{stroke:var(--rem);stroke-width:3;stroke-dasharray:4 3}
[data-change=changed] rect,path[data-change=changed]{stroke:var(--chg);stroke-width:3}
dl.arc{display:grid;grid-template-columns:8rem 1fr;gap:.2rem 1rem}dl.arc dt{font-weight:600;text-transform:capitalize;color:var(--muted)}dl.arc dd{margin:0}
.controls{display:flex;gap:1rem;align-items:center}button{font:inherit;padding:.3rem .9rem;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:6px;cursor:pointer}
.beats{padding-left:1.2rem}.beat{opacity:.55;margin:.6rem 0}.beat.active{opacity:1;border-left:4px solid var(--hl);padding-left:.8rem}.beat p{margin:.2rem 0}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid var(--line);padding:.35rem .5rem;text-align:left;vertical-align:top}
.prose{white-space:pre-wrap}.risk-high{color:var(--rem);font-weight:600}
#panel{position:fixed;right:16px;bottom:16px;width:min(420px,calc(100vw - 32px));max-height:70vh;overflow:auto;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:0 1rem 1rem;box-shadow:0 6px 24px rgba(0,0,0,.25)}
#panel[hidden]{display:none}#panel .close{float:right;margin-top:.6rem}
#panels{display:none}
`;

const JS = `
(function(){
var data=JSON.parse(document.getElementById('tour-data').textContent);
var svgs=[].slice.call(document.querySelectorAll('svg.diagram'));
function highlight(ids){
  svgs.forEach(function(s){
    [].forEach.call(s.querySelectorAll('[data-part],[data-link]'),function(el){
      var id=el.getAttribute('data-part')||el.getAttribute('data-link');
      el.classList.toggle('dim',ids.length>0&&ids.indexOf(id)<0);
      el.classList.toggle('hl',ids.length>0&&ids.indexOf(id)>=0);
    });
  });
}
var stories=[].slice.call(document.querySelectorAll('.story')),cur=stories[0]||null;
function show(story,i){
  var beats=[].slice.call(story.querySelectorAll('.beat'));
  if(!beats.length)return;
  i=Math.max(0,Math.min(beats.length-1,i));story._i=i;
  beats.forEach(function(b,k){b.classList.toggle('active',k===i)});
  story.querySelector('.pos').textContent=(i+1)+' / '+beats.length;
  highlight((beats[i].getAttribute('data-highlight')||'').split(' ').filter(Boolean));
  cur=story;
}
stories.forEach(function(s){
  s._i=-1;
  [].forEach.call(s.querySelectorAll('button[data-step]'),function(b){
    b.addEventListener('click',function(){show(s,s._i<0?0:s._i+Number(b.getAttribute('data-step')))});
  });
  [].forEach.call(s.querySelectorAll('.beat'),function(b,k){b.addEventListener('click',function(){show(s,k)})});
  s.addEventListener('mouseenter',function(){cur=s});
});
document.addEventListener('keydown',function(e){
  if(!cur||e.target.closest&&e.target.closest('input,textarea'))return;
  if(e.key==='ArrowRight')show(cur,(cur._i<0?-1:cur._i)+1);
  else if(e.key==='ArrowLeft')show(cur,(cur._i<0?0:cur._i)-1);
  else if(e.key==='Escape')closePanel();
});
var panel=document.getElementById('panel');
function closePanel(){panel.hidden=true}
function open(id){
  var src=document.getElementById('panel-'+id);
  if(!src)return;
  panel.innerHTML='<button type="button" class="close">Close</button>'+src.innerHTML;
  panel.hidden=false;
  panel.querySelector('.close').addEventListener('click',closePanel);
}
svgs.forEach(function(s){
  [].forEach.call(s.querySelectorAll('[data-part]'),function(g){
    g.addEventListener('click',function(){open(g.getAttribute('data-part'))});
    g.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();open(g.getAttribute('data-part'))}});
  });
});
if(cur)show(cur,0);
void data;
})();
`;

export function render(d: TourData): string {
  const json = JSON.stringify(d).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(d.name)} tour</title><style>${CSS}</style></head>
<body><main>
${system(d)}
${stories(d)}
${reference(d)}
${shipping(d)}
</main><aside id="panel" hidden aria-live="polite"></aside>
<script type="application/json" id="tour-data">${json}</script>
<script>${JS}</script>
</body></html>
`;
}
