import * as core from '@actions/core';

import { truncate, formatDuration, guardJobLog, isSecretName, mapWithConcurrency, ownMarker, redactSecrets, registerSecret, safeJsonParse, safeTruncate, sanitizeTokens, sendWithParseRetry, withMarkers } from './utils';

jest.mock('@actions/core');

describe('utils', () => {
  describe('truncate', () => {
    it('returns the original string if within maxLength', () => {
      expect(truncate('hello', 10)).toBe('hello');
    });

    it('returns the original string if exactly maxLength', () => {
      expect(truncate('hello', 5)).toBe('hello');
    });

    it('truncates and appends "..." when string exceeds maxLength', () => {
      expect(truncate('hello world', 8)).toBe('hello...');
    });

    it('handles empty strings', () => {
      expect(truncate('', 5)).toBe('');
    });
  });

  describe('safeTruncate', () => {
    it('returns text unchanged when shorter than max', () => {
      expect(safeTruncate('hello', 10)).toBe('hello');
    });

    it('truncates normal text at boundary', () => {
      expect(safeTruncate('hello world', 5)).toBe('hello...');
    });

    it('avoids splitting a surrogate pair at the boundary', () => {
      // U+1F600 (grinning face) is a surrogate pair: 😀
      const text = 'ab\u{1F600}cd';
      const result = safeTruncate(text, 3);
      expect(result).toBe('ab...');
    });
  });

  describe('formatDuration', () => {
    it('formats sub-second durations', () => {
      expect(formatDuration(500)).toBe('500ms');
      expect(formatDuration(0)).toBe('0ms');
    });

    it('formats durations in seconds', () => {
      expect(formatDuration(1000)).toBe('1s');
      expect(formatDuration(45000)).toBe('45s');
    });

    it('formats durations in minutes and seconds', () => {
      expect(formatDuration(60000)).toBe('1m 0s');
      expect(formatDuration(90000)).toBe('1m 30s');
      expect(formatDuration(125000)).toBe('2m 5s');
      expect(formatDuration(3_599_400)).toBe('59m 59s');
    });

    it('formats an hour or more in hours and minutes, and rounds to the second', () => {
      expect(formatDuration(3_600_000)).toBe('1h 0m');
      expect(formatDuration(11_112_000)).toBe('3h 5m');
      expect(formatDuration(1500)).toBe('2s');
      expect(formatDuration(59_600)).toBe('1m 0s');
    });

    it('works with values passed through a helper', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const durations: any[] = [100, 2000, 65000];
      const results = durations.map((d) => formatDuration(d));
      expect(results).toEqual(['100ms', '2s', '1m 5s']);
    });
  });

  describe('safeJsonParse', () => {
    it('parses valid JSON', () => {
      expect(safeJsonParse('{"key": "value"}')).toEqual({ key: 'value' });
    });

    it('parses JSON arrays', () => {
      expect(safeJsonParse('[1, 2, 3]')).toEqual([1, 2, 3]);
    });

    it('parses JSON primitives', () => {
      expect(safeJsonParse('"hello"')).toBe('hello');
      expect(safeJsonParse('42')).toBe(42);
      expect(safeJsonParse('true')).toBe(true);
      expect(safeJsonParse('null')).toBeNull();
    });

    it('returns null for invalid JSON', () => {
      expect(safeJsonParse('not json')).toBeNull();
      expect(safeJsonParse('{broken')).toBeNull();
      expect(safeJsonParse('')).toBeNull();
    });
  });

  describe('isSecretName', () => {
    it('matches a secret word as any part of the name, except the names that hold a path, an endpoint or a switch', () => {
      for (const name of ['GITHUB_TOKEN', 'OPENAI_API_KEY_PROD', 'GOOGLE_CREDENTIALS_JSON', 'ANTHROPIC_CUSTOM_HEADERS', 'db_password', 'AUTH', 'AWS_SECRET_FILE_KEY', 'AWS_WEB_IDENTITY_TOKEN_FILE_2', 'INPUT_MANKI_TOKEN']) {
        expect([name, isSecretName(name)]).toEqual([name, true]);
      }
      for (const name of [
        'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI',
        'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH', 'INPUT_MANKI_TOKEN_URL',
        'MAX_THINKING_TOKENS', 'KEYBOARD_LAYOUT', 'PATH', 'MONKEY_PATCH',
      ]) {
        expect([name, isSecretName(name)]).toEqual([name, false]);
      }
    });
  });

  describe('redactSecrets', () => {
    afterEach(() => {
      delete process.env.INPUT_OPENAI_API_KEY;
      delete process.env.INPUT_CONFIG_PATH;
      delete process.env.INPUT_GEMINI_API_KEY;
      delete process.env.INPUT_MANKI_TOKEN_URL;
    });

    it('redacts registered values and secret action inputs, and masks registered values in the log', () => {
      registerSecret('minted-app-token-1');
      process.env.INPUT_OPENAI_API_KEY = 'sk-openai-input-key';
      process.env.INPUT_CONFIG_PATH = '.github/manki-config.yml';
      process.env.INPUT_MANKI_TOKEN_URL = 'https://manki-api.example/token';

      expect(redactSecrets('a minted-app-token-1 b sk-openai-input-key c .github/manki-config.yml https://manki-api.example/token'))
        .toBe('a [REDACTED] b [REDACTED] c .github/manki-config.yml https://manki-api.example/token');
      expect(core.setSecret).toHaveBeenCalledWith('minted-app-token-1');
    });

    it('leaves values too short to tell from ordinary words', () => {
      process.env.INPUT_GEMINI_API_KEY = 'short';
      expect(redactSecrets('a short reply')).toBe('a short reply');
    });

    it('redacts each line of a multi-line value, but not the armor lines of a private key', () => {
      registerSecret('-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretline\n-----END RSA PRIVATE KEY-----');
      expect(redactSecrets('the line MIIEpAIBAAKCAQEAsecretline leaked')).toBe('the line [REDACTED] leaked');
      expect(redactSecrets('-----BEGIN RSA PRIVATE KEY-----')).toBe('-----BEGIN RSA PRIVATE KEY-----');
    });

    // Only the characters that also encode `x-access-token:`, the prefix or the token's last partial group are kept.
    it.each([
      ['', 'eC1hY2Nlc3MtdG9rZW46[REDACTED]ZW4='],
      ['a', 'eC1hY2Nlc3MtdG9rZW46YW[REDACTED]'],
      ['ab', 'eC1hY2Nlc3MtdG9rZW46YWJ[REDACTED]bg=='],
    ])('redacts a value inside base64 text after the prefix %p', (prefix, expected) => {
      registerSecret('ghs_checkoutHeaderToken');
      const header = Buffer.from(`x-access-token:${prefix}ghs_checkoutHeaderToken`).toString('base64');
      expect(redactSecrets(`AUTHORIZATION: basic ${header}`)).toBe(`AUTHORIZATION: basic ${expected}`);
    });
  });

  describe('sanitizeTokens', () => {
    it('redacts ghp_ tokens', () => {
      expect(sanitizeTokens('token: ghp_ABCDEF123')).toBe('token: [REDACTED]');
    });

    it('redacts ghs_ tokens, including stateless JWT-format ones', () => {
      expect(sanitizeTokens('ghs_ABCDEF123')).toBe('[REDACTED]');
      expect(sanitizeTokens('auth ghs_eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxMjMifQ.c2ln-YXR1cmVfXw failed')).toBe('auth [REDACTED] failed');
    });

    it('redacts ghu_ and ghr_ tokens', () => {
      expect(sanitizeTokens('ghu_ABCDEF123 ghr_ABCDEF456')).toBe('[REDACTED] [REDACTED]');
    });

    it('redacts gho_ tokens', () => {
      expect(sanitizeTokens('gho_ABCDEF123')).toBe('[REDACTED]');
    });

    it('redacts github_pat_ tokens', () => {
      expect(sanitizeTokens('github_pat_ABCDEF123')).toBe('[REDACTED]');
    });

    it('redacts tokens embedded in URLs', () => {
      expect(sanitizeTokens('https://x:ghp_TOKEN@host')).toBe('https://x:[REDACTED]@host');
    });

    it('leaves strings with no token unchanged', () => {
      expect(sanitizeTokens('no token here')).toBe('no token here');
    });

    it('redacts multiple tokens in one string', () => {
      const result = sanitizeTokens('a=ghp_TOKEN1 b=ghs_TOKEN2');
      expect(result).toBe('a=[REDACTED] b=[REDACTED]');
    });
  });

  describe('withMarkers', () => {
    it('keeps the body first and puts each marker on its own line after a blank line', () => {
      expect(withMarkers('**Done.**', '<!-- a -->', '<!-- b -->')).toBe('**Done.**\n\n<!-- a -->\n<!-- b -->');
    });
  });
});

