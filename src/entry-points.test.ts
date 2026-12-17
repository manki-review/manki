describe('helper bundle entry points', () => {
  it.each([
    { entry: './mcp-server-main', module: './mcp-server', run: 'runMcpServer', argv: ['/work/repo', '--file-tools', '--steps', '15'], called: [['/work/repo', '--file-tools', '--steps', '15']] },
    { entry: './step-hook-main', module: './tool-steps', run: 'runStepHook', argv: ['/work/steps', '15'], called: ['/work/steps', '15'] },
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
    }
  });
});
