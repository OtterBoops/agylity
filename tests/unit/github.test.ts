import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isGithubRemoteUrl, parseGithubSlugFromUrl } from '../../src/shared/github.js';
import { isAllowedCloneUrl, isHttpUrl, sanitizeCloneUrlForDisplay } from '../../src/shared/urls.js';
import { buildGitAuthArgs } from '../../src/runner/git.js';

describe('Shared: GitHub remote parsing', () => {
  it('reads a slug from every git remote shape GitHub itself accepts', () => {
    assert.equal(
      parseGithubSlugFromUrl('https://github.com/OtterBoops/agylity'),
      'OtterBoops/agylity'
    );
    assert.equal(
      parseGithubSlugFromUrl('https://github.com/OtterBoops/agylity.git'),
      'OtterBoops/agylity'
    );
    assert.equal(
      parseGithubSlugFromUrl('https://github.com/OtterBoops/agylity/'),
      'OtterBoops/agylity'
    );
    assert.equal(
      parseGithubSlugFromUrl('https://github.com:443/OtterBoops/agylity'),
      'OtterBoops/agylity'
    );
    assert.equal(
      parseGithubSlugFromUrl('git@github.com:OtterBoops/agylity.git'),
      'OtterBoops/agylity'
    );
    assert.equal(
      parseGithubSlugFromUrl('ssh://git@github.com/OtterBoops/agylity.git'),
      'OtterBoops/agylity'
    );
    assert.equal(
      parseGithubSlugFromUrl('https://www.github.com/OtterBoops/agylity'),
      'OtterBoops/agylity'
    );
  });

  it('refuses a lookalike host or a path that only contains github.com', () => {
    assert.equal(parseGithubSlugFromUrl('https://notgithub.com/a/b'), undefined);
    assert.equal(parseGithubSlugFromUrl('https://gitlab.com/x/github.com/a/b'), undefined);
    assert.equal(parseGithubSlugFromUrl('https://github.com.evil.example/a/b'), undefined);
    assert.equal(parseGithubSlugFromUrl('https://github.company.com/a/b'), undefined);
    assert.equal(parseGithubSlugFromUrl('/repos/local/checkout'), undefined);
    assert.equal(parseGithubSlugFromUrl(undefined), undefined);
  });

  it('classifies a remote by its host alone', () => {
    assert.equal(isGithubRemoteUrl('https://github.com/OtterBoops/agylity.git'), true);
    assert.equal(isGithubRemoteUrl('git@github.com:OtterBoops/agylity.git'), true);
    assert.equal(isGithubRemoteUrl('https://github.com/OtterBoops/agylity/tree/main'), true);
    assert.equal(isGithubRemoteUrl('https://notgithub.com/a/b'), false);
    assert.equal(isGithubRemoteUrl('https://gitlab.com/x/github.com/a/b'), false);
    assert.equal(isGithubRemoteUrl(''), false);
    assert.equal(isGithubRemoteUrl(undefined), false);
  });
});

describe('Runner: buildGitAuthArgs GitHub host scoping', () => {
  const token = 'ghp_test_token_123456';
  const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  const header = (host: string): string[] => [
    '-c',
    `http.https://${host}/.extraheader=AUTHORIZATION: basic ${basic}`,
  ];

  it('attaches the leased token for www., mixed-case and explicit-port https GitHub URLs', () => {
    assert.deepEqual(
      buildGitAuthArgs('https://www.github.com/OtterBoops/agylity.git', token),
      header('www.github.com')
    );
    assert.deepEqual(
      buildGitAuthArgs('https://GitHub.com/OtterBoops/agylity.git', token),
      header('github.com')
    );
    assert.deepEqual(
      buildGitAuthArgs('https://github.com:443/OtterBoops/agylity.git', token),
      header('github.com')
    );
    assert.deepEqual(
      buildGitAuthArgs('https://WWW.GitHub.com:8443/OtterBoops/agylity.git', token),
      header('www.github.com:8443')
    );
  });

  it('never attaches an extraheader to ssh:// or SCP-style GitHub remotes', () => {
    assert.deepEqual(buildGitAuthArgs('ssh://git@github.com/OtterBoops/agylity.git', token), []);
    assert.deepEqual(buildGitAuthArgs('git@github.com:OtterBoops/agylity.git', token), []);
  });

  it('refuses non-GitHub hosts, lookalike hosts, credentials and missing tokens', () => {
    assert.deepEqual(buildGitAuthArgs('https://gitlab.com/OtterBoops/agylity.git', token), []);
    assert.deepEqual(buildGitAuthArgs('https://notgithub.com/OtterBoops/agylity.git', token), []);
    assert.deepEqual(
      buildGitAuthArgs('https://github.com.evil.example/OtterBoops/agylity.git', token),
      []
    );
    assert.deepEqual(
      buildGitAuthArgs('https://token@github.com/OtterBoops/agylity.git', token),
      []
    );
    assert.deepEqual(buildGitAuthArgs('http://github.com/OtterBoops/agylity.git', token), []);
    assert.deepEqual(buildGitAuthArgs('https://github.com/OtterBoops/agylity.git', undefined), []);
    assert.deepEqual(buildGitAuthArgs('https://github.com/OtterBoops/agylity.git', '   '), []);
  });

  it('keeps the default github.com key when no clone URL is supplied', () => {
    assert.deepEqual(buildGitAuthArgs(undefined, token), header('github.com'));
  });
});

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

  it('hides embedded credentials in a clone URL shown in an error message', () => {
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
