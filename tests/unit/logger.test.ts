import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../../src/logs/logger.js';
import { createBufferSink, createMemorySink } from '../e2e/harness/index.js';
import { LogBuffer, installConsoleTee } from '../../src/logs/buffer.js';
import { collectConfigSecrets } from '../../src/cli/main.js';

describe('Universal Logger', () => {
  it('formats messages with timestamps, levels, and argument interpolation', () => {
    const memory = createMemorySink();
    const log = createLogger({ minLevel: 'debug', sinks: [memory.sink] });

    log.info('System online: %s, port %d', 'agylity', 3000);
    assert.equal(memory.records.length, 1);
    const rec = memory.records[0]!;
    assert.equal(rec.level, 'info');
    assert.equal(rec.formatted, 'System online: agylity, port 3000');
    assert.ok(rec.timestamp.includes('T'));
  });

  it('filters messages below configured minLevel', () => {
    const memory = createMemorySink();
    const log = createLogger({ minLevel: 'warn', sinks: [memory.sink] });

    log.debug('hidden debug');
    log.info('hidden info');
    log.warn('visible warning');
    log.error('visible error');

    assert.equal(memory.records.length, 2);
    assert.equal(memory.records[0]!.level, 'warn');
    assert.equal(memory.records[1]!.level, 'error');

    log.setLevel('debug');
    log.debug('now visible debug');
    assert.equal(memory.records.length, 3);
    assert.equal(memory.records[2]!.level, 'debug');
  });

  it('prefixes child logger namespaces cleanly and avoids double-tagging', () => {
    const memory = createMemorySink();
    const root = createLogger({ minLevel: 'debug', sinks: [memory.sink] });
    const sentry = root.child('sentry');
    const rpc = sentry.child('rpc');

    root.info('root message');
    sentry.info('probing endpoint');
    sentry.info('[sentry] already tagged');
    rpc.warn('fallback port triggered');

    assert.equal(memory.records.length, 4);
    assert.equal(memory.records[0]!.formatted, 'root message');
    assert.equal(memory.records[1]!.formatted, '[sentry] probing endpoint');
    assert.equal(memory.records[2]!.formatted, '[sentry] already tagged');
    assert.equal(memory.records[3]!.formatted, '[sentry:rpc] fallback port triggered');
  });

  it('allows adding, removing, and clearing sinks dynamically', () => {
    const mem1 = createMemorySink();
    const mem2 = createMemorySink();
    const log = createLogger({ sinks: [mem1.sink] });

    log.info('msg 1');
    assert.equal(mem1.records.length, 1);
    assert.equal(mem2.records.length, 0);

    const unsubscribe = log.addSink(mem2.sink);
    log.info('msg 2');
    assert.equal(mem1.records.length, 2);
    assert.equal(mem2.records.length, 1);

    unsubscribe();
    log.info('msg 3');
    assert.equal(mem1.records.length, 3);
    assert.equal(mem2.records.length, 1);

    log.clearSinks();
    log.info('msg 4');
    assert.equal(mem1.records.length, 3);
    assert.equal(mem2.records.length, 1);
  });

  it('isolates faulty sinks so one throwing sink never crashes execution or drops others', () => {
    const healthyMem = createMemorySink();
    const faultySink = () => {
      throw new Error('Disk full');
    };

    const log = createLogger({ sinks: [faultySink, healthyMem.sink] });

    assert.doesNotThrow(() => {
      log.info('resilient log entry');
    });

    assert.equal(healthyMem.records.length, 1);
    assert.equal(healthyMem.records[0]!.formatted, 'resilient log entry');
  });

  it('plugs directly into LogBuffer via createBufferSink and redacts secrets', () => {
    const buffer = new LogBuffer(10, () => ['supersecret123']);
    const log = createLogger({
      namespace: 'auth',
      sinks: [createBufferSink(buffer)],
    });

    log.warn('Attempt with password supersecret123');
    const entries = buffer.since(0);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.level, 'warn');
    assert.ok(entries[0]!.message.includes('[auth]'));
    assert.ok(entries[0]!.message.includes('[redacted]'));
    assert.ok(!entries[0]!.message.includes('supersecret123'));
  });

  it('redacts configured secrets regardless of length (5-character token)', () => {
    const buffer = new LogBuffer(10, () => ['abcde']);
    buffer.push('info', 'authorization token abcde supplied');
    const entries = buffer.since(0);
    assert.equal(entries.length, 1);
    assert.ok(!entries[0]!.message.includes('abcde'));
    assert.ok(entries[0]!.message.includes('[redacted]'));
  });

  it('redacts the percent-encoded form of a secret embedded in a URL', () => {
    const secret = 'ab+cd/ef=gh ij';
    const encoded = encodeURIComponent(secret); // ab%2Bcd%2Fef%3Dgh%20ij
    const buffer = new LogBuffer(10, () => [secret]);
    buffer.push('info', `callback https://hooks.example.com/x/${encoded} delivered`);
    const entries = buffer.since(0);
    assert.equal(entries.length, 1);
    assert.ok(!entries[0]!.message.includes(encoded));
    assert.ok(entries[0]!.message.includes('[redacted]'));
  });

  it('redacts a credentialed value whole when a scheme or quotes follow the keyword', () => {
    const buffer = new LogBuffer(10, () => []);
    buffer.push('info', 'token: Bearer abcdef1234567890XYZ');
    buffer.push('warn', 'password: "my secret pass"');
    buffer.push('error', "secret='two words here'");

    const [bearer, quotedDouble, quotedSingle] = buffer.since(0);

    assert.equal(bearer!.message, 'token: Bearer [redacted]');
    assert.equal(quotedDouble!.message, 'password: "[redacted]"');
    assert.equal(quotedSingle!.message, "secret='[redacted]'");
  });

  it('redacts an unquoted keyword credential whole, past its first space', () => {
    const buffer = new LogBuffer(10, () => []);
    buffer.push('warn', 'password: two words');
    buffer.push('warn', 'x-codeium-csrf-token: secret value');

    const [password, csrf] = buffer.since(0);

    assert.equal(password!.message, 'password: [redacted]');
    assert.equal(csrf!.message, 'x-codeium-csrf-token: [redacted]');
  });

  it('redacts a quoted value that itself carries a scheme', () => {
    const buffer = new LogBuffer(10, () => []);
    buffer.push('info', 'csrf_token="Bearer abcdef1234567890XYZ"');
    const [entry] = buffer.since(0);
    assert.equal(entry!.message, 'csrf_token="[redacted]"');
  });

  it('redacts an Authorization credential while keeping the header name', () => {
    const buffer = new LogBuffer(10, () => []);
    buffer.push(
      'error',
      'fetch failed: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln'
    );
    buffer.push('warn', 'retry with Bearer ghp_barebearertoken123456');

    const [headerEntry, bareEntry] = buffer.since(0);

    assert.ok(headerEntry!.message.includes('Authorization'));
    assert.ok(headerEntry!.message.includes('[redacted]'));
    assert.equal(headerEntry!.message.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(bareEntry!.message.includes('ghp_barebearertoken123456'), false);
    assert.ok(bareEntry!.message.includes('[redacted]'));
  });

  it('redacts escaped quotes in JSON values and quoted multi-word Authorization headers', () => {
    const buffer = new LogBuffer(10, () => []);
    buffer.push('warn', '{"password":"foo\\"bar"}');
    buffer.push('warn', "secret='escaped\\'tail'");
    buffer.push('error', '{"Authorization": "Bearer multi word secret"}');
    buffer.push('error', "Proxy-Authorization='Custom scheme tail'");
    buffer.push('error', 'Authorization: "quoted\\"inner tail"');

    const [jsonPw, singleEsc, jsonAuth, proxyAuth, escapedAuth] = buffer.since(0);

    assert.equal(jsonPw!.message, '{"password":"[redacted]"}');
    assert.equal(singleEsc!.message, "secret='[redacted]'");
    assert.equal(jsonAuth!.message, '{"Authorization": "[redacted]"}');
    assert.equal(proxyAuth!.message, "Proxy-Authorization='[redacted]'");
    assert.equal(escapedAuth!.message, 'Authorization: "[redacted]"');
  });

  it('pages forward from a cursor instead of skipping to the newest lines', () => {
    const buffer = new LogBuffer(10, () => []);
    for (let i = 1; i <= 5; i += 1) buffer.push('info', `line ${i}`);

    const firstPage = buffer.since(2, 'debug', 2);
    assert.deepEqual(
      firstPage.map((entry) => entry.id),
      [3, 4]
    );

    const secondPage = buffer.since(4, 'debug', 2);
    assert.deepEqual(
      secondPage.map((entry) => entry.id),
      [5]
    );

    const initialLoad = buffer.since(0, 'debug', 2);
    assert.deepEqual(
      initialLoad.map((entry) => entry.id),
      [4, 5]
    );
  });

  it('returns an empty array from since() when limit is zero', () => {
    const buffer = new LogBuffer(10, () => []);
    buffer.push('info', 'first');
    buffer.push('info', 'second');
    assert.deepEqual(buffer.since(0, 'debug', 0), []);
    assert.equal(buffer.since(0, 'debug', 1).length, 1);
    assert.equal(buffer.since(0, 'debug', 5).length, 2);
  });

  it('redacts console output before it reaches stdout so stdout matches the buffer', () => {
    const buffer = new LogBuffer(10, () => ['supersecret123']);
    const captured: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]): void => {
      captured.push(args.map((a) => String(a)).join(' '));
    };

    const uninstall = installConsoleTee(buffer);
    try {
      console.log('sending supersecret123 to webhook');
    } finally {
      uninstall();
      console.log = originalLog;
    }

    assert.equal(captured.length, 1);
    assert.ok(!captured[0]!.includes('supersecret123'));
    assert.ok(captured[0]!.includes('[redacted]'));
  });

  it('collects and redacts v10 destination credentials in LogBuffer', () => {
    const secrets = collectConfigSecrets(
      {
        destinations: [
          {
            id: 'discord-1',
            type: 'discord',
            label: 'Discord Bot',
            enabled: true,
            pingOwner: true,
            config: {
              token: 'discord-bot-secret-value-999',
              channelId: '1234567890',
            },
          },
          {
            id: 'webhook-1',
            type: 'webhook',
            label: 'Webhook Obj',
            enabled: true,
            pingOwner: false,
            config: {
              url: 'https://hooks.example.test/services/hookTokenSegment123?apiKey=querySecret456',
              secret: 'hmac-signing-secret-abc',
              customHeaders: { 'X-Api-Key': 'header-secret-obj-789' },
            },
          },
          {
            id: 'webhook-2',
            type: 'webhook',
            label: 'Webhook Json',
            enabled: true,
            pingOwner: false,
            config: {
              customHeaders: JSON.stringify({ 'X-Custom-Auth': 'header-secret-json-321' }),
            },
          },
        ],
      },
      {}
    );

    const buffer = new LogBuffer(10, () => secrets);
    buffer.push(
      'error',
      'failed discord-bot-secret-value-999 hookTokenSegment123 querySecret456 hmac-signing-secret-abc header-secret-obj-789 header-secret-json-321'
    );

    const [entry] = buffer.since(0);
    assert.ok(entry);
    for (const leaked of [
      'discord-bot-secret-value-999',
      'hookTokenSegment123',
      'querySecret456',
      'hmac-signing-secret-abc',
      'header-secret-obj-789',
      'header-secret-json-321',
    ]) {
      assert.ok(!entry.message.includes(leaked), `expected ${leaked} to be redacted`);
    }
  });
});
