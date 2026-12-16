import { execFileSync } from 'child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';

import { loadAstGrep } from '../src/ast-grep';

// Populate a private RUNNER_TEMP through the real digest checks and unpacker. npm ci caches the
// pinned tarballs. A missing archive must stop the experiment before any timing starts.
export async function prepareParser(temp: string): Promise<void> {
  const original = globalThis.fetch;
  process.env.RUNNER_TEMP = temp;
  delete process.env.RUNNER_TOOL_CACHE;
  try {
    globalThis.fetch = async input => {
      const archive = execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--silent', '--pack-destination', temp, String(input)], { encoding: 'utf8' }).trim();
      return new Response(new Uint8Array(readFileSync(join(temp, archive))));
    };
    await loadAstGrep();
  } finally {
    globalThis.fetch = original;
  }
  writeFileSync(join(temp, 'offline.cjs'), "globalThis.fetch = () => { throw new Error('unexpected download during benchmark') };\n");
}

/** Change just the parser boundary in a disposable source copy. Fail on drift in the production loop. */
export function candidate(source: string): string {
  const edits = [
    ['root: string, api: AstGrepApi, { pattern', 'root: string, api: SearchParser, { pattern'],
    ['(args) => readIn(args, async dir => astGrepSearch(dir, await loadApi(), args))',
      '(args, { signal }) => readIn(args, dir => withParser(signal, parser => astGrepSearch(dir, parser, args)))'],
    ["api.parse(lang.lang, readFileSync(absolute, 'utf-8')).root().findAll(pattern)",
      "await api.find(lang.lang, readFileSync(absolute, 'utf-8'), pattern, limit - matches.length)"],
    ['firstError ??= error;', 'if (error instanceof ParserFailure) throw error;\n      firstError ??= error;'],
  ];
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2) throw new Error(`Update the experiment for the MCP server change at ${before}`);
    source = source.replace(before, after);
  }
  return `import { ParserFailure, SearchParser, withParser } from './ast-memory-parser';\n${source}`;
}

export function entries(dist: string): string[][] {
  const legacy = [join(dist, 'index.js'), 'mcp-server'];
  const helper = join(dist, 'mcp-server.js');
  return existsSync(helper) ? [[helper], legacy] : [legacy];
}

/** Use the checkout's release build, with no node_modules above the resulting servers. */
export function build(temp: string): void {
  const cwd = join(temp, 'build');
  mkdirSync(cwd);
  for (const name of ['package.json', 'tsconfig.json', 'src', 'scripts', 'rules']) {
    cpSync(resolve(name), join(cwd, name), { recursive: true });
  }
  symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'dir');
  for (const file of ['ast-memory-parser.ts', 'ast-memory-worker.ts']) {
    cpSync(join(cwd, 'scripts', file), join(cwd, 'src', file));
  }
  const server = join(cwd, 'src/mcp-server.ts');
  const patched = candidate(readFileSync(server, 'utf8'));
  const options = { cwd, env: { ...process.env, npm_config_offline: 'true' }, stdio: ['ignore', 2, 2] as ['ignore', number, number] };
  for (const variant of ['baseline', 'candidate']) {
    if (variant === 'candidate') writeFileSync(server, patched);
    execFileSync('npm', ['run', 'build'], options);
    const release = join(temp, variant);
    mkdirSync(release);
    for (const name of ['package.json', 'rules']) cpSync(join(cwd, name), join(release, name), { recursive: true });
    renameSync(join(cwd, 'dist'), join(release, 'dist'));
  }
  execFileSync(resolve('node_modules/.bin/ncc'), ['build', 'src/ast-memory-worker.ts', '-o', join(temp, 'worker'), '--source-map', '--license', 'licenses.txt'], options);
}