describe('ownMarker', () => {
  it('reads the last line that starts with the opener, up to its first close', () => {
    const body = ['Text quoting <!-- manki:note:mid-line -->', '```suggestion', '<!-- manki:note:quoted -->', '<!-- manki-finding: {"title":"quoted"} -->', '```', '',
      '<!-- manki:blocker:own -->', '<!-- manki-finding: {"title":"<!-- manki:note:in-json --\\u003E","line":3} -->'].join('\n');
    expect(ownMarker(body, '<!-- manki:')).toBe('blocker:own');
    expect(ownMarker(body, '<!-- manki-finding: ')).toBe('{"title":"<!-- manki:note:in-json --\\u003E","line":3}');
    expect(ownMarker(body.replace(/\n/g, '\r\n'), '<!-- manki:')).toBe('blocker:own');
    expect(ownMarker('<!-- manki:blocker:own --> **Blocker**: with text after it', '<!-- manki:')).toBe('blocker:own');
    // A thread comment has always ended with its marker, also in the layout from before the finding data, so a marker
    // quoted in its fix is not the last one.
    const old = ['\u{1F6AB} **Blocker**: Old title', '', 'Text.', '', '```suggestion', '<!-- manki:note:quoted -->', '```', '',
      '<details>', '<summary>AI context</summary>', '', '```json', '{', '  "fix": "<!-- manki:note:quoted -->"', '}', '```', '</details>', '', '<!-- manki:blocker:Old-title -->'].join('\n');
    expect(ownMarker(old, '<!-- manki:')).toBe('blocker:Old-title');
    // A JSON value keeps its line and paragraph separators, which break no line.
    expect(ownMarker('<!-- manki-finding: {"title":"a\u2028b\u2029c"} -->', '<!-- manki-finding: ')).toBe('{"title":"a\u2028b\u2029c"}');
    // A reply can lack the marker, so with an anchor only the lines below the last anchor line are read.
    const reply = ['This came up again.', '```', '<!-- manki -->', '<!-- manki-fixed:quoted -->', '```', '', '<!-- manki -->'];
    expect(ownMarker(reply.join('\n'), '<!-- manki-fixed:')).toBe('quoted');
    expect(ownMarker(reply.join('\n'), '<!-- manki-fixed:', '<!-- manki -->')).toBeUndefined();
    expect(ownMarker([...reply, '<!-- manki-fixed:own -->'].join('\r\n'), '<!-- manki-fixed:', '<!-- manki -->')).toBe('own');
    expect(ownMarker('<!-- manki-fixed:no-anchor -->', '<!-- manki-fixed:', '<!-- manki -->')).toBe('no-anchor');
  });

  it('finds no marker that is not on a line of its own or never closes', () => {
    expect(ownMarker('Text <!-- manki:blocker:mid-line -->', '<!-- manki:')).toBeUndefined();
    expect(ownMarker('<!-- manki:blocker:open', '<!-- manki:')).toBeUndefined();
    expect(ownMarker('', '<!-- manki:')).toBeUndefined();
  });
});

