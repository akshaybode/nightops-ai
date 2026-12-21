import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { RunError, RunStore, writeAll } from '../store.ts';
import { renderHtml } from './html.ts';
import { check, hash, safeReview, validId } from './ledger.ts';
import type { ShiftState } from './runner.ts';

const prUrl = 'https://github.com/akshaybode/nightops-ai/pull/1';
const sonarUrl = 'https://sonarcloud.io/dashboard?id=akshaybode_nightops-ai&pullRequest=1';
const actionsUrl = 'https://github.com/akshaybode/nightops-ai/actions/runs/';
const cursorChange = 'In sample/importer.ts, the original treated only null as the end and threw TypeError when the final cursor was omitted. The draft accepts null or undefined as the end and leaves the other cursor checks intact.';

// Projection of a validated ledger only. No sample IDs, raw logs, prompts, or remote messages.
export function buildBriefing(state: ShiftState) {
  const { actual, caps, reserved } = state.budget;
  const totals = state.metrics;
  const evidence = safeReview(state.review.evidence);
  const priorReview = evidence.status === 'available' ? { ...evidence, urls: {
    draft: prUrl, actions: `${actionsUrl}${evidence.runId}`, sonar: sonarUrl,
  }, change: cursorChange } : null;
  const groups = state.groups.filter(group => group.count > 0);
  const incidents = groups.map(group => {
    const cursor = group.incidentId === 'B01';
    const outcome = group.investigation.outcome;
    return {
      job: group.job, incident: group.incidentId, occurrences: group.count, repeats: group.suppressedAlerts,
      firstSeen: group.firstSeen, lastSeen: group.lastSeen,
      severity: cursor ? 'High' : 'Medium', priority: cursor ? 'P1' : 'P2',
      owner: cursor ? 'Import job maintainer' : 'Upstream service owner',
      investigation: group.investigation.state,
      finding: cursor ? 'Missing final cursor, TypeError, and unchanged prior batch.' : 'Generic fetch failure without status or timing.',
      uncertainty: cursor
        ? outcome === 'supported_diagnosis' ? 'The evidence points to cursor handling. A fix still needs verification.'
          : 'Cursor handling remains a hypothesis.'
        : 'The alert cannot distinguish a transport problem from an upstream response failure.',
      action: cursor ? 'Reproduce the failure and review the patch before any release.' : 'Obtain source availability, request status and timing before proposing a fix.',
    };
  }).sort((a, b) => a.priority.localeCompare(b.priority, 'en') || b.occurrences - a.occurrences ||
    a.job.localeCompare(b.job, 'en'));
  const captured = state.passes.some(pass => pass.capture != null);
  const finished = groups.filter(({ investigation }) => investigation.outcome != null);
  const supported = finished.filter(({ investigation }) => investigation.outcome === 'supported_diagnosis').length;
  // A verified terminal investigation without a supported diagnosis goes to human escalation.
  const counts = captured ? {
    investigationsFinished: finished.length, supportedDiagnoses: supported, escalated: finished.length - supported,
    severity: { high: incidents.filter(i => i.severity === 'High').length, medium: incidents.filter(i => i.severity === 'Medium').length },
    humanReview: incidents.length,
  } : null;
  const first = incidents[0];
  const upstream = incidents.find(i => i.incident === 'B05');
  const reviewStatus = priorReview ? 'Verified historical draft evidence' : !state.review.optedIn ? 'Not requested' :
    state.review.evidence || state.end ? 'Unavailable. No pass inferred' : 'Pending. No pass inferred';
  const summary = {
    counts,
    verifiedFixes: 0,
    decision: first ? `Start with ${first.job} (${first.incident}, ${first.priority}). ${first.action}` : captured
      ? 'No incident needs review in the verified captures. Check any missing passes before closing the shift.'
      : 'Check why no capture was verified before drawing conclusions about job outcomes.',
    upstream: upstream && upstream !== first ? `For ${upstream.job} (B05), obtain source availability, request status and timing before proposing a fix.` : null,
    investigations: counts
      ? (state.investigation.receipt?.verified
        ? `The Detective and Reviewer completed ${counts.investigationsFinished} of ${counts.humanReview} investigations on Omega, ` +
          `supporting ${counts.supportedDiagnoses} ${counts.supportedDiagnoses === 1 ? 'diagnosis' : 'diagnoses'} and ` +
          `escalating ${counts.escalated} ${counts.escalated === 1 ? 'case' : 'cases'}. `
        : `The records show ${counts.investigationsFinished} of ${counts.humanReview} investigations finished, ` +
          `with ${counts.supportedDiagnoses} supported ${counts.supportedDiagnoses === 1 ? 'diagnosis' : 'diagnoses'} and ` +
          `${counts.escalated} ${counts.escalated === 1 ? 'case' : 'cases'} escalated. `) +
        `Human review is needed for ${(['high', 'medium'] as const).filter(priority => counts.severity[priority] > 0)
          .map(priority => `${counts.severity[priority]} ${priority}-priority ${counts.severity[priority] === 1 ? 'incident' : 'incidents'}`)
          .join(' and ')}.`
      : 'No verified captures. Job outcomes and investigation counts are unavailable, not zero.',
    fixes: 'Zero verified fixes this shift. Only investigation was in scope.',
    priorPatch: priorReview ? 'The prior B01 draft matched the recorded patch and its test evidence was verified. Release remains blocked.'
      : 'No verified prior B01 patch evidence in this report.',
  };
  return {
    version: 1 as const, ledgerVersion: state.schema, profile: state.label, synthetic: true as const,
    qualification: state.profile === 'rehearsal' ? 'Rehearsal does not qualify. No six-hour eligibility claim.' :
      'Overnight schedule only. No six-hour eligibility claim.',
    status: state.status, failure: state.failure === 'capture_unverified' ? 'Capture could not be verified.' :
      state.failure === 'schedule_limit' ? 'Schedule or clock limit reached.' :
        state.failure === 'investigation_unverified' ? 'Investigation evidence could not be verified.' : null,
    timing: {
      start: state.start.at, end: state.end?.at ?? null, last: state.last.at, elapsedMs: state.last.elapsedMs,
      measuredMs: state.continuity.measuredMs, wallSpanMs: Date.parse(state.last.at) - Date.parse(state.start.at),
      cadenceMs: state.cadenceMs, plannedMs: state.durationMs,
      interruptions: state.continuity.restarts.map(({ mark, gapMs }) => ({ at: mark.at, gapMs })),
    },
    passes: state.passes.map(pass => ({
      number: pass.index + 1, targetMs: pass.targetMs, start: pass.intent.at, capture: pass.capture?.mark.at ?? null,
      end: pass.end?.at ?? null, elapsedMs: pass.intent.elapsedMs, durationMs: pass.durationMs, driftMs: pass.driftMs,
      gapMs: state.continuity.betweenPassGapsMs[pass.index] ?? null,
      healthy: pass.capture?.samples.filter(sample => sample.group === null).length ?? null,
      failed: pass.capture?.samples.filter(sample => sample.group !== null).length ?? null,
    })),
    totals: { executions: totals?.unique ?? 0, healthy: totals?.healthy ?? 0, failed: totals?.failed ?? 0,
      distinct: totals?.alerts ?? 0, repeats: totals?.suppressedAlerts ?? 0, replays: totals?.suppressedReplays ?? 0 },
    incidents, summary, displayStatus: state.status === 'running' ? 'snapshot' : state.status,
    severityPolicy: 'High (P1) marks a synthetic cursor failure with an unchanged batch. Medium (P2) marks a synthetic fetch failure with an unknown cause. These are not production impact ratings.',
    evidenceNote: 'Counts and timing use verified shift records. Healthy jobs are counted but not named.',
    runScope: 'This shift created no PR, performed no deployment, and made no Git writes.',
    budget: {
      caps: { ...caps }, reserved: { ...reserved },
      actual: { executions: actual.executions, finishedPasses: state.passes.filter(pass => pass.end).length,
        confirmedModelStarts: actual.confirmedModelStarts, modelStartsUncertain: actual.modelStartsUncertain,
        paidINR: actual.paidINR, editorTurns: actual.editorTurns, gitWrites: actual.gitWrites, prsCreated: actual.prsCreated },
      electricity: 'Not measured',
    },
    reviewStatus, priorReview,
  };
}

