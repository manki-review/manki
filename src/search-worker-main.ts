import { loadAstGrep } from './ast-grep';
import { AstGrepArgs, astGrepSearch, SearchStats } from './structural-search';

process.on('disconnect', () => process.exit());
process.on('message', async ({ root, args }: { root: string; args: AstGrepArgs }) => {
  const stats: SearchStats = { files: 0, bytes: 0, queueMs: 0 };
  let result: { text: string } | { error: string };
  try {
    result = { text: await astGrepSearch(root, await loadAstGrep(), args, stats, 512 * 1024) };
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) };
  }
  stats.workerPeakBytes = process.resourceUsage().maxRSS * 1024;
  if (process.connected) process.send!({ ...result, stats, rssBytes: process.memoryUsage.rss() });
});
