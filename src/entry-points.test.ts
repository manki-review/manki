describe('helper bundle entry points', () => {
  it.each([
    { entry: './mcp-server-main', module: './mcp-server', run: 'runMcpServer', argv: ['/work/repo', '--file-tools', '--steps', '15'], called: [['/work/repo', '--file-tools', '--steps', '15']] },
    { entry: './step-hook-main', module: './tool-steps', run: 'runStepHook', argv: ['/work/steps', '15'], called: ['/work/steps', '15'] },
    { entry: './search-worker-main', module: './structural-search', run: 'runSearchWorker', argv: [], called: [] },
    { entry: './symbol-worker-main', module: './symbol-uses', run: 'runSymbolWorker', argv: [], called: [] },
  ])('$entry passes the arguments after its own script to $run', async ({ entry, module, run, argv, called }) => {
    const saved = process.argv;
    process.argv = [process.execPath, `/action/dist/${entry.slice(2)}.js`, ...argv];
    try {
      await jest.isolateModulesAsync(async () => {
        const runner = jest.fn();
        jest.doMock(module, () => ({ [run]: runner }));
        await import(entry);
        expect(runner).toHaveBeenCalledTimes(1);
        expect(runner).toHaveBeenCalledWith(...called);
      });
    } finally {
      process.argv = saved;
      jest.dontMock(module);
    }
  });
});

describe('action entry point', () => {
  it('cuts the workflow commands planted in a log line of the run', async () => {
    const { argv, env, exitCode } = process;
    const printed: string[] = [];
    const writes = [process.stdout, process.stderr].map(stream => jest.spyOn(stream, 'write').mockImplementation(chunk => { printed.push(String(chunk)); return true; }));
    // Without the test environment the module starts the action, which stops at once on an event no dispatch started.
    Object.assign(process, { argv: [process.execPath, '/action/dist/index.js'], env: { GITHUB_EVENT_NAME: 'push' } });
    try {
      await jest.isolateModulesAsync(async () => {
        await import('./index');
        const { info } = await import('@actions/core');
        info('  \u26A0 [warning] Title\n::stop-commands::x');
      });
      expect(printed).toContainEqual(expect.stringMatching(/^::error::Manki encountered an error/));
      expect(printed.at(-1)).toBe('  \u26A0 [warning] Title\n[redacted-workflow-cmd]\n');
    } finally {
      writes.forEach(write => write.mockRestore());
      Object.assign(process, { argv, env, exitCode });
    }
  }, 120_000);
});
