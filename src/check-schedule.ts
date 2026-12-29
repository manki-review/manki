import * as core from '@actions/core';

import type { LLMClient, LLMResponse, SendMessageOptions } from './providers/types';
import { recordCheckSchedule, runOffsetMs } from './run-diagnostics';
import type { CheckScheduleProfile, CheckTiming, ScheduledCheck } from './types';

const MAX_TRACE = 128;
/** The same per-group limit applies to the live loops and their timing forecasts. */
export const MAX_PARALLEL_CHECKS = 4;
const GUARDED_MS = 5_000;
const MAX_WAIT_MS = 60_000;

function scheduled(stage: string): stage is ScheduledCheck {
  return stage === 'compare' || stage === 'related_check' || stage === 'claim_check' || stage === 'pattern_check' || stage === 'fix_check';
}

function protectedStage(stage: ScheduledCheck, guarded: boolean): boolean {
  return guarded ? stage !== 'pattern_check' : stage === 'claim_check';
}

function capacity(readers: number, waited: number): number {
  if (waited >= MAX_WAIT_MS) return Infinity;
  if (waited >= 45_000) return 5;
  return readers >= 2 && waited < 15_000 ? 3 : 4;
}

interface Finder {
  start: number;
  end: number;
}

/**
 * Replay observed service times at the instant each send became eligible. A later call in a family still needs
 * one of that family's slots. This is a timing estimate, so a simulated wait never consumes a live call's budget.
 */
function forecast(checks: CheckTiming[], finders: Finder[], released: number, guarded: boolean, planned: number): void {
  const active: { stage: ScheduledCheck; end: number }[] = [];
  const pending = checks.filter(c => c.startMs !== undefined && c.endMs !== undefined);
  if (pending.length === 0) return;
  const first = pending[0].eligibleMs;
  let open = released;
  let now = first;
  while (pending.length) {
    for (let i = active.length - 1; i >= 0; i--) if (active[i].end <= now) active.splice(i, 1);
    const readers = Math.max(planned, finders.filter(f => f.start <= now && f.end > now).length);
    const available = pending.filter(q => q.eligibleMs <= now && active.filter(a => a.stage === q.stage).length < MAX_PARALLEL_CHECKS);
    const priority = available.find(q => protectedStage(q.stage, guarded));
    const next = priority ?? available[0];
    if (next && (priority || now >= open || active.length < capacity(readers, now - next.eligibleMs))) {
      pending.splice(pending.indexOf(next), 1);
      if (guarded) next.guardedMs = now - next.eligibleMs;
      else next.claimsFirstMs = now - next.eligibleMs;
      const end = now + next.endMs! - next.startMs!;
      if (guarded && next.status === 'answered') open = Math.min(open, end);
      active.push({ stage: next.stage, end });
      continue;
    }
    if (guarded && next) open = Math.min(open, now + GUARDED_MS);
    const wake = [open, ...active.map(a => a.end), ...finders.map(f => f.start), ...pending.map(q => q.eligibleMs)];
    if (next) wake.push(next.eligibleMs + 15_000, next.eligibleMs + 45_000, next.eligibleMs + MAX_WAIT_MS);
    now = Math.min(...wake.filter(at => at > now));
    if (!Number.isFinite(now)) return;
  }
}

interface Waiting {
  admit(): void;
  cancel(reason: unknown): void;
}

/** One round, outside provider timeouts. The existing maps still enforce each family's order and four-call limit. */
export class CheckSchedule {
  private readonly disabled = process.env.MANKI_CHECK_SCHEDULE === '0' ||
    (process.env.MANKI_MEMORY_PROFILE !== '1' && !['guarded', 'shadow'].includes(process.env.MANKI_CHECK_SCHEDULE ?? ''));
  private readonly summary: CheckScheduleProfile = {
    mode: process.env.MANKI_CHECK_SCHEDULE === 'guarded' ? 'guarded' : 'shadow',
    questions: 0, eligible: 0, started: 0, answered: 0, failed: 0, cancelled: 0, peak: 0, checks: [],
  };
  private readonly waiting = new Set<Waiting>();
  private readonly finders: Finder[] = [];
  private readonly end = new AbortController();
  private readers = 0;
  private planned = 0;
  private active = 0;
  private releaseAt = Infinity;
  private claimsFirstReleaseMs?: number;
  private alarm?: NodeJS.Timeout;
  private finished = false;

  constructor(private readonly signal?: AbortSignal, private readonly deadline?: number) {}

  /** Checks can start before the first finder sends. Only count finders that cannot reuse a previous read. */
  planFinders(count: number): void {
    this.planned = count;
    if (count === 0) this.release();
  }

  /** Called after reuse and tool checks, once per send. Finder slices run immediately, as do all unrelated stages. */
  wrap(stage: string, client: LLMClient): LLMClient {
    if (this.disabled) return client;
    if (stage === 'reviewer') {
      return {
        ...client,
        sendMessage: (system, user, options) => this.finder(() => client.sendMessage(system, user, {
          ...options,
          onRetryPause: () => {
            this.release();
            return options?.onRetryPause?.() ?? (() => {});
          },
        })),
      };
    }
    if (!scheduled(stage)) return client;
    let question: number | undefined;
    let attempt = 0;
    return {
      ...client,
      sendMessage: (system, user, options) => {
        question ??= ++this.summary.questions;
        return this.send({ stage, question, attempt: ++attempt, eligibleMs: runOffsetMs() }, options,
          opts => client.sendMessage(system, user, opts));
      },
    };
  }

