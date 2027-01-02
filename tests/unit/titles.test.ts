import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { headWindow, tailWindow } from '../../src/shared/text.js';
import {
  resolveTaskTitle,
  stripConventionalPrefix,
  summarizeRunOutput,
} from '../../src/shared/titles.js';

describe('Shared: resolveTaskTitle', () => {
  it('prefers an explicit title over the prompt and collapses its whitespace', () => {
    assert.equal(
      resolveTaskTitle('  Fix   the\tparser  ', '## Ignore this heading\n\nbody'),
      'Fix the parser'
    );
    assert.equal(
      resolveTaskTitle('Fix the parser\nand the scheduler', 'other'),
      'Fix the parser and the scheduler'
    );
    assert.equal(resolveTaskTitle('   ', '## Fix the parser'), 'Fix the parser');
  });

  it('derives the first meaningful prompt line with its Markdown markers stripped', () => {
    assert.equal(resolveTaskTitle(undefined, '## Fix the parser\n\nbody text'), 'Fix the parser');
    assert.equal(resolveTaskTitle(null, '# Fix the parser'), 'Fix the parser');
    assert.equal(resolveTaskTitle(undefined, '- Fix the parser'), 'Fix the parser');
    assert.equal(resolveTaskTitle(undefined, '* Fix the parser'), 'Fix the parser');
    assert.equal(resolveTaskTitle(undefined, '> Fix the parser'), 'Fix the parser');
    assert.equal(resolveTaskTitle(undefined, '> - Fix the parser'), 'Fix the parser');
    assert.equal(resolveTaskTitle(undefined, '1. Fix the parser'), 'Fix the parser');
    assert.equal(resolveTaskTitle(undefined, '2) Fix the parser'), 'Fix the parser');
  });

  it('never leaves half a surrogate pair where it clipped', () => {
    const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    for (const prompt of [
      '😀'.repeat(50),
      `${'word '.repeat(14)}😀 and the rest`,
      'a'.repeat(71),
    ]) {
      const title = resolveTaskTitle(undefined, prompt);
      assert.doesNotMatch(title, LONE_SURROGATE, `clipped title was ${JSON.stringify(title)}`);
      assert.ok(title.length <= 72);
    }
  });

  it('skips a fenced code block instead of titling the task from its info string', () => {
    assert.equal(
      resolveTaskTitle(undefined, '```bash\nnpm test\n```\nFix the flaky test'),
      'Fix the flaky test'
    );
    assert.equal(resolveTaskTitle(undefined, '```ts\nconst x = 1;\n```'), 'Untitled task');
    assert.equal(resolveTaskTitle(undefined, '```\nnpm test\n```'), 'Untitled task');
    assert.equal(resolveTaskTitle(undefined, '```ts\nconst x = 1;'), 'Untitled task');
  });

  it('keeps characters that only look like Markdown markers', () => {
    assert.equal(
      resolveTaskTitle(undefined, '-1 is returned for empty input'),
      '-1 is returned for empty input'
    );
    assert.equal(resolveTaskTitle(undefined, '3.14 is parsed as 3'), '3.14 is parsed as 3');
    assert.equal(resolveTaskTitle(undefined, '###Fix the parser'), '###Fix the parser');
    assert.equal(resolveTaskTitle(undefined, '**Fix** the parser'), 'Fix the parser');
  });

  it('skips blank leading lines before deriving the title', () => {
    assert.equal(resolveTaskTitle(undefined, '\n\n   \n## Fix the parser\nbody'), 'Fix the parser');
    assert.equal(resolveTaskTitle(undefined, '##\n\n-   \n'), 'Untitled task');
  });

  it('collapses whitespace in a derived title and drops trailing Markdown emphasis', () => {
    assert.equal(resolveTaskTitle(undefined, '   Fix    the    parser   '), 'Fix the parser');
    assert.equal(resolveTaskTitle(undefined, '**Fix the parser**'), 'Fix the parser');
  });

  it('clips a long title at a word boundary with a single ellipsis', () => {
    const clipped = resolveTaskTitle('Fix the parser and the scheduler', 'ignored', 20);

    assert.equal(clipped, 'Fix the parser and…');
    assert.equal(clipped.endsWith('…'), true);
    assert.equal(clipped.includes('...'), false);
    assert.equal(clipped.length <= 20, true);
  });

  it('never exceeds a custom maxLen, even for one unbroken word', () => {
    assert.equal(resolveTaskTitle('A short title', 'ignored', 8), 'A short…');
    assert.equal(resolveTaskTitle('A short title', 'ignored', 8).length, 8);

    const clippedWord = resolveTaskTitle(undefined, 'x'.repeat(30), 10);
    assert.equal(clippedWord.length, 10);
    assert.equal(clippedWord.endsWith('…'), true);
  });

  it('clips the default 72-character budget at a word boundary', () => {
    const prompt = `${'word '.repeat(20)}tail`;
    const title = resolveTaskTitle(undefined, prompt);

    assert.equal(title.length <= 72, true);
    assert.equal(title.endsWith('…'), true);
    assert.equal(/^word(?: word)*…$/.test(title), true, `unexpected clip: ${title}`);
  });

  it('falls back to Untitled task only when neither title nor prompt carries text', () => {
    for (const [title, prompt] of [
      [undefined, undefined],
      [null, null],
      ['', ''],
      ['   ', '   '],
      ['\n\t', '\n\n  \n'],
      [undefined, null],
    ] as const) {
      assert.equal(
        resolveTaskTitle(title, prompt),
        'Untitled task',
        `expected fallback for ${JSON.stringify([title, prompt])}`
      );
    }
  });

  it('strips a conventional-commit prefix from the title or the derived line', () => {
    assert.equal(
      resolveTaskTitle('fix(parser): handle the empty input', 'ignored'),
      'Handle the empty input'
    );
    assert.equal(resolveTaskTitle('feat!: drop Node 20', 'ignored'), 'Drop Node 20');
    assert.equal(resolveTaskTitle('docs: document the levers', 'ignored'), 'Document the levers');
    assert.equal(
      resolveTaskTitle(undefined, '## fix(parser): handle the empty input'),
      'Handle the empty input'
    );
  });

  it('never mistakes a sentence that opens with a type word for a prefix', () => {
    assert.equal(resolveTaskTitle('fixing the parser', 'ignored'), 'fixing the parser');
    assert.equal(resolveTaskTitle('Fix the parser', 'ignored'), 'Fix the parser');
    assert.equal(resolveTaskTitle('fixture: a value', 'ignored'), 'fixture: a value');
    assert.equal(resolveTaskTitle('docstring: x', 'ignored'), 'docstring: x');
    assert.equal(resolveTaskTitle(undefined, '3.14 is parsed as 3'), '3.14 is parsed as 3');
  });
});

