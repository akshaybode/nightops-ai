import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { renderHtml } from '../src/shift/html.ts';
import { safeReview, type Journal } from '../src/shift/ledger.ts';
import { renderMarkdown, writeReport, type Briefing } from '../src/shift/report.ts';
import { runShift } from '../src/shift/runner.ts';
import { RunStore } from '../src/store.ts';
import { temporaryState } from './fixtures.ts';
import { mockShiftServices, simulateShift } from './shift-fixture.ts';

const id = 'synthetic-report';
const runId = `shift-${id}`;
const start = { command: 'start', id, profile: 'rehearsal', review: true } as const;
const exportReport = { command: 'export', id } as const;
const names = ['morning.html', 'morning.json', 'morning.md'];
const localLinks = ['#main', '#decisions', '#work', '#evidence', '#budget', 'morning.md', 'morning.json'];
const urls = {
  draft: 'https://github.com/akshaybode/nightops-ai/pull/1',
  actions: 'https://github.com/akshaybode/nightops-ai/actions/runs/1',
  sonar: 'https://sonarcloud.io/dashboard?id=akshaybode_nightops-ai&pullRequest=1',
};

const text = (dir: string, name: string) => readFileSync(join(dir, name), 'utf8');
const shown = (value: string | number | null) => value === null ? '—' : String(value);
const hrefs = (html: string) => [...html.matchAll(/\bhref="([^"]*)"/g)].map(([, href]) => href.replaceAll('&amp;', '&'));
const noWork = () => assert.fail('Report export must not repeat shift work');
const exportOnly = { batch: noWork, review: noWork, sleep: noWork, progress: noWork };

async function exportPath() {
  const result = await runShift(exportReport, exportOnly);
  assert.ok('reportPath' in result && result.reportPath);
  return result.reportPath;
}

