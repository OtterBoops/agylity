import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRelationshipDirective,
  stripRelationshipDirective,
  withRelationshipDirective,
  type IssueRelations,
} from '../../src/shared/relationships.js';

const relations = (patch: Partial<IssueRelations> = {}): IssueRelations => ({
  blockedBy: [],
  blocking: [],
  subIssues: [],
  ...patch,
});

describe('Issue relationship directive', () => {
  it('adds nothing and leaves the body alone when the issue has no relationships', () => {
    assert.equal(buildRelationshipDirective(relations(), 53), '');
    assert.equal(withRelationshipDirective('Body', relations(), 53), 'Body');
    assert.equal(withRelationshipDirective('Body', undefined, 53), 'Body');
  });

  it('names every relationship with its state, in the order an agent needs them', () => {
    const directive = buildRelationshipDirective(
      relations({
        blockedBy: [{ number: 49, title: 'Credential leak', state: 'open' }],
        blocking: [{ number: 53, title: 'Mirror race', state: 'open' }],
        parent: { number: 40, title: 'Runner hardening', state: 'open' },
        subIssues: [{ number: 60, title: 'Sibling', state: 'closed' }],
      }),
      56
    );

    assert.match(directive, /\[Relationships: #56 is blocked by #49 \("Credential leak", open\)/);
    assert.match(directive, /blocking #53 \("Mirror race", open\)/);
    assert.match(directive, /a sub-issue of #40 \("Runner hardening", open\)/);
    assert.match(directive, /the parent of #60 \("Sibling", closed\)/);
    assert.match(directive, /do not close or edit any of them/);
  });

  it('keeps a closed blocker in the directive: its state is the context', () => {
    const directive = buildRelationshipDirective(
      relations({ blockedBy: [{ number: 49, title: 'Credential leak', state: 'closed' }] }),
      53
    );
    assert.match(directive, /#49 \("Credential leak", closed\)/);
  });

  it('caps a long list and marks the remainder', () => {
    const many = Array.from({ length: 7 }, (_, index) => ({
      number: 100 + index,
      title: `Blocker ${index}`,
      state: 'open',
    }));
    const directive = buildRelationshipDirective(relations({ blockedBy: many }), 53);
    assert.match(directive, /#104 \("Blocker 4", open\) and 2 more/);
    assert.ok(!directive.includes('#105'));
  });

  it('shortens a title that would swamp the directive', () => {
    const directive = buildRelationshipDirective(
      relations({
        blockedBy: [{ number: 49, title: 'x'.repeat(200), state: 'open' }],
      }),
      53
    );
    assert.ok(directive.includes('…"'));
    assert.ok(!directive.includes('x'.repeat(81)));
  });

  it('replaces a previously rendered directive instead of stacking a second copy', () => {
    const first = withRelationshipDirective(
      'Body',
      relations({ blockedBy: [{ number: 49, title: 'Old', state: 'open' }] }),
      53
    );
    const second = withRelationshipDirective('Body', relations(), 53);

    assert.equal(second, 'Body');
    assert.equal(stripRelationshipDirective(first), 'Body');
    assert.equal(withRelationshipDirective(first, relations(), 53), 'Body');

    const rendered = withRelationshipDirective(
      first,
      relations({ parent: { number: 40, title: 'Parent', state: 'open' } }),
      53
    );
    assert.equal(rendered.match(/\[Relationships:/g)?.length, 1);
    assert.ok(!rendered.includes('#49'));
  });

  it('preserves a body that mentions the marker mid-text', () => {
    const body = 'See [Relationships: none here] in the description.\nSecond line.';
    assert.equal(withRelationshipDirective(body, relations(), 53), body.trimEnd());
    const withDirective = withRelationshipDirective(
      body,
      relations({ blockedBy: [{ number: 49, title: 'B', state: 'open' }] }),
      53
    );
    assert.ok(withDirective.startsWith(body));
  });
});