describe('Shared: stripConventionalPrefix', () => {
  it('capitalises the remainder only when it opens with a lowercase letter', () => {
    assert.equal(stripConventionalPrefix('chore(deps): bump the lockfile'), 'Bump the lockfile');
    assert.equal(stripConventionalPrefix('Feat(api)!: drop Node 20'), 'Drop Node 20');
    assert.equal(
      stripConventionalPrefix('feat: `npm test` now runs on the runner'),
      '`npm test` now runs on the runner'
    );
    assert.equal(stripConventionalPrefix('test: 3 cases were missing'), '3 cases were missing');
    assert.equal(stripConventionalPrefix('ci: #42 needs a matrix'), '#42 needs a matrix');
    assert.equal(
      stripConventionalPrefix('fix(runner): verify branch removal (#47)'),
      'Verify branch removal (#47)'
    );
    assert.equal(
      stripConventionalPrefix('docs!: document sync interval'),
      'Document sync interval'
    );
    assert.equal(
      resolveTaskTitle('docs(testing): document all 37 unit test suites', ''),
      'Document all 37 unit test suites'
    );
    assert.equal(
      stripConventionalPrefix('build: "Quoted" release title'),
      '"Quoted" release title'
    );
    assert.equal(stripConventionalPrefix('docs: README only'), 'README only');
  });

  it('returns a subject with no matching prefix unchanged', () => {
    for (const subject of [
      'fixing the parser',
      'fixed: the parser',
      'fixture: a value',
      'docstring: x',
      'codestyle: two words',
      'Fix the parser',
      '3.14 is parsed as 3',
      '2. Fix the parser',
    ]) {
      assert.equal(
        stripConventionalPrefix(subject),
        subject,
        `stripped ${JSON.stringify(subject)}`
      );
    }
  });
});

