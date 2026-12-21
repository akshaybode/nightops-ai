import { createHash } from 'node:crypto';
import type { Briefing } from './report.ts';

const entities: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value: string | number | null) => value === null ? '—' :
  String(value).replace(/[&<>"']/g, ch => entities[ch] ?? ch);
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const precise = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
const date = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
});
function time(value: string | null, format: 'full' | 'header' | 'clock' | 'pass' = 'full') {
  if (value === null) return '—';
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return '—';
  const day = format === 'header' || format === 'full' ? `${date.format(instant)} · ` : '';
  const local = (format === 'full' || format === 'pass' ? precise : clock).format(instant);
  return `<time datetime="${esc(value)}"${format === 'pass' ? ` title="${esc(value)}"` : ''}>${esc(day + local)}</time>`;
}
function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return ms < 1000 ? `${ms} ms` : [Math.floor(seconds / 3600) && `${Math.floor(seconds / 3600)}h`,
    Math.floor(seconds / 60) % 60 && `${Math.floor(seconds / 60) % 60}m`, `${seconds % 60}s`].filter(Boolean).join(' ');
}
function table(headers: string[], rows: (string | number | null)[][], budget = false) {
  return `<table${budget ? ' class="budget"' : ''}><thead><tr>${headers.map(h => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(([label, ...values]) => `<tr><th scope="row">${esc(label)}</th>${values.map(v => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
function facts(rows: [string, string][]) {
  return `<dl class="facts">${rows.map(([label, html]) => `<div><dt>${esc(label)}</dt><dd>${html}</dd></div>`).join('')}</dl>`;
}

const orbit = `<svg class="orbit" viewBox="0 0 320 210" aria-hidden="true" focusable="false">
  <defs><pattern id="orbit-stars" width="23" height="23" patternUnits="userSpaceOnUse">
    <circle cx="3" cy="4" r="1" fill="#b4bfd6" opacity=".28"/>
  </pattern></defs>
  <rect x="27" y="12" width="266" height="181" fill="url(#orbit-stars)"/>
  <g transform="rotate(-16 165 139)" fill="none">
    <ellipse cx="165" cy="139" rx="134" ry="33" stroke="#7df2cc" opacity=".39"/>
    <ellipse cx="165" cy="139" rx="110" ry="24" stroke="#7df2cc" opacity=".25" stroke-dasharray="2 6"/>
    <ellipse cx="165" cy="139" rx="80" ry="15" stroke="#b9b9ff" opacity=".3"/>
    <circle cx="261" cy="116" r="3" fill="#7df2cc" opacity=".72"/>
  </g>
  <path d="M174 33a37 37 0 1 0 40 49 34 34 0 0 1-40-49Z" fill="#ffce83" fill-opacity=".13" stroke="#ffce83" stroke-opacity=".78"/>
  <path d="M241 45v12m-6-6h12M104 75v8m-4-4h8" fill="none" stroke="#ffce83" opacity=".56"/>
</svg>`;

const css = `
:root{color-scheme:dark;--bg:#0a101d;--panel:#101a2e;--ink:#edf2ff;--muted:#b4bfd6;--line:#34425e;--mint:#7df2cc;--amber:#ffce83;--coral:#ffa097;--omega:#b9b9ff;--mono:ui-monospace,SFMono-Regular,Consolas,monospace}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.55 system-ui,sans-serif}
h1,h2,h3,p,dl,dd,figure{margin:0}h1{font-size:clamp(2.4rem,7vw,5rem);line-height:1.02;letter-spacing:-.063em}
h2{font-size:clamp(1.55rem,4vw,2.35rem);line-height:1.1;letter-spacing:-.035em}h3{line-height:1.25;font-size:1.15rem}
a{color:var(--mint);text-underline-offset:.22em}a:hover{text-decoration-thickness:.15em}:focus-visible{outline:2px solid var(--amber);outline-offset:4px}
.wrap{width:min(1150px,calc(100% - clamp(2rem,8vw,7rem)));margin-inline:auto}.skip{position:absolute;left:1rem;top:-6rem}.skip:focus{top:.5rem;background:var(--bg);z-index:1}
.mast{border-bottom:1px solid var(--line)}.mast .wrap,.mast nav,.flags,.legend,.links{display:flex;align-items:center;flex-wrap:wrap;gap:.55rem 1.25rem}
.mast .wrap{justify-content:space-between;padding-block:1rem}.brand{display:inline-flex;align-items:center;gap:.6rem;font-weight:800;letter-spacing:-.035em}
.brand svg{color:var(--mint);flex:none}.mast nav a,.mast nav span{font-size:.9rem}.mast nav a:not(:hover){color:var(--ink)}
.eyebrow,dt,.axis,.flags,.state{font:600 .875rem/1.45 var(--mono)}.eyebrow,dt,.axis{color:var(--muted)}.eyebrow{letter-spacing:.09em;text-transform:uppercase}
.hero{padding:clamp(2rem,6vw,4.75rem) 0 1.5rem}.hero-copy>*+*{margin-top:.85rem}.lede{font-size:clamp(1.15rem,2.4vw,1.45rem);max-width:48ch}.orbit{display:none}
@media(min-width:1000px){.hero-intro{display:grid;grid-template-columns:minmax(0,1fr) minmax(15rem,29%);gap:1.25rem;align-items:center}.orbit{display:block;width:100%;height:auto}}
.flags{gap:.5rem}.flags span{border:1px solid var(--line);padding:.24rem .65rem;background:var(--panel)}
.muted{color:var(--muted)}.mint{color:var(--mint)}.amber{color:var(--amber)}.coral{color:var(--coral)}.omega{color:var(--omega)}
.metrics{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));border-top:1px solid var(--line);margin-top:1.5rem}
.metrics>div{display:flex;flex-direction:column;justify-content:flex-end;min-width:0;border-bottom:1px solid var(--line);padding:.65rem .5rem}.metrics dd{font:700 clamp(1.65rem,4vw,2.5rem)/1.12 var(--mono);margin-top:.2rem}
.metrics+*{margin-top:.65rem}main,.mast .wrap{overflow-wrap:anywhere}
section{border-top:1px solid var(--line);padding-block:clamp(1.6rem,5vw,3.2rem);scroll-margin-top:1rem}section>*+*,article>*+*{margin-top:.8rem}.subhead{margin-top:1.65rem}
.notice,.incident,.review{padding:clamp(.85rem,3vw,1.35rem);background:var(--panel);border-left:3px solid var(--amber)}.review{border-color:var(--mint)}
.incident{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.65fr);gap:1rem;margin-top:.65rem}.incident>*{margin:0}.incident p+p,.incident h3+p{margin-top:.45rem}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr));gap:.75rem 1rem}.facts>div{border-top:1px solid var(--line);padding-top:.45rem}.facts dd{overflow-wrap:anywhere}
.num,time,td{font-variant-numeric:tabular-nums}code{font: .9rem/1.5 var(--mono);overflow-wrap:anywhere}
.chart{padding:clamp(.75rem,3vw,1.3rem);background:var(--panel)}.chart figcaption{margin-bottom:.7rem}.legend{margin:.6rem 0}
.key{display:inline-block;width:.8em;height:.8em;margin-right:.35em;background:currentColor}.good-fill{fill:var(--mint)}.bad-fill{fill:var(--coral)}
.bar-row{display:grid;grid-template-columns:7.5rem minmax(0,1fr) 12rem;align-items:center;gap:.7rem;border-top:1px solid var(--line);padding:.37rem 0}
.bar-row svg{display:block;width:100%;height:.65rem;background:var(--bg)}.bar-row .axis-values{display:flex;justify-content:space-between}
.chart ol{list-style:none;padding:0;margin:0}table{border-collapse:collapse;width:100%;text-align:left}
th,td{padding:.55rem .6rem;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}thead th{color:var(--muted);font-size:.9rem}tbody th{font-weight:600}
.budget{table-layout:fixed}.budget th:first-child{width:37%}.budget th:last-child{width:31%}
.passes{font-size:.9rem}.passes tbody tr:nth-child(even){background:var(--panel)}.pass-label{display:none}
footer{border-top:1px solid var(--line);padding:1rem 0 2rem;color:var(--muted)}
@media(max-width:740px){.metrics{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:640px){.incident{grid-template-columns:1fr}.bar-row{grid-template-columns:7.5rem minmax(0,1fr);gap:.2rem .55rem}.bar-row .bar-count{grid-column:2}.mast nav{display:grid;width:100%;grid-template-columns:repeat(3,minmax(0,1fr));gap:.45rem .55rem}th,td{padding:.45rem .3rem}.budget th,.budget td{font-size:.84rem}}
@media screen and (max-width:48rem){
  .passes,.passes tbody,.passes tbody tr{display:block}
  .passes thead{position:absolute;width:1px;height:1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
  .passes tbody tr{margin-block:.65rem;border-top:1px solid var(--line)}
  .passes tbody th,.passes td{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:.75rem;padding:.3rem .5rem}
  .pass-label{display:inline;color:var(--muted)}
}
@media print{ :root{color-scheme:light;--bg:#fff;--panel:#fff;--ink:#111;--muted:#313745;--line:#999;--mint:#075940;--amber:#6a4100;--coral:#8a211c;--omega:#392d79}body{font-size:10pt}.wrap{width:100%}.hero,section{padding-block:.8rem}h1{font-size:32pt}.skip,.mast nav,.orbit{display:none}.hero-intro{display:block}.passes{table-layout:fixed}.passes th,.passes td{font-size:8pt;padding:.28rem .2rem}.passes th:first-child{width:7%}thead{display:table-header-group}.incident,.notice,tr,.bar-row{break-inside:avoid}h2,h3,.eyebrow{break-after:avoid}a{text-decoration:underline}.bar-row svg,.key{print-color-adjust:exact}}
`;
const styleHash = createHash('sha256').update(css).digest('base64');
const policy = `default-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none'; form-action 'none'`;

function passTimingTable(passes: Briefing['passes']) {
  const headers = ['Pass', 'Target ms', 'Start IST', 'Capture IST', 'End IST', 'Start elapsed ms', 'Duration ms', 'Start offset ms', 'Gap ms'];
  // Explicit table roles preserve semantics when the narrow screen layout changes display types.
  return `<table class="passes" role="table" aria-label="Pass timing table"><thead role="rowgroup"><tr role="row">
    ${headers.map(h => `<th scope="col" role="columnheader">${esc(h)}</th>`).join('')}
    </tr></thead><tbody role="rowgroup">${passes.map(p => {
      const values = [esc(p.number), esc(p.targetMs), time(p.start, 'pass'), time(p.capture, 'pass'), time(p.end, 'pass'),
        esc(p.elapsedMs), esc(p.durationMs), esc(p.driftMs), esc(p.gapMs)];
      const cells = values.map((value, i) => {
        const label = `<span class="pass-label" aria-hidden="true">${esc(headers[i])}</span>`;
        return i === 0 ? `<th scope="row" role="rowheader">${label}<span>${value}</span></th>` :
          `<td role="cell">${label}<span>${value}</span></td>`;
      });
      return `<tr role="row">${cells.join('')}</tr>`;
    }).join('')}</tbody></table>`;
}

function workload(passes: Briefing['passes']) {
  const scale = Math.max(0, ...passes.map(p => (p.healthy ?? 0) + (p.failed ?? 0)));
  if (!passes.some(p => p.healthy !== null && p.failed !== null)) return '<p>No captured counts are available to plot.</p>';
  return `<figure class="chart"><figcaption><strong>Job executions by pass</strong> <span class="muted">· Start times in IST</span></figcaption>
    <p class="legend"><span><span class="key mint" aria-hidden="true"></span>Healthy</span><span><span class="key coral" aria-hidden="true"></span>Failed</span></p>
    <div class="bar-row axis" aria-hidden="true"><span>Pass / time</span><span class="axis-values"><span>0</span><span>${esc(scale)} jobs</span></span></div>
    <ol>${passes.map(p => `<li class="bar-row"><span>#${esc(p.number)} · ${time(p.start, 'clock')}</span>${p.healthy === null || p.failed === null
      ? '<span class="muted">Capture unavailable</span>'
      : `<svg viewBox="0 0 ${esc(Math.max(1, scale))} 1" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <rect class="good-fill" width="${esc(p.healthy)}" height="1"/><rect class="bad-fill" x="${esc(p.healthy)}" width="${esc(p.failed)}" height="1"/></svg>
        <span class="bar-count num">${esc(p.healthy)} healthy · ${esc(p.failed)} failed</span>`}</li>`).join('')}</ol></figure>`;
}

function review(brief: Briefing) {
  const p = brief.priorReview;
  if (!p) return `<p>${esc(brief.reviewStatus)}.</p>`;
  const run = Number.isSafeInteger(p.runId) && p.runId > 0
    ? `<a href="https://github.com/akshaybode/nightops-ai/actions/runs/${esc(p.runId)}">GitHub verification run</a>` : '';
  return `<article class="review"><h3 class="mint">${esc(brief.reviewStatus)}</h3>
    <p>${esc(p.change)}</p>
    <p class="links"><a href="https://github.com/akshaybode/nightops-ai/pull/1">Review draft PR #1</a>${run}
      <a href="https://sonarcloud.io/dashboard?id=akshaybode_nightops-ai&amp;pullRequest=1">Sonar automatic analysis</a></p>
    <p><strong class="${p.sonar === 'OK' ? 'mint' : 'coral'}">${p.sonar === 'OK' ? 'Automatic Sonar gate passed (OK)' : 'Automatic Sonar gate reported ERROR'}</strong><br>
       Combined review gate ${esc(p.gate)}. ${p.missingCoverage ? 'New-code coverage is missing.' : 'New-code coverage was not flagged missing.'}<br>
       <strong class="amber">Strict release blocked.</strong> Review the draft and obtain release evidence${p.missingCoverage ? ', including new-code coverage' : ''} before release.</p>
    ${table(['Recorded local tests', 'Passed', 'Failed'], [
      ['Before · cursor regression (expected failure)', p.red.pass, p.red.fail], ['After · same regression', p.green.pass, p.green.fail],
      [`After · full suite (${p.suite.files} files, ${p.suite.suites} suites)`, p.suite.pass, p.suite.fail],
    ])}
    ${facts([['Base on main', `<code>${esc(p.base)}</code>`], ['Draft head', `<code>${esc(p.head)}</code>`]])}</article>`;
}

export function renderHtml(brief: Briefing): string {
  const { timing: t, totals: n, budget: { caps, reserved, actual }, priorReview: prior, incidents, passes, summary } = brief;
  const captured = passes.filter(p => p.capture !== null).length;
  const metrics: [string, number, string][] = [
    ['Jobs', n.executions, ''], ['Healthy', n.healthy, 'mint'], ['Failed', n.failed, 'coral'],
    ['Incidents', n.distinct, 'amber'], ['Suppressed', n.repeats, ''], ['Replays', n.replays, ''],
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${esc(policy)}">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer">
<title>Morning briefing · NightOps AI</title><style>${css}</style></head><body>
<a class="skip" href="#main">Skip to briefing</a>
<header class="mast"><div class="wrap"><div class="brand">
  <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M23 23A11 11 0 1 1 12 6a11 11 0 0 0 11 17ZM17 15h3l2-5 2 8 2-3h3"/></svg>
  NightOps AI</div><div class="state ${brief.status === 'failed' ? 'coral' : brief.status === 'completed' ? 'mint' : 'amber'}">${esc(brief.displayStatus)} · ${time(t.last, 'header')} IST</div>
  <nav aria-label="Briefing"><a href="#decisions">Decisions</a><a href="#work">Passes</a><a href="#evidence">Evidence</a>
    <a href="#budget">Budget</a><a href="morning.md">Markdown</a><a href="morning.json">JSON</a></nav></div></header>
<main class="wrap" id="main"><header class="hero"><div class="hero-intro"><div class="hero-copy">
  <p class="eyebrow">Morning handover</p><h1>Good morning, Akshay.</h1>
  ${brief.failure ? `<p><strong class="coral">${esc(brief.failure)}</strong></p>` : ''}
  <p class="lede">${esc(summary.decision)}</p>
  ${summary.upstream ? `<p>${esc(summary.upstream)}</p>` : ''}
  <p>${esc(summary.investigations)}</p><p class="muted">${esc(summary.fixes)} ${esc(summary.priorPatch)}</p>
  <div class="flags"><span class="amber">Synthetic fixtures</span><span>${esc(brief.profile)}</span>
    <span>${esc(duration(t.elapsedMs))} schedule elapsed</span></div>
  <p class="muted">${esc(brief.qualification)}</p></div>${orbit}</div>
  <dl class="metrics">${metrics.map(([label, value, tone]) => `<div class="${esc(tone)}"><dt>${esc(label)}</dt><dd>${esc(captured ? value : null)}</dd></div>`).join('')}</dl>
  ${captured ? '' : '<p class="muted">— means unavailable, not zero.</p>'}</header>
<section id="decisions" aria-labelledby="decision-heading"><p class="eyebrow amber">01 / Handover</p><h2 id="decision-heading">Needs your decision</h2>
  ${brief.failure ? '<p class="notice">Review the last verified pass before deciding whether to run again.</p>' : ''}
  ${incidents.length ? incidents.map(i => `<article class="incident"><div><p class="eyebrow ${i.severity === 'High' ? 'coral' : 'amber'}">${esc(i.priority)} · ${esc(i.severity)} · ${esc(i.incident)}</p>
    <h3>${esc(i.job)}</h3><p class="muted">${esc(i.owner)} · ${esc(i.occurrences)} ${i.occurrences === 1 ? 'occurrence' : 'occurrences'} · ${esc(i.repeats)} ${i.repeats === 1 ? 'repeat' : 'repeats'} suppressed</p></div>
    <div><p><strong class="amber">${esc(i.action)}</strong></p><p>${esc(i.finding)} ${esc(i.uncertainty)}</p>
    <p class="muted">Investigation ${esc(i.investigation)}. First ${time(i.firstSeen)} · last ${time(i.lastSeen)} IST.</p></div></article>`).join('')
    : `<p>${captured ? 'No incidents in the captured evidence. No incident decision is queued.' : 'No captured evidence to assess. Check capture before drawing conclusions.'}</p>`}
  ${incidents.length ? `<p class="muted">${esc(brief.severityPolicy)}</p>` : ''}
  <p class="muted">${esc(brief.evidenceNote)}</p></section>
<section id="work" aria-labelledby="work-heading"><p class="eyebrow">02 / Current shift</p><h2 id="work-heading">Repeated work and recovery</h2>
  <p class="num">${esc(actual.finishedPasses)} finished · ${esc(captured)} captured · ${esc(passes.length)} reserved · ${esc(caps.passes)} planned</p>
  ${workload(passes)}
  <h3 class="subhead">Shift timeline</h3>
  ${facts([['Start · IST', time(t.start)], ['End · IST', time(t.end)], ['Last evidence · IST', time(t.last)],
    ['Schedule elapsed', `${esc(t.elapsedMs)} ms`], ['Measured in process', `${esc(t.measuredMs)} ms`], ['Wall-clock span', `${esc(t.wallSpanMs)} ms`],
    ['Planned span', `${esc(t.plannedMs)} ms`], ['Planned interval', `${esc(t.cadenceMs)} ms`]])}
  ${passes.length ? `${passTimingTable(passes)}<p class="muted">Start offset is relative to the planned start. Pass gaps only measure time within the same process. — means unavailable.</p>` : '<p>No pass reserved.</p>'}
  <h3 class="subhead">Interruptions and restart</h3>
  ${t.interruptions.length ? `<ul>${t.interruptions.map(i => `<li>Restart recorded ${time(i.at)} IST · ${esc(i.gapMs)} ms wall-clock gap</li>`).join('')}</ul>
    <p class="muted">Restart gaps are wall-clock estimates and do not prove uninterrupted work. Check the first capture after each restart above.</p>` : '<p>No restart recorded.</p>'}</section>
<section id="evidence" aria-labelledby="evidence-heading"><p class="eyebrow mint">03 / Historical evidence</p><h2 id="evidence-heading">Prior B01 review</h2>
  ${review(brief)}<p class="muted">${esc(brief.runScope)}</p></section>
<section id="budget" aria-labelledby="budget-heading"><p class="eyebrow omega">04 / Guardrails</p><h2 id="budget-heading">Budget and unknowns</h2>
  ${table(['Resource', 'Cap', 'Reserved', 'Actual / confirmed'], [
    ['Batches', caps.batches, reserved.batches, actual.executions > 0 ? 1 : reserved.batches ? 'Unknown' : 0],
    ['Passes', caps.passes, reserved.passes, actual.finishedPasses], ['Executions', caps.executions, reserved.executions, actual.executions],
    ['Omega model starts', caps.modelStarts, reserved.modelStarts, actual.modelStartsUncertain ? `${actual.confirmedModelStarts} confirmed. Total unknown.` : actual.confirmedModelStarts],
    ['Prior review checks', caps.reviewChecks, reserved.reviewChecks, prior ? 1 : reserved.reviewChecks ? 'Unknown' : 0],
    ['New paid calls (INR)', caps.paidINR, null, actual.paidINR], ['Editor turns', caps.editorTurns, null, actual.editorTurns],
    ['Git writes', caps.gitWrites, null, actual.gitWrites], ['PRs created', caps.prsCreated, null, actual.prsCreated],
    ['Elapsed time (ms)', caps.durationMs, null, t.elapsedMs], ['Clock drift per check (ms)', caps.driftMs, null, 'Full drift not measured'],
  ], true)}<p class="muted">— means no reservation figure. Electricity was ${esc(brief.budget.electricity.toLowerCase())}.</p></section>
</main><footer class="wrap">NightOps AI · Briefing v${esc(brief.version)} · Ledger v${esc(brief.ledgerVersion)} · Times in India Standard Time (IST)</footer>
</body></html>`;
}