function readReport(path: string) {
  const dir = dirname(path);
  assert.deepEqual(readdirSync(dir).sort(), names);
  const html = text(dir, 'morning.html');
  const md = text(dir, 'morning.md');
  const brief: Briefing = JSON.parse(text(dir, 'morning.json'));
  const { totals: n, timing: t, budget: { actual }, priorReview, summary } = brief;
  const displayStatus = brief.status === 'running' ? 'snapshot' : brief.status;
  assert.equal(brief.displayStatus, displayStatus);
  assert.ok(md.includes(` · ${displayStatus}**`));
  assert.match(html, new RegExp(`<div class="state [^"]+">${displayStatus} · <time datetime="[^"]+">[^<]+ · \\d{2}:\\d{2}:\\d{2}</time> IST`));
  assert.ok(md.includes(`Start ${t.start}. End ${shown(t.end)}. Last evidence ${t.last}.`));
  for (const instant of [t.start, t.end, t.last]) {
    if (instant !== null) assert.ok(html.includes(`<time datetime="${instant}">`));
  }
  if (t.end === null) assert.ok(html.includes('<dt>End · IST</dt><dd>—</dd>'));
  const captured = brief.passes.filter(p => p.capture !== null).length;
  assert.ok(md.includes(captured ? `${n.executions} jobs captured, ${n.healthy} healthy and ${n.failed} failed. ` +
    `Incidents ${n.distinct}. Suppressed ${n.repeats}. Replays ${n.replays}.` : 'Job totals are unavailable.'));
  assert.equal(summary.verifiedFixes, 0);
  const decodedMd = md.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
  for (const statement of [summary.decision, summary.upstream, summary.investigations, summary.fixes, summary.priorPatch, priorReview?.change]) {
    if (statement == null) continue;
    assert.ok(html.includes(statement), statement);
    assert.ok(decodedMd.includes(statement), statement);
  }
  if (!priorReview) assert.doesNotMatch(html + md + JSON.stringify(brief), /original treated only null|draft accepts null or undefined/);
  for (const [label, value] of Object.entries({ Jobs: n.executions, Healthy: n.healthy, Failed: n.failed,
    Incidents: n.distinct, Suppressed: n.repeats, Replays: n.replays })) {
    assert.ok(html.includes(`<dt>${label}</dt><dd>${captured ? value : '—'}</dd>`), label);
  }
  const mdPasses = md.match(/^\| Pass \|[^\n]*\n[^\n]*\n((?:\|[^\n]+\n)*)/m)?.[1].trimEnd().split('\n') ?? [];
  const timingTable = html.match(/<table class="passes" role="table" aria-label="Pass timing table">([\s\S]*?)<\/table>/)?.[1];
  assert.equal(timingTable !== undefined, brief.passes.length > 0);
  const headers = ['Pass', 'Target ms', 'Start IST', 'Capture IST', 'End IST', 'Start elapsed ms', 'Duration ms', 'Start offset ms', 'Gap ms'];
  const head = timingTable?.match(/<thead role="rowgroup"><tr role="row">([\s\S]*?)<\/tr><\/thead>/)?.[1] ?? '';
  assert.deepEqual([...head.matchAll(/<th scope="col" role="columnheader">([^<]+)<\/th>/g)].map(([, label]) => label),
    timingTable ? headers : []);
  const htmlPasses = timingTable?.match(/<tbody role="rowgroup">([\s\S]*?)<\/tbody>/)?.[1] ?? '';
  const cells = [...htmlPasses.matchAll(/<tr role="row">([\s\S]*?)<\/tr>/g)].map(([, row]) => {
    const entries = [...row.matchAll(/<(th scope="row" role="rowheader"|td role="cell")><span class="pass-label" aria-hidden="true">([^<]+)<\/span><span>([\s\S]*?)<\/span><\/(?:td|th)>/g)];
    assert.deepEqual(entries.map(([, , label]) => label), headers);
    assert.equal(entries[0][1], 'th scope="row" role="rowheader"');
    assert.ok(entries.slice(1).every(([, cell]) => cell === 'td role="cell"'));
    return entries.map(([, , , value]) =>
      value.replace(/<time datetime="([^"]+)" title="\1">\d{2}:\d{2}:\d{2}\.\d{3}<\/time>/g, '$1'));
  });
  const passCells = brief.passes.map(p => [p.number, p.targetMs, p.start, p.capture, p.end,
    p.elapsedMs, p.durationMs, p.driftMs, p.gapMs].map(shown));
  assert.deepEqual(cells, passCells);
  assert.deepEqual(mdPasses, brief.passes.map((p, i) => `| ${[...passCells[i], shown(p.healthy), shown(p.failed)].join(' | ')} |`));
  const chart = [...html.matchAll(/<li class="bar-row">([\s\S]*?)<\/li>/g)].map(([, row]) =>
    row.match(/<span class="bar-count num">([^<]+)<\/span>/)?.[1] ?? (row.includes('Capture unavailable') ? null : undefined));
  assert.deepEqual(chart, captured ? brief.passes.map(p => p.healthy === null ? null : `${p.healthy} healthy · ${p.failed} failed`) : []);
  assert.equal((html.match(/<article class="incident">/g) ?? []).length, brief.incidents.length);
  for (const i of brief.incidents) {
    assert.equal(md.split(`| ${i.job} | ${i.incident} | ${i.severity} | ${i.occurrences} | ${i.repeats} |`).length, 2);
    assert.ok(html.includes(`${i.priority} · ${i.severity} · ${i.incident}`));
    assert.ok(html.includes(`${i.owner} · ${i.occurrences} ${i.occurrences === 1 ? 'occurrence' : 'occurrences'} · ${i.repeats} ${i.repeats === 1 ? 'repeat' : 'repeats'} suppressed`));
  }
  assert.ok(md.includes(brief.reviewStatus));
  assert.ok(html.includes(brief.reviewStatus));
  assert.deepEqual(hrefs(html), [...localLinks, ...(priorReview ? Object.values(urls) : [])]);
  assert.deepEqual([...md.matchAll(/\]\(([^)]+)\)/g)].map(([, url]) => url), priorReview ? Object.values(urls) : []);
  assert.equal(actual.prsCreated, 0);
  assert.ok(md.includes('| PRs created | 0 | — | 0 |'));
  assert.ok(html.includes('<th scope="row">PRs created</th><td>0</td><td>—</td><td>0</td>'));
  assert.match(brief.runScope, /This shift created no PR/);
  if (brief.failure) {
    assert.ok(md.includes(`**Blocker.** ${brief.failure}`));
    assert.ok(html.includes(`<strong class="coral">${brief.failure}</strong>`));
  }
  return { brief, html, md };
}

