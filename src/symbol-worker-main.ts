import { listUsesOutsideDiff } from './symbol-uses';
import type { AnalysisRequest } from './symbol-worker';
import { guardJobLog } from './utils';

guardJobLog(process.stdout, process.stderr);
const disconnected = () => process.exit();
process.once('disconnect', disconnected);
process.once('message', async ({ workspace, diff, options }: AnalysisRequest) => {
  const uses = await listUsesOutsideDiff(workspace, diff, options);
  if (process.connected) process.send!({ uses, peakBytes: process.resourceUsage().maxRSS * 1024 }, error => {
    process.off('disconnect', disconnected);
    if (error) process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
});
process.send!('ready');
