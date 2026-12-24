import { createHash } from 'crypto';

import * as core from '@actions/core';

/** Returns the SHA-256 of `value` as JSON, in hex. */
export const digestOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Adds `value` to the list `map` holds for `key`, in place. */
export function appendTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Returns `text` with every character a regular expression gives a meaning escaped. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Truncate a string to a maximum length, appending "..." if truncated.
 */
export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 3) + '...';
}

/**
 * Truncate a string to `maxLen` code units, backing off one position if the
 * boundary would land inside a UTF-16 surrogate pair, then appending "...".
 */
export function safeTruncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  if (end > 0 && text.charCodeAt(end - 1) >= 0xD800 && text.charCodeAt(end - 1) <= 0xDBFF) {
    end--;
  }
  return text.slice(0, end) + '...';
}

// Control characters other than tab and newline, format characters, which include zero-width and bidi controls, and
// the line and paragraph separators, which end a line in some languages without showing as a break. Also the Hangul
// fillers, invisible letters that pass as identifiers, and the variation selectors that can hide bytes in a string,
// except U+FE0F, which follows most emoji.
const HIDDEN_CHARACTER = /(?![\t\n])(?!\uFE0F)(?:[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u3164\uFFA0]|\u1160|\p{Variation_Selector})/gu;