export type Briefing = ReturnType<typeof buildBriefing>;

const entities: Record<string, string> = { '\n': ' ', '\r': ' ', '\t': ' ' };
const md = (value: string | number | null) => value === null ? '—' :
  String(value).replace(/[\u0000-\u001f\u007f&<>\\`*_{}\[\]()#!|~]/g, ch => entities[ch] ?? `&#${ch.charCodeAt(0)};`);
function table(headers: string[], rows: (string | number | null)[][]) {
  return [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map(row => `| ${row.map(md).join(' | ')} |`)].join('\n');
}

export function renderMarkdown(brief: Briefing): string {
  const { timing: t, totals, budget: { caps, reserved, actual } } = brief;
  const { priorReview: prior, summary } = brief;
  return [
    '# NightOps morning briefing', '',
    `**${md(brief.profile)} · Synthetic fixtures · ${md(brief.displayStatus)}**  `,
    `Briefing v${md(brief.version)} / ledger v${md(brief.ledgerVersion)}. ${md(brief.qualification)}`,
    ...(brief.failure ? ['', `**Blocker.** ${md(brief.failure)}`] : []), '',
    '## Executive summary', '',
    `**${md(summary.decision)}**`, '',
    ...(summary.upstream ? [md(summary.upstream), ''] : []),
    md(summary.investigations), '', `${md(summary.fixes)} ${md(summary.priorPatch)}`, '',
    '## Shift timeline', '',
    `Start ${md(t.start)}. End ${md(t.end)}. Last evidence ${md(t.last)}.`,
    `Schedule elapsed ${md(t.elapsedMs)} ms. Measured in process ${md(t.measuredMs)} ms. Wall-clock span ${md(t.wallSpanMs)} ms. ` +
      `Planned span ${md(t.plannedMs)} ms with ${md(t.cadenceMs)} ms between passes.`,
    '', 'Pass gaps measure time in the same process. A dash means no measurement. Restart gaps are wall-clock estimates, not proof of continuity.', '',
    brief.passes.length ? table(['Pass', 'Target ms', 'Start (UTC)', 'Captured (UTC)', 'End (UTC)', 'Elapsed at start ms',
      'Duration ms', 'Drift ms', 'Gap ms', 'Healthy', 'Failed'], brief.passes.map(p => [p.number, p.targetMs, p.start,
      p.capture, p.end, p.elapsedMs, p.durationMs, p.driftMs, p.gapMs, p.healthy, p.failed])) : 'No pass reserved.', '',
    t.interruptions.length ? table(['Restart (UTC)', 'Wall gap ms'], t.interruptions.map(i => [i.at, i.gapMs])) :
      'No recorded restart.', '',
    '## Incidents and next actions', '',
    summary.counts ? `${md(totals.executions)} jobs captured, ${md(totals.healthy)} healthy and ${md(totals.failed)} failed. ` +
      `Incidents ${md(totals.distinct)}. Suppressed ${md(totals.repeats)}. Replays ${md(totals.replays)}.` : 'Job totals are unavailable.',
    '', md(brief.severityPolicy), '',
    brief.incidents.length ? table(['Job', 'Incident', 'Severity', 'Occurrences', 'Repeats', 'First seen (UTC)', 'Last seen (UTC)',
      'Investigation', 'Clue', 'Uncertainty', 'Priority / owner', 'Next action'], brief.incidents.map(i => [i.job, i.incident,
      i.severity, i.occurrences, i.repeats, i.firstSeen, i.lastSeen, i.investigation, i.finding, i.uncertainty,
      `${i.priority} / ${i.owner}`, i.action])) : summary.counts ? 'No incidents in the verified captures.' : 'No capture to assess.', '', md(brief.evidenceNote), '',
    '## Prior B01 review (not work from this shift)', '', md(brief.reviewStatus), '',
    ...(prior ? [
      `In-scope [draft #1](${prUrl}) · [GitHub verification run](${actionsUrl}${Number(prior.runId)}) · [Sonar automatic analysis](${sonarUrl}).`,
      md(prior.change), '',
      `Base \`${md(prior.base)}\` on main. Draft head \`${md(prior.head)}\` on codex/b01-cursor.`, '',
      table(['Recorded local tests', 'Passed', 'Failed'], [['Before · cursor regression (expected failure)', prior.red.pass, prior.red.fail],
        ['After · same regression', prior.green.pass, prior.green.fail],
        [`After · full suite (${prior.suite.files} files, ${prior.suite.suites} suites)`, prior.suite.pass, prior.suite.fail]]), '',
      `Sonar automatic analysis reported ${md(prior.sonar)}. Combined review gate ${md(prior.gate)}. ` +
        (prior.missingCoverage ? 'New-code coverage missing. ' : 'New-code coverage not flagged missing. ') +
        'Release remains blocked pending human review and release evidence.', '',
    ] : []), md(brief.runScope), '',
    '## Budget and unknowns', '',
    table(['Budget', 'Cap', 'Reserved', 'Actual / confirmed'], [
      ['Batches', caps.batches, reserved.batches, actual.executions > 0 ? 1 : reserved.batches ? 'Unknown' : 0],
      ['Passes', caps.passes, reserved.passes, actual.finishedPasses],
      ['Executions', caps.executions, reserved.executions, actual.executions],
      ['Model starts', caps.modelStarts, reserved.modelStarts, actual.modelStartsUncertain
        ? `${actual.confirmedModelStarts} confirmed. Total unknown.` : actual.confirmedModelStarts],
      ['Prior review checks', caps.reviewChecks, reserved.reviewChecks, prior ? 1 : reserved.reviewChecks ? 'Unknown' : 0],
      ['New paid calls (INR)', caps.paidINR, '—', actual.paidINR],
      ['Editor turns', caps.editorTurns, '—', actual.editorTurns], ['Git writes', caps.gitWrites, '—', actual.gitWrites],
      ['PRs created', caps.prsCreated, '—', actual.prsCreated],
      ['Elapsed time (ms)', caps.durationMs, '—', t.elapsedMs],
      ['Clock drift limit per check (ms)', caps.driftMs, '—', 'Full drift not measured'],
    ]), '', `Electricity was ${md(brief.budget.electricity.toLowerCase())}.`, '',
  ].join('\n');
}

const { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = constants;
const uid = process.getuid?.();
const names = ['morning.html', 'morning.md', 'morning.json'] as const;
const limit = 1024 * 1024;

function syncDirectory(dir: string) {
  const fd = openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function identical(dir: string, files: Buffer[]) {
  let stat;
  try { stat = lstatSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  check(stat.isDirectory() && stat.uid === uid && (stat.mode & 0o7777) === 0o700);
  const entries = readdirSync(dir);
  check(entries.length === names.length && names.every(name => entries.includes(name)));
  for (const [i, name] of names.entries()) {
    const fd = openSync(join(dir, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const s = fstatSync(fd);
      const expected = files[i];
      check(s.isFile() && s.uid === uid && s.nlink === 1 && (s.mode & 0o7777) === 0o600 && s.size === expected.length);
      const bytes = Buffer.alloc(expected.length + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) break;
        offset += count;
      }
      check(offset === expected.length && bytes.subarray(0, offset).equals(expected));
    } finally { closeSync(fd); }
  }
  return true;
}

// Runner holds the RunStore writer lease for both automatic and explicit export.
export async function writeReport(dir: string, state: ShiftState): Promise<string> {
  try {
    check(validId(state.id) && new RunStore(`shift-${state.id}`, 'inspect').dir === dir);
    const brief = buildBriefing(state);
    const content = [renderHtml(brief), renderMarkdown(brief), `${JSON.stringify(brief, null, 2)}\n`];
    const files = content.map(value => Buffer.from(value));
    check(files.every(bytes => bytes.length > 0 && bytes.length <= limit));
    const finalDir = join(dir, `briefing-${hash(content)}`);
    if (!identical(finalDir, files)) {
      const stage = join(dir, `.briefing-${randomUUID()}`);
      mkdirSync(stage, 0o700);
      for (const [i, name] of names.entries()) {
        const fd = openSync(join(stage, name), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
        try { writeAll(fd, files[i]); fsyncSync(fd); } finally { closeSync(fd); }
      }
      check(identical(stage, files));
      syncDirectory(stage);
      if (!identical(finalDir, files)) renameSync(stage, finalDir);
    }
    syncDirectory(dir);
    return join(finalDir, names[0]);
  } catch { throw new RunError('Shift report unavailable; export not confirmed'); }
}