describe('sendWithParseRetry', () => {
  it('sends the message again with a note naming the parse error, and returns the parsed second reply', async () => {
    const send = jest.fn<Promise<string>, [string]>().mockResolvedValueOnce('**Verdict:** READY').mockResolvedValueOnce('{"ok":true}');
    const onRetry = jest.fn();
    const result = await sendWithParseRetry('Review this.', send, reply => JSON.parse(reply) as { ok: boolean }, onRetry);
    expect(result).toEqual({ ok: true });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('Review this.');
    expect(send.mock.calls[1][0]).toMatch(/^Review this\.\n\nYour previous reply could not be used: Unexpected token '\*'/);
    expect(send.mock.calls[1][0]).toMatch(/\n\nReply with only the JSON object the system prompt describes, with no text, markdown or code fence around it\.$/);
  });

  it('sends once when the first reply parses, cuts a long parse error, and throws a second failure', async () => {
    const send = jest.fn<Promise<string>, [string]>().mockResolvedValue('{}');
    await sendWithParseRetry('m', send, reply => reply, jest.fn());
    expect(send).toHaveBeenCalledTimes(1);

    send.mockReset().mockResolvedValue('nope');
    const failing = () => { throw new Error('x'.repeat(1000)); };
    await expect(sendWithParseRetry('m', send, failing, jest.fn())).rejects.toThrow('x'.repeat(1000));
    expect(send.mock.calls[1][0]).toContain(`${'x'.repeat(300)}...\n\n`);
    expect(send.mock.calls[1][0]).not.toContain('x'.repeat(301));
  });
});