/** Returns the distinct hidden characters in `text` as `U+XXXX` code points, in the order they first appear. */
export function hiddenCharacters(text: string): string[] {
  return [...new Set([...text.matchAll(HIDDEN_CHARACTER)].map(([c]) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`))];
}

/** The first of the hidden markers that Manki appends to a thread comment, a reply or a PR comment. */
export const COMMENT_MARKER = '<!-- manki -->';

/**
 * Appends hidden HTML comment markers after `body`. Notifications preview the start of
 * a comment as plain text, so markers at the top would show up there as blank lines.
 */
export function withMarkers(body: string, ...markers: string[]): string {
  return `${body}\n\n${markers.join('\n')}`;
}

/** Formats a duration such as `850ms`, `45s`, `4m 12s` or `1h 2m`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// A shorter value would also redact ordinary words.
const MIN_SECRET_LENGTH = 8;
const registeredSecrets = new Set<string>();
// The `-----BEGIN ... KEY-----` lines of a private key carry nothing secret.
const PEM_ARMOR = /^-----[A-Z0-9 ]+-----$/;

/** Masks `value` in the log and adds it to the values `redactSecrets` removes. A value under 8 characters is ignored. */
export function registerSecret(value: string): void {
  if (value.length < MIN_SECRET_LENGTH || registeredSecrets.has(value)) return;
  core.setSecret(value);
  registeredSecrets.add(value);
}

/**
 * Replaces Manki's own secret values in `text` with `[REDACTED]`: the values passed to `registerSecret` and the action
 * inputs named like a secret. Each line of a multi-line value and the base64 encodings of each value are replaced too.
 */
export function redactSecrets(text: string): string {
  return secretForms().reduce((result, form) => result.replaceAll(form, '[REDACTED]'), text);
}

/** Applies `redactSecrets` to every string in `value`, through arrays and plain objects. */
export function redactSecretsDeep(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactSecretsDeep);
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactSecretsDeep(entry)]));
  }
  return value;
}

/** Returns every form of a secret value that `redactSecrets` replaces, longest first. */
function secretForms(): string[] {
  const inputs = Object.entries(process.env).flatMap(([name, value]) => (/^INPUT_/i.test(name) && isSecretName(name) && value ? [value] : []));
  const forms = [...registeredSecrets, ...inputs].flatMap((secret) => {
    const value = secret.trim();
    const lines = value.split(/\r?\n/).map((line) => line.trim()).filter((line) => !PEM_ARMOR.test(line));
    return [value, ...lines, ...base64Forms(value)];
  });
  return [...new Set(forms)].filter((form) => form.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
}

/**
 * Returns the base64 text that encodes `value` wherever it starts in a longer encoded string, such as the
 * `x-access-token:<token>` header a checkout writes. Characters that also depend on the bytes around `value` are left out.
 */
function base64Forms(value: string): string[] {
  const bytes = Buffer.from(value);
  return [0, 1, 2].map((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString('base64');
    return encoded.slice(Math.ceil((offset * 4) / 3), Math.floor((offset + bytes.length) / 3) * 4);
  });
}

/**
 * Safely parse JSON, returning null on failure.
 */
export function safeJsonParse(text: string): unknown | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Variables a child process needs to run and to reach the network through a proxy. None of them names a credential. */
export const SYSTEM_ENV = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'];

const SECRET_NAME = /(?:^|_)(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|PASSPHRASE|PAT|CREDENTIALS?|AUTH|HEADERS)(?:_|$)/i;

// Names with a secret word in them that hold a file path, an endpoint or an on/off switch.
const NON_SECRET_NAMES = new Set([
  'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH', 'INPUT_MANKI_TOKEN_URL',
]);

/**
 * Whether a variable name holds a credential: any of its underscore-separated parts is a word such as `TOKEN`, `KEY`,
 * `PASSWORD` or `HEADERS`, as in `OPENAI_API_KEY_PROD` or `GOOGLE_CREDENTIALS_JSON`.
 */
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name) && !NON_SECRET_NAMES.has(name.toUpperCase());
}

/**
 * Redact GitHub token literals from a string so they cannot leak into logs
 * or user-visible output.
 */
export function sanitizeTokens(s: string): string {
  // Stateless installation tokens are `ghs_`-prefixed JWTs, so the body can contain `.` and `-`.
  return s.replace(/\b(ghp|ghs|gho|ghu|ghr|github_pat)_[A-Za-z0-9._-]+/g, '[REDACTED]');
}

const MAX_PARSE_ERROR_CHARS = 300;

/**
 * The note a parse retry adds to its user message, so the model learns what was wrong with its reply. `shape` names
 * the JSON the system prompt asks for.
 */
export function parseRetryNote(error: unknown, shape: 'object' | 'array' = 'object'): string {
  const reason = safeTruncate(error instanceof Error ? error.message : String(error), MAX_PARSE_ERROR_CHARS);
  return `Your previous reply could not be used: ${reason}\n\n${jsonOnlyReply(shape)}`;
}

/** Returns the instruction to reply with only the JSON `shape` the system prompt describes. */
export function jsonOnlyReply(shape: 'object' | 'array' = 'object'): string {
  return `Reply with only the JSON ${shape} the system prompt describes, with no text, markdown or code fence around it.`;
}

/**
 * Sends `message` and parses the reply. When parsing throws, it sends `message` once more with a note that names
 * the parse error and the JSON `shape` it wants, and parses that reply, so a single malformed model reply does not fail
 * the stage. A second failure is thrown.
 */
export async function sendWithParseRetry<R, T>(
  message: string,
  send: (message: string) => Promise<R>,
  parse: (reply: R) => T,
  onRetry: (error: unknown) => void,
  shape: 'object' | 'array' = 'object',
): Promise<T> {
  const first = await send(message);
  let note: string;
  try {
    return parse(first);
  } catch (error) {
    onRetry(error);
    note = parseRetryNote(error, shape);
  }
  return parse(await send(`${message}\n\n${note}`));
}

/**
 * Escapes `-->` and `--!>`, which close an HTML comment, inside a JSON payload as `--\u003E` and
 * `--!\u003E`. JSON parsing turns them back into `>`.
 */
export function sanitizeHtmlCommentJson(json: string): string {
  return json.replace(/--(!?)>/g, '--$1\\u003E');
}

/**
 * Returns the lines of `body` below its last line that starts with `anchor`, or all its lines when none does or none is
 * given. Manki writes the anchor below all text that quotes code and model text, so a marker above it is quoted text.
 */
export function linesBelow(body: string, anchor?: string): string[] {
  const lines = body.split('\n');
  return anchor === undefined ? lines : lines.slice(lines.map(l => l.startsWith(anchor) && l.includes('-->')).lastIndexOf(true) + 1);
}

/**
 * Returns what Manki's own hidden marker with `opener` holds in `body`, without the opener and the close: the last line
 * that starts with `opener`, up to the first close. Manki writes each marker on a line of its own below all text of a
 * finder, a record or the PR, and JSON in a marker holds no line break or close. An earlier match is quoted text.
 * A reply does not always hold the marker, so pass `COMMENT_MARKER` as `anchor` to read only the lines below it.
 */
export function ownMarker(body: string, opener: string, anchor?: string): string | undefined {
  const line = linesBelow(body, anchor).filter(l => l.startsWith(opener) && l.includes('-->', opener.length)).at(-1);
  return line?.slice(opener.length, line.indexOf('-->', opener.length)).trimEnd();
}

/**
 * Maps `items` through `fn` with at most `limit` calls in flight, keeping the order of `items`, and passes each result
 * to `onResult` as it arrives. After a call rejects, no further call starts and the first rejection is thrown.
 */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>, onResult?: (result: R) => void): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (next < items.length && !failed) {
      const index = next++;
      try {
        results[index] = await fn(items[index]);
        onResult?.(results[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Cuts the older `##[name]` form of a workflow command, which a GitHub Actions runner reads anywhere in a line. */
export function cutLegacyCommands(text: string): string {
  return text.replace(/##\[[a-z].*$/gim, '[redacted-workflow-cmd]');
}

/**
 * Cuts the GitHub Actions workflow commands in `text`, so logging it runs none. A runner reads `::name::` only where it
 * starts a line after whitespace, and a bare `\r` ends a line as `\n` does. A control character counts as whitespace
 * here to stay on the safe side. `::` in the middle of a line, as in `std::fmt`, is kept. The prefix stops at every
 * line break `^` knows, so a long run of them takes linear time.
 */
export function sanitizeLogOutput(text: string): string {
  return cutLegacyCommands(text).replace(/^((?:(?![\r\n\u2028\u2029])[\s\p{Cc}])*)::[a-z].*$/gimu, '$1[redacted-workflow-cmd]');
}

/** A command as the Actions toolkit prints it: on a line of its own, with every line break of its text escaped. */
const TOOLKIT_COMMAND = /^::(?:add-mask|debug|endgroup|error|group|notice|save-state|set-output|warning)(?: [^\r\n]*)?::[^\r\n]*\r?\n$/;

/**
 * Returns `chunk`, one write of this process to a job log, without the workflow commands in it. Only a command the
 * toolkit prints stays, so a log line can name a title, a reason or a path from a model or a PR as it is. A line must
 * not start with such a text, since one that is a toolkit command alone would stay too.
 */
export function jobLogText(chunk: string): string {
  return TOOLKIT_COMMAND.test(chunk) ? chunk : sanitizeLogOutput(chunk);
}

/** Passes all text that `streams` print from now on through `jobLogText`. */
export function guardJobLog(...streams: NodeJS.WriteStream[]): void {
  for (const stream of streams) {
    const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    // `@actions/core` and `console` print each log line as one string through `process.stdout` or `process.stderr`.
    stream.write = ((chunk: unknown, ...rest: unknown[]) => write(typeof chunk === 'string' ? jobLogText(chunk) : chunk, ...rest)) as typeof stream.write;
  }
}
