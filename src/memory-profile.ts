import { readFileSync } from 'fs';
import { readFile } from 'fs/promises';

import type { ProcessRow } from './run-diagnostics';
import type { MemoryProfile, ProcessRole, RunMemoryPeak } from './types';

const LIMIT = 128;

type Roles = RunMemoryPeak['roles'];

/** Integrate each kind separately. Processes that started or ended contribute at only one end of the interval. */
export function integrateRoles(profile: MemoryProfile, before: Roles, after: Roles, ms: number): void {
  for (const role of new Set([...Object.keys(before), ...Object.keys(after)] as ProcessRole[])) {
    const total = (before[role]?.bytes ?? 0) + (after[role]?.bytes ?? 0);
    profile.roleByteSeconds[role] = (profile.roleByteSeconds[role] ?? 0) + Math.round(total * ms / 2000);
  }
}

/** Attribute descendants to a call only while the same tracked CLI is alive at both ends of the sample. */
export function profileProcesses(
  profile: MemoryProfile, atMs: number, rows: ProcessRow[], roleOf: (row: ProcessRow) => ProcessRole,
  before: ReadonlyMap<number, { callId: number }>, after: ReadonlyMap<number, { callId: number }>,
): void {
  const parents = new Map(rows.map(row => [row.pid, row.ppid]));
  function owner(pid: number): number | undefined {
    const seen = new Set<number>();
    for (let id: number | undefined = pid; id !== undefined && !seen.has(id); id = parents.get(id)) {
      seen.add(id);
      const tracked = before.get(id);
      if (tracked || after.has(id)) return tracked === after.get(id) ? tracked?.callId : undefined;
    }
    return undefined;
  }
  const current = new Map<number, MemoryProfile['calls'][number]>();
  for (const row of rows) {
    const callId = owner(row.pid);
    if (row.rssBytes > (profile.largest?.bytes ?? 0)) {
      profile.largest = { atMs, role: roleOf(row), bytes: row.rssBytes, ...(callId !== undefined && { callId }) };
    }
    if (callId === undefined) continue;
    const entry = current.get(callId) ?? { callId, atMs, bytes: 0, processes: 0 };
    entry.bytes += row.rssBytes;
    entry.processes++;
    current.set(callId, entry);
  }
  const peaks = new Map(profile.calls.map(call => [call.callId, call]));
  for (const [id, call] of current) if ((peaks.get(id)?.bytes ?? 0) < call.bytes) peaks.set(id, call);
  profile.calls = [...peaks.values()].sort((a, b) => b.bytes - a.bytes).slice(0, LIMIT);
}

/** Returns the peak resident memory of this process. On Linux `maxRSS` also counts the process that started it. */
export function peakResidentBytes(status = '/proc/self/status'): number {
  try {
    const peak = /^VmHWM:\s+(\d+) kB/m.exec(readFileSync(status, 'utf8'));
    if (peak) return Number(peak[1]) * 1024;
  } catch {
    // Only Linux has this file.
  }
  return process.resourceUsage().maxRSS * 1024;
}

/** Field 22 follows the command name, which can contain spaces and parentheses. */
async function startTicks(dir: string): Promise<string | undefined> {
  const stat = await readFile(`${dir}/stat`, 'utf8');
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  return /^\d+$/.test(ticks) ? ticks : undefined;
}

/** Count the missing processes explicitly. A process can exit or its PID can be reused during the reading. */
export async function proportionalMemory(atMs: number, rows: ProcessRow[], root = '/proc'): Promise<MemoryProfile['proportional']> {
  const values = await Promise.all(rows.slice(0, LIMIT).map(async row => {
    const dir = `${root}/${row.pid}`;
    try {
      const start = await startTicks(dir);
      const text = await readFile(`${dir}/smaps_rollup`, 'utf8');
      const pss = /^Pss:\s+(\d+) kB/m.exec(text);
      if (start && pss && start === await startTicks(dir)) return Number(pss[1]) * 1024;
    } catch {
      // Some runners deny access to smaps_rollup.
    }
    return undefined;
  }));
  const readings = values.filter(n => n !== undefined);
  return { atMs, bytes: readings.reduce((sum, n) => sum + n, 0), read: readings.length, missing: rows.length - readings.length };
}