  private async finder(run: () => Promise<LLMResponse>): Promise<LLMResponse> {
    if (this.finished) return run();
    const finder = { start: runOffsetMs(), end: Infinity };
    if (this.finders.length < MAX_TRACE) this.finders.push(finder);
    this.readers++;
    try {
      return await run();
    } finally {
      finder.end = runOffsetMs();
      this.readers--;
      this.release();
    }
  }

  /** Timers, a fast primary, a failed provider or an all-reused round restore the original admission immediately. */
  release(): void {
    if (this.disabled) return;
    this.claimsFirstReleaseMs ??= runOffsetMs();
    this.openQueue(this.claimsFirstReleaseMs);
  }

  private openQueue(at: number): void {
    clearTimeout(this.alarm);
    this.summary.releasedMs ??= at;
    for (const item of this.waiting) item.admit();
  }

  private take(): void {
    this.summary.peak = Math.max(this.summary.peak, ++this.active);
  }

  private giveBack(): void {
    this.active--;
    if (this.active < capacity(Math.max(this.planned, this.readers), 0)) this.waiting.values().next().value?.admit();
  }

  private wait(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const remove = () => {
        signal.removeEventListener('abort', cancel);
        this.waiting.delete(item);
      };
      const cancel = () => item.cancel(signal.reason);
      const item: Waiting = {
        admit: () => { remove(); this.take(); resolve(); },
        cancel: reason => { remove(); reject(reason); },
      };
      this.waiting.add(item);
      signal.addEventListener('abort', cancel, { once: true });
      this.alarm ??= setTimeout(() => this.release(), Math.max(0, this.releaseAt - runOffsetMs()));
    });
  }

  private async send(
    entry: CheckTiming, opts: SendMessageOptions | undefined, run: (options: SendMessageOptions) => Promise<LLMResponse>,
  ): Promise<LLMResponse> {
    const s = this.summary;
    s.eligible++;
    if (s.checks.length < MAX_TRACE) s.checks.push(entry);
    const signals = [this.end.signal];
    if (this.signal) signals.push(this.signal);
    if (opts?.signal) signals.push(opts.signal);
    const signal = AbortSignal.any(signals);
    let taken = false;
    try {
      signal.throwIfAborted();
      const left = this.deadline === undefined ? Infinity : this.deadline - Date.now();
      if (!opts?.timeoutMs || left <= opts.timeoutMs + GUARDED_MS || entry.eligibleMs >= this.releaseAt ||
          entry.attempt > 1 || !opts.repoTools) this.release();
      if (s.mode === 'guarded' && s.releasedMs === undefined && !protectedStage(entry.stage, true) &&
          this.active >= capacity(Math.max(this.planned, this.readers), 0)) {
        this.releaseAt = Math.min(this.releaseAt, entry.eligibleMs + GUARDED_MS);
        await this.wait(signal);
      } else this.take();
      taken = true;
      signal.throwIfAborted();
      entry.startMs = runOffsetMs();
      s.started++;
      const reply = await run({
        ...opts, signal,
        onRecordedCall: id => {
          (entry.callIds ??= []).push(id);
          opts?.onRecordedCall?.(id);
        },
        onRetryPause: () => {
          const resume = opts?.onRetryPause?.();
          const paused = runOffsetMs();
          this.giveBack();
          taken = false;
          this.release();
          return () => {
            entry.backoffMs = (entry.backoffMs ?? 0) + runOffsetMs() - paused;
            this.take();
            taken = true;
            resume?.();
          };
        },
      });
      entry.status = 'answered';
      s.answered++;
      return reply;
    } catch (error) {
      entry.status = signal.aborted ? 'cancelled' : 'failed';
      s[entry.status]++;
      if (!signal.aborted) this.release();
      throw error;
    } finally {
      entry.endMs = runOffsetMs();
      if (taken) this.giveBack();
      // Guard only the initial burst. A later wave needs the time left for its own checks.
      if (s.mode === 'guarded' && entry.status === 'answered' && s.answered === 1) this.openQueue(entry.endMs);
    }
  }

  /** Cancel unstarted work on an exceptional exit. No timer owns the review after this returns. */
  finish(): void {
    if (this.disabled || this.finished) return;
    this.finished = true;
    clearTimeout(this.alarm);
    this.end.abort();
    const s = this.summary;
    if (s.eligible === 0) return;
    let waits = '';
    if (s.checks.length === s.eligible && s.checks.every(c => c.endMs !== undefined)) {
      const firstEnd = this.finders.length ? Math.min(...this.finders.map(f => f.end)) : this.claimsFirstReleaseMs ?? Infinity;
      forecast(s.checks, this.finders, firstEnd, false, this.planned);
      forecast(s.checks, this.finders, Math.min(firstEnd, s.releasedMs ?? Infinity), true, this.planned);
      const longest = (get: (entry: CheckTiming) => number) => Math.max(...s.checks.map(get));
      waits = ', longest wait ' + longest(c => c.startMs === undefined ? 0 : c.startMs - c.eligibleMs) +
        ' ms, projected guarded ' + longest(c => c.guardedMs ?? 0) + ' ms, claims first ' + longest(c => c.claimsFirstMs ?? 0) + ' ms';
    }
    recordCheckSchedule(s);
    core.info('Side checks (' + s.mode + ') started ' + s.started + ' of ' + s.eligible + ' sends, ' + s.answered +
      ' answered, ' + s.failed + ' failed, ' + s.cancelled + ' cancelled, peak ' + s.peak + waits);
  }
}
