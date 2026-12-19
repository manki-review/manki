import { readFileSync } from 'fs';
import { join } from 'path';

import * as auth from '../src/auth';
import { aggregate } from './fix-rate-report';
import { prRecords } from './review-stats';
import { memoryUsage, weeklyStats } from './weekly-stats';

const target = 'manki-review/token-service';
const line = readFileSync(join(__dirname, 'fixtures', 'fix-rate.jsonl'), 'utf8').split('\n').find(s => s.includes('"pr":43'))!;
const row = JSON.parse(line);
const stats = {
  since: '2026-12-01T00:00:00.000Z', fix_rate_rows: 500,
  entries: { decision: { active: 2, retired: 1 }, fact: { active: 3, retired: 0 } },
  activity: { written: { decision: 2 }, merged: { decision: 1 }, removed: { decision: 1 }, expired: { fact: 3 } },
};

describe('weekly review statistics', () => {
  afterEach(() => jest.restoreAllMocks());

  it('counts each selected PR once, preferring current store rows to the latest history, and reports activity by kind', async () => {
    const usage = { calls: 3, failedCalls: 1, unpricedCalls: 1, estimatedCostUsd: 0.0035 };
    const prior = { ...row, pr: 42, memory: { usage } };
    const history = [
      JSON.stringify({ ...prior, counts: [] }), JSON.stringify(prior), JSON.stringify({ ...row, counts: [], memory: { usage } }),
      JSON.stringify({ ...row, pr: 44, format: undefined }), JSON.stringify({ ...row, pr: 45 }), '', '{"pr":42',
    ];
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const replacement = { ...row, memory: { usage: { ...usage, calls: 4, estimatedCostUsd: 0.002 } } };
    const service = jest.spyOn(auth, 'callTokenService').mockResolvedValue({
      ok: true, status: 200, data: { rows: [{ pr: 42, format: 1 }, replacement, { ...row, pr: 44, format: 1 }, { ...row, pr: 46 }], stats },
    });
    const prs = [42, 43, 44, 46];
    const { lines, memory } = await weeklyStats(target, prs, history);
    expect(service).toHaveBeenCalledWith('weekly-stats', { owner: 'manki-review', repo: 'manki', target, prs }, auth.NOTHING_FOR_RUN, true);
    expect(lines.map(s => JSON.parse(s).pr)).toEqual([42, 43, 46]);
    expect(errorSpy).toHaveBeenCalledWith('Skipping a line that is not JSON: {"pr":42');
    const tables = aggregate(lines);
    expect(tables.get('severity')?.get('warning')).toMatchObject({ posted: 9, fixed: 3 });
    expect(tables.get('checkStatus')?.get('confirmed')).toMatchObject({ posted: 9, fixed: 3 });
    expect(memory).toContain('2 from the store and 1 from history');
    expect(memory).toContain('2026-12-01');
    expect(memory).toContain('store hits');
    const records = prs.map(pr => prRecords(target, pr, { reviews: [], threadComments: [] }));
    const usageReport = memoryUsage(records, lines);
    expect(usageReport).toContain('| Merges | 2/4 | 7 | 2 | 2 | 0 | 0.0055 |');
    expect(usageReport).toContain('A merge without a completed review round records no usage');
    expect(usageReport).toContain('| Completed rounds | 0/0 | - | - | - | - | - |');
    expect(memory).toContain('| decision | 2 | 1 | 2 | 1 | 0 | 0 | 1 | 0 | 0 | 0 | 0 |');
    expect(memory).toContain('| fact | 3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 3 | 0 | 0 |');

    service.mockResolvedValue({ ok: true, status: 200, data: { rows: [], stats: { ...stats, fix_rate_rows: 0, activity: {} } } });
    expect((await weeklyStats(target, prs, history)).lines).toEqual(history.slice(1, 3));
  });

  it('fails with the target and reason even when the historical file has a matching row', async () => {
    const service = jest.spyOn(auth, 'callTokenService');
    const read = () => weeklyStats(target, [43], [line]);
    service.mockResolvedValueOnce(null).mockResolvedValueOnce({ ok: false, status: 403 }).mockRejectedValueOnce(new Error('timeout'));
    for (const reason of ['missing OIDC token', 'HTTP 403', 'timeout']) {
      await expect(read()).rejects.toThrow(`Could not read the weekly statistics store for ${target}: ${reason}`);
    }
    for (const data of [
      {}, { rows: [] }, { stats, rows: null }, { stats, rows: [{ ...row, counts: [{}] }] },
      { stats, rows: [{ ...row, format: 3 }] }, { stats, rows: [row, row] }, { stats, rows: [{ ...row, pr: 12 }] },
      { stats: { ...stats, fix_rate_rows: 0 }, rows: [row] },
    ]) {
      service.mockResolvedValueOnce({ ok: true, status: 200, data });
      await expect(read()).rejects.toThrow(`Could not read the weekly statistics store for ${target}`);
    }
  });
});