test('complete shift exports matching facts, keyboard navigation and only historical evidence links', async t => {
  temporaryState(t);
  const { services } = mockShiftServices();
  const result = await runShift(start, { ...services, report: writeReport });
  assert.ok(result.ok && 'reportPath' in result && result.reportPath);
  const { brief, html, md } = readReport(result.reportPath);
  assert.equal(brief.status, 'completed');
  assert.deepEqual(brief.totals, { executions: 42, healthy: 7, failed: 35, distinct: 3, repeats: 32, replays: 0 });
  assert.equal(brief.timing.measuredMs, 1_800_000);
  assert.equal(brief.passes.length, 7);
  assert.deepEqual(brief.priorReview?.urls, urls);
  assert.equal(brief.priorReview?.pr, 1);
  assert.equal(brief.priorReview?.gate, 'blocked');
  assert.equal(brief.priorReview?.releaseBlocked, true);
  assert.equal(brief.priorReview?.change, 'In sample/importer.ts, the original treated only null as the end and threw TypeError when the final cursor was omitted. The draft accepts null or undefined as the end and leaves the other cursor checks intact.');
  assert.deepEqual(brief.summary.counts, { investigationsFinished: 3, supportedDiagnoses: 2, escalated: 1,
    severity: { high: 2, medium: 1 }, humanReview: 3 });
  assert.match(brief.summary.decision, /^Start with daily-import \(B01, P1\)\./);
  assert.match(brief.summary.upstream ?? '', /B05.*source availability, request status and timing/);
  assert.match(brief.summary.priorPatch, /matched the recorded patch and its test evidence was verified\. Release remains blocked/);
  for (const output of [html, md]) {
    assert.equal(output.match(/The Detective and Reviewer completed 3 of 3 investigations on Omega\b/g)?.length, 1);
    assert.match(output, /Recorded local tests/);
    assert.match(output, /After · same regression/);
  }
  const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  assert.ok(css);
  assert.ok(html.includes(`style-src &#39;sha256-${createHash('sha256').update(css).digest('base64')}&#39;`));
  assert.doesNotMatch(html, /<script\b|\s(?:style|on\w+)\s*=/i);
  assert.match(html, /<svg class="orbit"[^>]* aria-hidden="true" focusable="false">/);
  assert.match(md, /Sonar automatic analysis reported OK\. Combined review gate blocked.*Release remains blocked/);
  assert.match(html, /Combined review gate blocked\. New-code coverage is missing\./);
  assert.match(html, /Strict release blocked/);
  assert.match(html, /<a class="skip" href="#main">Skip to briefing<\/a>/);
  assert.match(html, /\.skip:focus\{/);
  assert.doesNotMatch(html, /\btabindex\s*=/i);
  for (const target of localLinks.filter(href => href.startsWith('#'))) {
    assert.equal(html.split(` id="${target.slice(1)}"`).length, 2, target);
  }
  for (const sample of result.state.samples) {
    assert.ok(![html, md, JSON.stringify(brief)].some(output => output.includes(sample.id) || output.includes(sample.digest)));
  }
});

test('failed investigation and rejected prior evidence retain unknowns without inventing a PR or approval', async t => {
  temporaryState(t);
  const { services, calls } = mockShiftServices();
  const evidence = await mockShiftServices().services.review();
  for (const invalid of [{ pr: 2 }, { releaseBlocked: false }, { runId: 'javascript:canary' },
    { urls: { draft: 'https://example.invalid/canary' } }, { gate: 'passed' }]) {
    assert.deepEqual(safeReview({ ...evidence, ...invalid }), { status: 'unavailable' });
  }
  const result = await runShift(start, { ...services, async batch(command, batchId, mark) {
    if (command === 'investigate') throw new Error('synthetic unavailable investigation');
    return services.batch(command, batchId, mark);
  }, async review() {
    calls.review++;
    return { ...evidence, runId: 'javascript:canary' };
  } });
  assert.equal(result.ok, false);
  assert.equal(calls.review, 1);
  const { brief, html, md } = readReport(await exportPath());
  assert.equal(brief.status, 'failed');
  assert.equal(brief.failure, 'Investigation evidence could not be verified.');
  assert.equal(brief.priorReview, null);
  assert.equal(brief.reviewStatus, 'Unavailable. No pass inferred');
  assert.deepEqual(brief.summary.counts, { investigationsFinished: 0, supportedDiagnoses: 0, escalated: 0,
    severity: { high: 2, medium: 1 }, humanReview: 3 });
  assert.match(brief.summary.priorPatch, /No verified prior B01 patch evidence/);
  assert.equal(brief.budget.reserved.reviewChecks, 1);
  assert.equal(brief.budget.actual.confirmedModelStarts, 0);
  assert.equal(brief.budget.actual.modelStartsUncertain, true);
  assert.match(md, /\| Model starts \| 6 \| 6 \| 0 confirmed\. Total unknown\. \|/);
  assert.match(md, /\| Prior review checks \| 1 \| 1 \| Unknown \|/);
  assert.match(html, /0 confirmed\. Total unknown\./);
  assert.match(html, /<th scope="row">Prior review checks<\/th><td>1<\/td><td>1<\/td><td>Unknown<\/td>/);
  assert.doesNotMatch(html + md, /canary|draft #|draft PR #|gate passed|release approved/i);
});

for (const partial of [false, true]) {
  test(`${partial ? 'mixed partial shift' : 'empty shift'} exports no fabricated counts or timestamps`, async t => {
    temporaryState(t);
    const mark = { at: '2026-01-01T00:00:00.000Z', pid: process.pid, elapsedMs: 0, sessionMs: 0 };
    const journal: Journal = { schema: 1, id, profile: 'rehearsal', reviewOptIn: true,
      events: [{ kind: 'started', mark }] };
    const next = { ...mark, at: '2026-01-01T00:05:00.000Z', elapsedMs: 300_000, sessionMs: 300_000 };
    if (partial) {
      const { samples } = await mockShiftServices().services.batch('start', 'synthetic-batch', mark);
      journal.events.push({ kind: 'capture_reserved', mark }, { kind: 'captured', mark, samples },
        { kind: 'pass_finished', mark }, { kind: 'capture_reserved', mark: next });
    }
    new RunStore(runId, 'start', journal).close();
    const { brief, html, md } = readReport(await exportPath());
    assert.equal(brief.status, 'running');
    assert.equal(brief.timing.end, null);
    assert.deepEqual(brief.totals, partial ? { executions: 6, healthy: 1, failed: 5, distinct: 3, repeats: 2, replays: 0 }
      : { executions: 0, healthy: 0, failed: 0, distinct: 0, repeats: 0, replays: 0 });
    assert.equal(brief.incidents.length, partial ? 3 : 0);
    assert.equal(brief.priorReview, null);
    assert.equal(brief.reviewStatus, 'Pending. No pass inferred');
    assert.deepEqual(brief.summary.counts, partial ? { investigationsFinished: 0, supportedDiagnoses: 0, escalated: 0,
      severity: { high: 2, medium: 1 }, humanReview: 3 } : null);
    assert.equal(brief.budget.actual.executions, partial ? 6 : 0);
    assert.equal(brief.budget.actual.modelStartsUncertain, false);
    if (partial) {
      assert.equal(brief.passes[0]?.durationMs, 0);
      assert.deepEqual(brief.passes[1], { number: 2, targetMs: 300_000, start: next.at, capture: null, end: null,
        elapsedMs: 300_000, durationMs: null, driftMs: 0, gapMs: 300_000, healthy: null, failed: null });
      assert.match(html, /Capture unavailable/);
    } else {
      assert.deepEqual(brief.passes, []);
      assert.match(html, /No verified captures\. Job outcomes and investigation counts are unavailable, not zero\./);
      assert.match(html, /— means unavailable, not zero/);
      assert.match(md, /No pass reserved\./);
    }
  });
}

test('export refuses unsafe IDs and escaped paths; renderers escape markup', async t => {
  const root = temporaryState(t);
  for (const bad of ['../outside', 'a/b', 'a\\b', '<tag>', 'id\n']) {
    await assert.rejects(runShift({ ...exportReport, id: bad }, exportOnly), /Unsafe or inconsistent shift evidence/);
  }
  assert.deepEqual(readdirSync(root), []);
  const state = await simulateShift(id);
  await assert.rejects(writeReport(root, state), /Shift report unavailable/);
  await assert.rejects(runShift(exportReport, { ...exportOnly, report: () => '../outside' }), /Unsafe or inconsistent shift evidence/);
  const { brief } = readReport(await exportPath());
  const fixture = { ...brief, profile: '<b>canary</b> & [link](javascript:bad) |' };
  const html = renderHtml(fixture);
  const md = renderMarkdown(fixture);
  assert.doesNotMatch(html + md, /<b>canary<\/b>/);
  assert.doesNotMatch(md, /\[link\]\(javascript:bad\)/);
  assert.ok(html.includes('&lt;b&gt;canary&lt;/b&gt; &amp; [link](javascript:bad) |'));
  assert.ok(md.includes('&#60;b&#62;canary&#60;/b&#62; &#38; &#91;link&#93;&#40;javascript:bad&#41; &#124;'));
  assert.deepEqual(hrefs(html), [...localLinks, ...Object.values(urls)]);
});

// Fixed child code; the only argument is this test's private temporaryState root.
// Match the open file by inode rather than depending on a mounted /proc in bwrap.
const interruptReport = String.raw`
  import assert from 'node:assert/strict';
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { join } from 'node:path';
  import { pathToFileURL } from 'node:url';

  const root = process.argv[1];
  assert.match(root, /^\/tmp\/nightops-n02-test-[a-zA-Z0-9]+$/);
  assert.equal(fs.realpathSync(root), root);
  const parent = fs.lstatSync(root);
  assert.ok(parent.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o777) === 0o700);
  const dir = join(root, 'shift-synthetic-report');
  assert.equal(fs.realpathSync(dir), dir);
  assert.ok(!fs.readdirSync(dir).some(name => name.includes('briefing-')));
  process.env.NIGHTOPS_STATE_DIR = root;

  const fsync = fs.fsyncSync;
  fs.fsyncSync = fd => {
    const open = fs.fstatSync(fd);
    if (open.isFile()) {
      const stage = fs.readdirSync(dir).find(name => /^\.briefing-[a-f0-9-]+$/.test(name));
      if (stage) {
        const path = join(dir, stage);
        assert.deepEqual(fs.readdirSync(path), ['morning.html']);
        const html = fs.lstatSync(join(path, 'morning.html'));
        assert.ok(html.isFile() && open.dev === html.dev && open.ino === html.ino && open.size > 0);
        fs.writeSync(1, 'first report file before fsync\n');
        process.kill(process.pid, 'SIGKILL');
        assert.fail('SIGKILL returned');
      }
    }
    return fsync(fd);
  };
  syncBuiltinESMExports();
  const { runShift } = await import(pathToFileURL(join(process.cwd(), 'src/shift/runner.ts')).href);
  const noWork = () => assert.fail('Unexpected shift work in export child');
  await runShift({ command: 'export', id: 'synthetic-report' }, { batch: noWork, review: noWork, sleep: noWork, progress: noWork });
  assert.fail('Expected the child to be interrupted during export');
`;

test('SIGKILL during the first staged file leaves no partial final report; restart and re-export do not redo work', async t => {
  const root = temporaryState(t);
  const state = await simulateShift(id);
  const dir = join(root, runId);
  const journalFiles = ['state.json', 'timeline.jsonl'];
  const before = journalFiles.map(name => text(dir, name));
  const reports = () => readdirSync(dir).filter(name => name.includes('briefing-')).sort();
  assert.deepEqual(reports(), []);
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', interruptReport, root], {
    cwd: process.cwd(), env: {}, shell: false, encoding: 'utf8',
  });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(child.status, null);
  assert.equal(child.stdout, 'first report file before fsync\n');
  const [stage] = reports();
  assert.match(stage ?? '', /^\.briefing-/);
  assert.deepEqual(reports(), [stage]);
  assert.deepEqual(readdirSync(join(dir, stage)), ['morning.html']);

  assert.deepEqual(await runShift({ command: 'resume', id }, exportOnly), { ok: true, state });
  const path = await exportPath();
  const final = dirname(path);
  assert.equal(dirname(final), dir);
  const finalName = final.slice(dir.length + 1);
  assert.match(finalName, /^briefing-[a-f0-9]{64}$/);
  assert.deepEqual(reports(), [stage, finalName]);
  assert.equal(lstatSync(final).mode & 0o777, 0o700);
  assert.equal(readReport(path).brief.status, 'completed');
  const files = names.map(name => ({ bytes: text(final, name), stat: lstatSync(join(final, name)) }));
  assert.ok(files.every(file => (file.stat.mode & 0o777) === 0o600));
  assert.equal(await exportPath(), path);
  for (const [i, name] of names.entries()) {
    assert.equal(lstatSync(join(final, name)).ino, files[i].stat.ino);
    assert.equal(text(final, name), files[i].bytes);
  }
  assert.deepEqual(reports(), [stage, finalName]);
  assert.deepEqual(journalFiles.map(name => text(dir, name)), before);
});

