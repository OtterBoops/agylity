import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RepositoriesJsonSchema } from '../../src/config/env.js';

test('derives repository id and name from a clone URL with a trailing slash', () => {
  const [plain] = RepositoriesJsonSchema.parse([{ cloneUrl: 'https://github.com/owner/repo' }]);
  const [slashed] = RepositoriesJsonSchema.parse([{ cloneUrl: 'https://github.com/owner/repo/' }]);
  const [slashedGit] = RepositoriesJsonSchema.parse([
    { cloneUrl: 'https://github.com/owner/repo.git/' },
  ]);

  for (const repo of [plain, slashed, slashedGit]) {
    assert.equal(repo?.id, 'repo');
    assert.equal(repo?.name, 'owner/repo');
    assert.equal(repo?.path, '/repos/repo');
  }
});

test('accepts https, ssh, git@, and empty cloneUrl, and rejects disallowed schemes', () => {
  const valid = RepositoriesJsonSchema.parse([
    { id: 'r1', name: 'r1', path: '/repos/r1', cloneUrl: 'https://github.com/owner/r1.git' },
    { id: 'r2', name: 'r2', path: '/repos/r2', cloneUrl: 'ssh://git@github.com/owner/r2.git' },
    { id: 'r3', name: 'r3', path: '/repos/r3', cloneUrl: 'git@github.com:owner/r3.git' },
    { id: 'r4', name: 'r4', path: '/repos/r4', cloneUrl: '   ' },
  ]);
  assert.equal(valid[3]?.cloneUrl, undefined);

  for (const badUrl of [
    'file:///etc/passwd',
    '/local/repo',
    'ext::sh -c id',
    'http://github.com/owner/repo.git',
    'git://github.com/owner/repo.git',
  ]) {
    assert.throws(
      () =>
        RepositoriesJsonSchema.parse([
          { id: 'bad', name: 'bad', path: '/repos/bad', cloneUrl: badUrl },
        ]),
      /cloneUrl must use/
    );
  }
});
