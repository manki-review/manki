import { parentPort } from 'node:worker_threads';
import { Minimatch, type MinimatchOptions } from 'minimatch';

/** Only names from one authorized walk cross into a matcher. The broker keeps file contents and step counts. */
export interface GlobFilterRequest {
  pattern: string;
  options: MinimatchOptions;
  files: string[];
}

parentPort!.on('message', ({ pattern, files, options }: GlobFilterRequest) => {
  const filter = new Minimatch(pattern, options);
  parentPort!.postMessage(files.filter(file => filter.match(file)));
});
