import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';

test('A shootout counts as finished while only verified regulation scores are graded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'goalpulse-scorecard-'));
  try {
    const start = Date.parse('2026-12-28T13:00:00Z') / 1000;
    const regular = {id: 'regular1', start, status: 'finished', stage: 'Finished', hg: 1, ag: 0};
    const shootout = {...regular, id: 'penalty1', stage: 'After penalties', hg: 3, ag: 2};
    const record = {id: regular.id, at: start * 1000 - 1, stage: 'Scheduled', prediction: [1, 0], final: [1, 0]};
    const file = join(dir, 'snapshot.json');
    writeFileSync(file, JSON.stringify({
      feed: {at: Date.parse('2026-12-28T20:00:00Z'), data: [regular, regular, shootout]},
      rows: [[regular.id, record, null]]
    }));
    const report = JSON.parse(execFileSync('python3', ['scripts/analyze-archive.py', '--snapshot', file]));
    assert.equal(report.report_day_ist, '2026-12-28');
    assert.equal(report.finished_fixture_count_kickoff_proxy, 2);
    assert.equal(report.exact_score.hits, 1);
    assert.equal(report.exact_score.denominator, 1);
    assert.equal(report.missing.finished_without_separate_regulation_score, 1);
    assert.equal(report.missing.audit_request_failed, undefined);
    assert.equal(report.checkpoints['Second half 45'].accuracy, null);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Uses the immutable initial period forecast and withholds disputed half-time grades', () => {
  const dir = mkdtempSync(join(tmpdir(), 'goalpulse-period-evidence-'));
  try {
    const start = Date.parse('2026-12-29T13:00:00Z') / 1000;
    const at = start * 1000 - 1000;
    const matches = ['trusted1', 'conflict1'].map(id => ({
      id, start, status: 'finished', stage: 'Finished', hg: 2, ag: 1,
      breakSource: 'score-minus-second', breakHome: 1, breakAway: 0
    }));
    const rows = matches.map(({id}) => [id, {
      id, at, stage: 'Scheduled', prediction: [2, 1], final: [2, 1],
      settledAt: start * 1000 + 7_200_000,
      initialCheck: {at, stage: 'Scheduled', prediction: [2, 1], periods: [1, 2, 3]},
      checks: id === 'conflict1' ? [{
        at: start * 1000 + 2_900_000, stage: 'Half-time', minute: 45,
        startScore: [0, 0], prediction: [2, 1]
      }] : []
    }, null]);
    const file = join(dir, 'snapshot.json');
    writeFileSync(file, JSON.stringify({feed: {at: Date.parse('2026-12-29T20:00:00Z'), data: matches}, rows}));
    const report = JSON.parse(execFileSync('python3', ['scripts/analyze-archive.py', '--snapshot', file]));
    assert.equal(report.periods.first_half.hits, 1);
    assert.equal(report.periods.second_half.hits, 1);
    assert.equal(report.periods.total_goals.hits, 2);
    assert.equal(report.missing.conflicting_half_time_evidence, 1);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
