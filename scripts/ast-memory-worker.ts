import { loadAstGrep } from '../src/ast-grep';

export interface Query {
  language: string;
  source: string;
  pattern: string;
  limit: number;
}

export type Reply = { matches: { line: number; text: string }[] } | { error: string };

process.on('disconnect', () => process.exit());
process.on('message', async ({ language, source, pattern, limit }: Query) => {
  // Loading or losing a worker must fail the entire search, even after a successful file.
  const api = await loadAstGrep();
  let result: Reply;
  try {
    const nodes = api.parse(language, source).root().findAll(pattern);
    result = { matches: nodes.slice(0, limit).map(node => ({
      line: node.range().start.line,
      text: node.text().split('\n')[0].slice(0, 200),
    })) };
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) };
  }
  process.send!(result);
});
