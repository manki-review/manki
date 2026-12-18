import { ProcessRole } from './types';

/** The role of each child process Manki started itself, until it ends. */
const childRoles = new Map<number, { role: ProcessRole }>();

/**
 * Counts the child process `pid` as one of `role` while it runs, and returns the function that ends that. Calling it
 * twice ends it once, and never ends a later process that got the same pid.
 */
export function trackChildProcess(pid: number | undefined, role: ProcessRole): () => void {
  if (pid === undefined) return () => {};
  const entry = { role };
  childRoles.set(pid, entry);
  return () => {
    if (childRoles.get(pid) === entry) childRoles.delete(pid);
  };
}

/** Returns the role of child process `pid`, or `undefined` for a process Manki did not start itself or that ended. */
export function childRole(pid: number): ProcessRole | undefined {
  return childRoles.get(pid)?.role;
}
