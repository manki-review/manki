/** Returns a backtick fence longer than any run of backticks or tildes in `content`, and at least three long. */
export function dynamicFence(content: string): string {
  const maxRun = (content.match(/`+|~+/g) || []).reduce((max: number, s: string) => Math.max(max, s.length), 0);
  return '`'.repeat(Math.max(3, maxRun + 1));
}

/** Wraps `text` in a `dynamicFence`, so nothing inside can close the block, with `info` as its language. */
export function fenceText(text: string, info = ''): string {
  const fence = dynamicFence(text);
  return `${fence}${info}\n${text}\n${fence}`;
}