describe('Shared: summarizeRunOutput', () => {
  it('returns the last sentence of the run, not the routine name', () => {
    assert.equal(
      summarizeRunOutput(
        'Reviewed the backlog.\n\nAll twelve are already triaged, nothing new to file.'
      ),
      'All twelve are already triaged, nothing new to file.'
    );
    assert.equal(summarizeRunOutput('12 open issues (>= 10 cap)'), '12 open issues (>= 10 cap)');
  });

  it('ignores the progress and marker lines the runner writes', () => {
    const output = [
      '[tool] run_command: git status',
      '[tool] run_command done (0.3s)',
      '[truncated 41 characters]',
      'No uncommitted changes, so there is nothing to clean up.',
    ].join('\n');

    assert.equal(
      summarizeRunOutput(output),
      'No uncommitted changes, so there is nothing to clean up.'
    );
  });

  it('drops the Policy Guard line and reads the sentence before it', () => {
    const output = [
      'Removed the stale lockfile and re-ran the checks.',
      '[Policy Guard] Discarded 3 uncommitted path(s) the agent left behind.',
    ].join('\n');

    assert.equal(summarizeRunOutput(output), 'Removed the stale lockfile and re-ran the checks.');
  });

  it('drops CLI warning noise the runner stamped after the agent finished', () => {
    const output = [
      'Removed the stale lockfile and re-ran the checks.',
      'warning: --mode auto is not available for this account; continuing in the default mode.',
    ].join('\n');

    assert.equal(summarizeRunOutput(output), 'Removed the stale lockfile and re-ran the checks.');
  });

  it('drops agy root-agent idle background task status lines', () => {
    const output = [
      'Added autonomy quench controls and verified all tests pass.',
      'root agent idle; waiting for 1 background task(s) to finish',
    ].join('\n');

    assert.equal(
      summarizeRunOutput(output),
      'Added autonomy quench controls and verified all tests pass.'
    );
  });

  it('renders inline Markdown as plain text instead of leaking its markers', () => {
    assert.equal(summarizeRunOutput('**Done.**'), 'Done.');
    assert.equal(summarizeRunOutput('`npm test` passes now'), 'npm test passes now');
    assert.equal(
      summarizeRunOutput('The parser is clean and [the docs](https://example.com/x) were updated'),
      'The parser is clean and the docs were updated'
    );
    assert.equal(
      summarizeRunOutput('Scaling 5 * 3 things is fine'),
      'Scaling 5 * 3 things is fine'
    );
  });

  it('walks back past a closing fragment to the last sentence worth reading', () => {
    assert.equal(summarizeRunOutput('The parser is clean.\n\nDone.'), 'The parser is clean.');
    assert.equal(summarizeRunOutput('Clean.'), 'Clean.');
  });

  it('keeps the last bullet when the run closes on a list', () => {
    assert.equal(
      summarizeRunOutput('Swept the tree:\n\n- checked the docs\n- no stale TODOs remain'),
      'no stale TODOs remain'
    );
  });

  it('drops fenced body, ANSI colour and rule lines', () => {
    const output = [
      '\u001B[32mNothing to change.\u001B[0m',
      '---',
      '```',
      'No diff produced',
      '```',
    ].join('\n');

    assert.equal(summarizeRunOutput(output), 'Nothing to change.');
  });

  it('keeps the prose that follows a closing fence', () => {
    const output = ['```', 'npm test -- --watch', '```', 'The parser is clean again.'].join('\n');

    assert.equal(summarizeRunOutput(output), 'The parser is clean again.');
  });

  it('keeps the prose after a fence that opened before the tail window', () => {
    const output = [
      'Reviewed the backlog.',
      '```',
      'x'.repeat(4300),
      '```',
      'All twelve are already triaged, nothing new to file.',
    ].join('\n');

    assert.equal(
      summarizeRunOutput(output),
      'All twelve are already triaged, nothing new to file.'
    );
  });

  it('keeps the first complete line when the 4000-char cut lands on a line boundary', () => {
    const body = ['```', 'All twelve are already triaged, nothing new to file.'].join('\n');
    const afterBoundary = `${body}\n${' '.repeat(4000 - body.length - 1)}`;
    const output = `Header.\n\`\`\`\n${'x'.repeat(100)}\n${afterBoundary}`;

    assert.equal(output.slice(-4000), afterBoundary);
    assert.equal(
      summarizeRunOutput(output),
      'All twelve are already triaged, nothing new to file.'
    );
  });

  it('keeps the first complete sentence when it starts right after a 4000-char cut boundary', () => {
    const line = 'Only summary line remaining in tail window.';
    const afterBoundary = `${line}\n${' '.repeat(4000 - line.length - 1)}`;
    const output = `Earlier sentence that should not win.\n${afterBoundary}`;

    assert.equal(output.slice(-4000), afterBoundary);
    assert.equal(summarizeRunOutput(output), line);
  });

  it('falls back to the earlier prose when the tail window never leaves a block', () => {
    const output = ['The scheduler is still healthy.', '```', 'log line here\n'.repeat(400)].join(
      '\n'
    );

    assert.equal(summarizeRunOutput(output), 'The scheduler is still healthy.');
  });

  it('clips to the budget without splitting a surrogate pair', () => {
    const summary = summarizeRunOutput(`${'word '.repeat(40)}tail`, 40);
    assert.equal(summary !== undefined && summary.length <= 40, true);
    assert.equal(summary?.endsWith('…'), true);

    // Put a 2-unit astral character across the cut boundary (budget = 39 -> high surrogate at index 38).
    const astral = summarizeRunOutput(`${'a'.repeat(38)}🚀tail`, 40);
    assert.equal(astral, `${'a'.repeat(38)}…`);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(astral ?? ''), false);
  });

  it('drops runner markers and CLI noise while stripping Markdown in the same line', () => {
    const output = [
      'No new inaccuracies were found outside **Issue `#1`** and [PR #4](https://github.com/OtterBoops/agylity/pull/4).',
      '[Policy Guard] Autonomous PR suppressed: PR policy is issues_only',
      'warning: --mode auto is not available for this account; continuing in the default mode.',
    ].join('\n');

    assert.equal(
      summarizeRunOutput(output),
      'No new inaccuracies were found outside Issue #1 and PR #4.'
    );
  });

  it('reports nothing for a run that stored no output', () => {
    for (const output of [undefined, null, '', '   \n\n  ', '[tool] run_command done (1.0s)']) {
      assert.equal(
        summarizeRunOutput(output),
        undefined,
        `unexpected for ${JSON.stringify(output)}`
      );
    }
  });
});