describe('mapWithConcurrency', () => {
  it('keeps the order and runs at most `limit` calls at once', async () => {
    let running = 0;
    let peak = 0;
    const results = await mapWithConcurrency([5, 1, 4, 2, 3, 0], 2, async n => {
      running++;
      peak = Math.max(peak, running);
      await new Promise(resolve => setTimeout(resolve, n));
      running--;
      return n * 10;
    });
    expect(results).toEqual([50, 10, 40, 20, 30, 0]);
    expect(peak).toBe(2);
    expect(await mapWithConcurrency([], 4, async n => n)).toEqual([]);
  });

  it('starts no further call after one rejects', async () => {
    const started: number[] = [];
    await expect(mapWithConcurrency([1, 2, 3, 4, 5], 2, async n => {
      started.push(n);
      if (n === 1) throw new Error('slice 1 failed');
      await new Promise(resolve => setTimeout(resolve, 5));
      return n;
    })).rejects.toThrow('slice 1 failed');
    expect(started).toEqual([1, 2]);
  });
});

describe('guardJobLog', () => {
  it('cuts the commands planted in a log line, and passes those of the toolkit', () => {
    const toolkit = jest.requireActual<typeof core>('@actions/core');
    const printed: string[] = [];
    const writes = [process.stdout, process.stderr].map(stream => jest.spyOn(stream, 'write').mockImplementation(chunk => { printed.push(String(chunk)); return true; }));
    const files = { GITHUB_OUTPUT: process.env.GITHUB_OUTPUT, GITHUB_STATE: process.env.GITHUB_STATE };
    for (const name of Object.keys(files)) delete process.env[name];
    const lines = (print: () => void) => {
      printed.length = 0;
      print();
      return printed.join('').trimEnd().split('\n');
    };
    try {
      guardJobLog(process.stdout, process.stderr);
      const cut = '[redacted-workflow-cmd]';
      for (const [text, shown] of [
        ['Folded "Title\n::stop-commands::x" into it', ['Folded "Title', cut]], ['Title\r \t::add-mask::x', [`Title\r \t${cut}`]], ['Title\n::warning::x\n', ['Title', cut]],
        ['One line with ##[stop-commands]x', [`One line with ${cut}`]], ['::stop-commands::x', [cut]], ['::debug::x\n::stop-commands::y', [cut, cut]], ['`std::fmt` in src/a.rs', ['`std::fmt` in src/a.rs']],
      ] as const) {
        expect([text, lines(() => toolkit.info(text))]).toEqual([text, shown]);
        expect([text, lines(() => process.stderr.write(`${text}\n`))]).toEqual([text, shown]);
      }

      const planted = 'Text\n::stop-commands::x';
      for (const [print, shown] of [
        [() => toolkit.warning(planted), '::warning::Text%0A::stop-commands::x'], [() => toolkit.error(planted, { file: 'src/a.ts', startLine: 1 }), '::error file=src/a.ts,line=1::Text%0A::stop-commands::x'],
        [() => toolkit.notice('Text'), '::notice::Text'], [() => toolkit.debug('Text'), '::debug::Text'], [() => toolkit.setSecret('Two\nlines'), '::add-mask::Two%0Alines'],
        [() => toolkit.startGroup('Text'), '::group::Text'], [() => toolkit.endGroup(), '::endgroup::'], [() => toolkit.saveState('a', 'b'), '::save-state name=a::b'], [() => toolkit.setOutput('a', 'b'), '::set-output name=a::b'],
      ] as const) expect(lines(print).at(-1)).toBe(shown);
    } finally {
      writes.forEach(write => write.mockRestore());
      for (const [name, value] of Object.entries(files)) if (value !== undefined) process.env[name] = value;
    }
  });
});