test('export rejects symlinked final directories, symlinked files and same-size content tampering', async t => {
  const root = temporaryState(t);
  await simulateShift(id);
  const path = await exportPath();
  const final = dirname(path);
  const runDir = dirname(final);
  const originalEntries = readdirSync(runDir).sort();
  const original = text(final, 'morning.html');
  const savedDir = join(root, 'saved-briefing');
  const savedFile = join(root, 'saved-html');
  const rejected = async () => {
    await assert.rejects(exportPath(), /Shift report unavailable; export not confirmed/);
    assert.deepEqual(readdirSync(runDir).sort(), originalEntries);
  };

  renameSync(final, savedDir);
  symlinkSync(savedDir, final);
  await rejected();
  assert.ok(lstatSync(final).isSymbolicLink());
  assert.equal(text(savedDir, 'morning.html'), original);
  unlinkSync(final);
  renameSync(savedDir, final);

  renameSync(path, savedFile);
  symlinkSync(savedFile, path);
  await rejected();
  assert.ok(lstatSync(path).isSymbolicLink());
  assert.equal(readFileSync(savedFile, 'utf8'), original);
  unlinkSync(path);
  renameSync(savedFile, path);

  const tampered = `!${original.slice(1)}`;
  writeFileSync(path, tampered);
  await rejected();
  assert.equal(readFileSync(path, 'utf8'), tampered);
  writeFileSync(path, original);
  assert.equal(await exportPath(), path);
});