const EMOJI = '😀';
const STRADDLING = `a${EMOJI.repeat(5)}`;

describe('Shared: tailWindow', () => {
  it('stays within the cap when the cut lands on a low surrogate', () => {
    // cap 9 cuts on the low half of the second pair; keeping the pair would return 10 units.
    const result = tailWindow(STRADDLING, 9);
    assert.ok(result.length <= 9, `length ${result.length}`);
    assert.equal(result, EMOJI.repeat(4));
  });

  it('drops the pair at every cap and never starts on a lone low surrogate', () => {
    for (let cap = 0; cap <= STRADDLING.length; cap += 1) {
      const result = tailWindow(STRADDLING, cap);
      assert.ok(result.length <= cap, `cap ${cap} returned ${result.length} units`);
      const head = result.charCodeAt(0);
      assert.ok(!(head >= 0xdc00 && head <= 0xdfff), `cap ${cap} starts on a lone low surrogate`);
    }
  });

  it('leaves the non-surrogate path unchanged', () => {
    assert.equal(tailWindow('abc', 2), 'bc');
    assert.equal(tailWindow('abc', 3), 'abc');
    assert.equal(tailWindow('abc', 10), 'abc');
    assert.equal(tailWindow('abc', 0), '');
    assert.equal(tailWindow('', 0), '');
  });
});

describe('Shared: headWindow', () => {
  it('stays within the cap when the cut lands on a high surrogate', () => {
    // STRADDLING is 'a' (1) + 5 * emoji (10) = 11 units; cap 2 cuts after the first high surrogate.
    const result = headWindow(STRADDLING, 2);
    assert.ok(result.length <= 2, `length ${result.length}`);
    assert.equal(result, 'a');
  });

  it('drops the pair at every cap and never ends on a lone high surrogate', () => {
    for (let cap = 0; cap <= STRADDLING.length; cap += 1) {
      const result = headWindow(STRADDLING, cap);
      assert.ok(result.length <= cap, `cap ${cap} returned ${result.length} units`);
      if (result.length > 0) {
        const tail = result.charCodeAt(result.length - 1);
        assert.ok(!(tail >= 0xd800 && tail <= 0xdbff), `cap ${cap} ends on a lone high surrogate`);
      }
    }
  });

  it('leaves the non-surrogate path unchanged', () => {
    assert.equal(headWindow('abc', 2), 'ab');
    assert.equal(headWindow('abc', 3), 'abc');
    assert.equal(headWindow('abc', 10), 'abc');
    assert.equal(headWindow('abc', 0), '');
    assert.equal(headWindow('abc', -1), '');
    assert.equal(headWindow('', 0), '');
  });
});
