import { CheckSchedule } from './check-schedule';
import * as diagnostics from './run-diagnostics';
import { withSignal } from './providers/instrumentation';
import { LLMClient, SendMessageOptions } from './providers/types';
import { fakeClient, HANG } from './test-utils';
import type { CheckScheduleProfile } from './types';

jest.mock('@actions/core');

describe('side check admission', () => {
  const opts: SendMessageOptions = { timeoutMs: 600_000, repoTools: { root: '/repo', steps: 15, related: undefined } };
  let profile: CheckScheduleProfile | undefined;
  const env = { ...process.env };

  beforeEach(() => {
    jest.useFakeTimers({ now: 0 });
    jest.spyOn(diagnostics, 'runOffsetMs').mockImplementation(() => Date.now());
    profile = undefined;
    process.env.MANKI_CHECK_SCHEDULE = 'guarded';
    jest.spyOn(diagnostics, 'recordCheckSchedule').mockImplementation(data => { profile = data; });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    process.env = { ...env };
  });

  it('leaves sliced finders and long checks alone and starts the FIFO before the call timer', async () => {
    const end = new AbortController();
    const schedule = new CheckSchedule(end.signal, Date.now() + 800_000);
    const sides = fakeClient(() => HANG);
    const primary = fakeClient(() => HANG);
    const calls = Array.from({ length: 6 }, () => schedule.wrap('reviewer', primary).sendMessage('', '', { signal: end.signal }));
    // Checks arriving late in setup still get a window, measured from the first wait.
    await jest.advanceTimersByTimeAsync(20_000);
    const asked = ['compare', 'compare', 'compare', 'pattern_check', 'pattern_check', 'claim_check', 'related_check', 'fix_check'];
    calls.push(...asked.map((stage, i) => schedule.wrap(stage, withSignal(sides, end.signal, Date.now() + 800_000)).sendMessage('', String(i), opts)));
    const pending = Promise.allSettled(calls);
    expect(primary.calls).toHaveLength(6);
    expect(sides.calls.map(c => c.user)).toEqual(['0', '1', '2', '5', '6', '7']);
    await jest.advanceTimersByTimeAsync(4999);
    expect(sides.calls).toHaveLength(6);
    await jest.advanceTimersByTimeAsync(1);
    expect(sides.calls.map(c => c.user)).toEqual(['0', '1', '2', '5', '6', '7', '3', '4']);
    expect(sides.calls.every(c => c.options?.timeoutMs === 600_000)).toBe(true);
    end.abort();
    await pending;
    schedule.finish();
    expect(profile).toMatchObject({ mode: 'guarded', questions: 8, eligible: 8, started: 8, cancelled: 8, peak: 8, releasedMs: 25_000 });
    expect(profile!.checks.map(c => c.startMs! - c.eligibleMs)).toEqual([0, 0, 0, 5000, 5000, 0, 0, 0]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('removes an aborted question before launch and immediately releases the queue when the first primary ends', async () => {
    const end = new AbortController();
    const schedule = new CheckSchedule(end.signal);
    const active = fakeClient(() => HANG);
    const fast = fakeClient(() => '[]');
    const first = schedule.wrap('reviewer', fast).sendMessage('', '');
    const longer = schedule.wrap('reviewer', active).sendMessage('', '', { signal: end.signal });
    const cancel = new AbortController();
    const checks = Array.from({ length: 5 }, (_, i) => schedule.wrap(i < 3 ? 'compare' : 'pattern_check', active).sendMessage('', String(i),
      i === 3 ? { ...opts, signal: cancel.signal } : opts));
    const pending = Promise.allSettled([longer, ...checks]);
    expect(active.calls).toHaveLength(4);
    cancel.abort();
    await first;
    expect(active.calls.map(c => c.user)).toEqual(['', '0', '1', '2', '4']);
    end.abort();
    await pending;
    schedule.finish();
    expect(profile).toMatchObject({ eligible: 5, started: 4, answered: 0, failed: 0, cancelled: 5 });
    expect(profile!.checks[3].startMs).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('restores family limits on an answer, a provider pause, a failure or a close deadline', async () => {
    const round = new AbortController();
    const early = new CheckSchedule(round.signal);
    early.planFinders(2);
    const checks = fakeClient(() => HANG);
    const questions = ['compare', 'compare', 'compare', 'pattern_check'].map(stage =>
      early.wrap(stage, checks).sendMessage('', '', opts));
    expect(checks.calls).toHaveLength(3);
    const finder = fakeClient(() => HANG);
    const resume = jest.fn();
    questions.push(early.wrap('reviewer', finder).sendMessage('', '', { signal: round.signal, onRetryPause: () => resume }));
    const pendingEarly = Promise.allSettled(questions);
    await jest.advanceTimersByTimeAsync(20);
    finder.calls[0].options!.onRetryPause!()();
    await jest.advanceTimersByTimeAsync(0);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(checks.calls).toHaveLength(4);
    round.abort();
    await pendingEarly;
    early.finish();
    expect(profile?.checks[3]).toMatchObject({ startMs: 20, guardedMs: 20 });

    for (const situation of ['backoff', 'fail', 'deadline', 'reused', 'answer']) {
      const end = new AbortController();
      const deadline = Date.now() + (situation === 'deadline' ? 600_001 : 900_000);
      const schedule = new CheckSchedule(end.signal, deadline);
      const active = fakeClient(user => {
        if (user === '0' && situation === 'answer') return '[]';
        if (user === '0' && situation === 'fail') return new Error('provider');
        return HANG;
      });
      const calls = Array.from({ length: 6 }, (_, i) => schedule.wrap(i < 4 ? 'compare' : 'pattern_check', active).sendMessage('', String(i), opts));
      const pending = Promise.allSettled(calls);
      expect(active.calls).toHaveLength(situation === 'deadline' ? 6 : 4);
      active.calls[0].options?.onRecordedCall?.(7);
      if (situation === 'backoff') {
        const resume = active.calls[0].options!.onRetryPause!();
        await jest.advanceTimersByTimeAsync(3400);
        expect(active.calls).toHaveLength(6);
        resume();
      }
      if (situation === 'reused') schedule.release();
      await jest.advanceTimersByTimeAsync(0);
      expect(active.calls).toHaveLength(6);
      const later = situation === 'answer' ? schedule.wrap('pattern_check', active).sendMessage('', 'later', opts) : undefined;
      if (later) {
        expect(jest.getTimerCount()).toBe(0);
        expect(active.calls).toHaveLength(7);
      }
      end.abort();
      await Promise.allSettled([pending, later]);
      schedule.finish();
      expect(profile?.failed).toBe(situation === 'fail' ? 1 : 0);
      expect(profile?.checks[0].callIds).toEqual([7]);
      expect(profile?.checks[0].backoffMs).toBe(situation === 'backoff' ? 3400 : undefined);
    }

    const answered = new CheckSchedule();
    const at = Date.now();
    await answered.wrap('compare', fakeClient(() => '[]')).sendMessage('', '', opts);
    const slow = fakeClient(() => HANG);
    const stop = new AbortController();
    const batch = ['claim_check', 'claim_check', 'claim_check', 'claim_check', 'pattern_check'].map(stage =>
      answered.wrap(stage, slow).sendMessage('', '', { ...opts, signal: stop.signal }));
    expect(slow.calls).toHaveLength(5);
    await jest.advanceTimersByTimeAsync(80_000);
    stop.abort();
    await Promise.allSettled(batch);
    answered.finish();
    expect(profile?.releasedMs).toBe(at);
    expect(profile?.checks.at(-1)).toMatchObject({ startMs: at, guardedMs: 0, claimsFirstMs: 45_000 });
  });

  it('forecasts both rules in shadow without moving a call, and bounds the trace', async () => {
    process.env.MANKI_CHECK_SCHEDULE = 'shadow';
    for (const relatedMs of [80_000, 20]) {
      const schedule = new CheckSchedule();
      const start = Date.now();
      const sendMessage = jest.fn<ReturnType<LLMClient['sendMessage']>, Parameters<LLMClient['sendMessage']>>(
        (_, stage) => new Promise(resolve => {
          const ms = stage === 'related_check' ? relatedMs : stage === 'pattern_check' ? 1 : 80_000;
          setTimeout(() => resolve({ content: '[]' }), ms);
        }));
      const requests = ['claim_check', 'claim_check', 'claim_check', 'claim_check', 'pattern_check', 'related_check'].map(stage =>
        schedule.wrap(stage, { sendMessage }).sendMessage('', stage, opts));
      expect(sendMessage).toHaveBeenCalledTimes(6);
      await jest.advanceTimersByTimeAsync(80_000);
      await Promise.all(requests);
      schedule.finish();
      expect(profile).toMatchObject({ mode: 'shadow', eligible: 6, answered: 6, peak: 6 });
      // A pattern that answered first in shadow cannot free its own simulated wait.
      expect(profile?.checks[4]).toMatchObject({
        eligibleMs: start, startMs: start, endMs: start + 1, claimsFirstMs: 45_000, guardedMs: Math.min(relatedMs, 5000),
      });
      expect(profile?.checks[5].guardedMs).toBe(0);
    }

    const many = new CheckSchedule();
    const client = many.wrap('compare', fakeClient(() => '[]'));
    for (let i = 0; i < 130; i++) await client.sendMessage('private prompt', 'private code', opts);
    many.finish();
    expect(profile).toMatchObject({ eligible: 130, started: 130, answered: 130 });
    expect(profile?.checks).toHaveLength(128);
    expect(profile?.checks[0]).not.toHaveProperty('claimsFirstMs');
    expect(JSON.stringify(profile)).not.toContain('private');
    expect(JSON.stringify(profile)).not.toContain('/repo');
    process.env.MANKI_CHECK_SCHEDULE = '0';
    const disabled = new CheckSchedule();
    const normal = fakeClient(() => '[]');
    expect(disabled.wrap('compare', normal)).toBe(normal);
    expect(many.wrap('judge', normal)).toBe(normal);
  });
});
