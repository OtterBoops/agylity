import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedCloneUrl, isHttpUrl } from '../../src/shared/urls.js';

describe('Shared: isHttpUrl', () => {
  it('accepts only web URLs', () => {
    assert.equal(isHttpUrl('https://github.com/OtterBoops/agylity/pull/7'), true);
    assert.equal(isHttpUrl('http://127.0.0.1:8484/x'), true);
    assert.equal(isHttpUrl('  https://example.com  '), true);
  });

  it('refuses every scheme that would execute or read locally', () => {
    for (const value of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'vbscript:msgbox(1)',
      'ftp://example.com/x',
      '//evil.example/x',
      '/relative/path',
      'not a url',
      '',
      '   ',
    ]) {
      assert.equal(isHttpUrl(value), false, value);
    }
  });

  it('refuses anything that is not a string', () => {
    for (const value of [undefined, null, 42, {}, [], true]) {
      assert.equal(isHttpUrl(value), false, String(value));
    }
  });
});

describe('Shared: isAllowedCloneUrl', () => {
  it('accepts https, ssh, and SCP-style git@ remote URLs', () => {
    for (const value of [
      'https://github.com/OtterBoops/agylity.git',
      'https://github.com/OtterBoops/agylity/',
      '  https://example.invalid/example.git  ',
      'ssh://git@github.com/OtterBoops/agylity.git',
      'ssh://git.example.com:2222/team/repo.git',
      'git@github.com:OtterBoops/agylity.git',
      'git@gitlab.internal:group/sub/repo.git',
    ]) {
      assert.equal(isAllowedCloneUrl(value), true, value);
    }
  });

  it('refuses local paths, dangerous transports, plaintext protocols, and option-like hosts', () => {
    for (const value of [
      'file:///etc/passwd',
      'file://localhost/repos/agylity',
      '/repos/agylity',
      './relative/repo',
      '../relative/repo',
      'ext::sh -c id% >&2',
      'ext::sh%20-c%20id',
      'fd::17/repo',
      'http://github.com/OtterBoops/agylity.git',
      'git://github.com/OtterBoops/agylity.git',
      'ftp://example.com/repo.git',
      'ssh://-oProxyCommand=id@github.com/repo.git',
      'ssh://-oProxyCommand=id/repo.git',
      'git@-evil.com:repo.git',
      '-git@github.com:repo.git',
      'git@github.com:',
      'git@github.com::foo',
      'https://',
      'https://github.com/owner/repo with spaces',
      'https://token@github.com/OtterBoops/agylity.git',
      'https://user:secret@github.com/OtterBoops/agylity.git',
      'ssh://git:secret@github.com/OtterBoops/agylity.git',
      '',
      '   ',
    ]) {
      assert.equal(isAllowedCloneUrl(value), false, value);
    }
  });

  it('hides embedded credentials in a clone URL shown in an error message', async () => {
    const { sanitizeCloneUrlForDisplay } = await import('../../src/shared/urls.js');
    assert.equal(
      sanitizeCloneUrlForDisplay('https://user:secret@gitlab.example/org/repo.git'),
      'https://***@gitlab.example/org/repo.git'
    );
    assert.equal(
      sanitizeCloneUrlForDisplay('ssh://git@github.com/OtterBoops/agylity.git'),
      'ssh://git@github.com/OtterBoops/agylity.git'
    );
  });

  it('refuses non-string values', () => {
    for (const value of [undefined, null, 42, {}, [], true]) {
      assert.equal(isAllowedCloneUrl(value), false, String(value));
    }
  });
});
