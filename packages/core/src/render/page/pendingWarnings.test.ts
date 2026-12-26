import type { RenderWarningKind } from '../renderWarnings.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { PendingWarnings, RenderWarnings } from '../renderWarnings.ts';

interface Added {
  readonly kind: RenderWarningKind;
  readonly subject: string;
  readonly detail: string;
}

// An annotation warning, whose subject is the reason it carries.
interface AddedAfter extends Added {
  readonly subject: 'no-normal-appearance' | 'need-appearances';
}

// The subject of index `index`: most are short, and some pairs are alike in their first 256 code points, astral ones among them, so that they share a key.
const subjectOf = (index: number): string => {
  if (index % 40 === 1) {
    return `${'x'.repeat(256)}${String(index % 3)}`;
  }
  if (index % 40 === 2) {
    return `${'\u{1F600}'.repeat(256)}${String(index % 3)}`;
  }
  return `subject ${String(index)}`;
};

const KINDS = ['content-unreadable', 'font-not-drawn'] as const satisfies Array<RenderWarningKind>;

// The warnings after the renderer's warnings, the forwarded ones added one at a time as they were reported, and the annotation warnings added after them.
const addedInTurn = (renderer: ReadonlyArray<Added>, forwarded: ReadonlyArray<Added>, after: ReadonlyArray<AddedAfter>): RenderWarnings => {
  const warnings = new RenderWarnings();
  for (const { kind, subject, detail } of renderer) {
    warnings.add(kind, subject, detail);
  }
  for (const { kind, subject, detail } of forwarded) {
    warnings.addForwarded(kind, subject, detail);
  }
  for (const { kind, subject, detail } of after) {
    warnings.addForwarded(kind, subject, detail, subject);
  }
  return warnings;
};

// The same, with the forwarded warnings held by a PendingWarnings and added after the renderer's; and what it held.
const addedPending = (renderer: ReadonlyArray<Added>, forwarded: ReadonlyArray<Added>, after: ReadonlyArray<AddedAfter>) => {
  const warnings = new RenderWarnings();
  const pending = new PendingWarnings();
  for (const { kind, subject, detail } of forwarded) {
    pending.add(kind, subject, detail);
  }
  for (const { kind, subject, detail } of renderer) {
    warnings.add(kind, subject, detail);
  }
  pending.addTo(warnings);
  for (const { kind, subject, detail } of after) {
    warnings.addForwarded(kind, subject, detail, subject);
  }
  return { warnings, held: pending.held };
};

// A warning of one of `kinds` and one of the first `subjects` subjects, with one of four details.
const added = (kinds: ReadonlyArray<RenderWarningKind>, subjects: number): fc.Arbitrary<Added> =>
  fc
    .record({ kind: fc.constantFrom(...kinds), subject: fc.nat({ max: subjects - 1 }), variant: fc.nat({ max: 3 }) })
    .map(({ kind, subject, variant }) => ({ kind, subject: subjectOf(subject), detail: `${subjectOf(subject)} ${String(variant)}` }));

const AFTER: ReadonlyArray<AddedAfter> = [
  { kind: 'annotation-not-drawn', subject: 'no-normal-appearance', detail: '2 annotations' },
  { kind: 'annotation-not-drawn', subject: 'need-appearances', detail: '1 widget' },
];

describe('PendingWarnings', () => {
  it('holds the first warning of each of the first 256 keys, and lists what adding every warning in turn lists', () => {
    // 1,000 subjects reported three times each, after 10 renderer warnings: the first 256 are kept in place of every renderer warning, and the rest are counted, repeats included, as are the two annotation warnings after them.
    const renderer = Array.from({ length: 10 }, (_, index): Added => ({
      kind: 'image-not-drawn',
      subject: `image ${String(index)}`,
      detail: `image ${String(index)}`,
    }));
    const forwarded = Array.from({ length: 3000 }, (_, index): Added => ({
      kind: 'content-unreadable',
      subject: `resource:XObject:X${String(index % 1000)}`,
      detail: `draw ${String(index)}`,
    }));
    const { warnings, held } = addedPending(renderer, forwarded, AFTER);
    expect(held).toBe(256);
    const list = warnings.list();
    expect(list).toStrictEqual(addedInTurn(renderer, forwarded, AFTER).list());
    expect(list).toStrictEqual([
      ...Array.from({ length: 256 }, (_, index) => ({ kind: 'content-unreadable', detail: `draw ${String(index)}` })),
      { kind: 'warnings-truncated', detail: '2244 further warnings were not kept past the first 256' },
    ]);
  });

  it('holds fewer than 256 warnings when fewer keys are reported, and keeps the renderer warnings they do not displace', () => {
    const renderer = Array.from({ length: 10 }, (_, index): Added => ({
      kind: 'image-not-drawn',
      subject: `image ${String(index)}`,
      detail: `image ${String(index)}`,
    }));
    const forwarded = Array.from({ length: 500 }, (_, index): Added => ({
      kind: 'content-unreadable',
      subject: `operator:op${String(index % 250)}`,
      detail: `skip ${String(index)}`,
    }));
    const { warnings, held } = addedPending(renderer, forwarded, []);
    expect(held).toBe(250);
    expect(warnings.list()).toStrictEqual([
      ...renderer.slice(0, 6).map(({ detail }) => ({ kind: 'image-not-drawn', detail })),
      ...Array.from({ length: 250 }, (_, index) => ({ kind: 'content-unreadable', detail: `skip ${String(index)}` })),
      { kind: 'warnings-truncated', detail: '4 further warnings were not kept past the first 256' },
    ]);
  });

  it('holds one warning for subjects alike in their first 256 code points, as RenderWarnings keeps one', () => {
    const forwarded = Array.from({ length: 300 }, (_, index): Added => ({
      kind: 'content-unreadable',
      subject: `${'\u{1F600}'.repeat(256)}${String(index)}`,
      detail: `skip ${String(index)}`,
    }));
    const { warnings, held } = addedPending([], forwarded, []);
    expect(held).toBe(1);
    expect(warnings.list()).toStrictEqual([{ kind: 'content-unreadable', detail: 'skip 0' }]);
  });

  describe('properties', () => {
    it('lists what adding each forwarded warning in turn lists, and holds one warning for each of the first 256 keys', async () => {
      await fc.assert(
        fc.property(
          fc.array(added(['image-not-drawn', ...KINDS], 300), { maxLength: 300 }),
          fc.array(added(KINDS, 400), { maxLength: 1200 }),
          (renderer, forwarded) => {
            const { warnings, held } = addedPending(renderer, forwarded, AFTER);
            expect(warnings.list()).toStrictEqual(addedInTurn(renderer, forwarded, AFTER).list());
            const keys = new Set(forwarded.map(({ kind, subject }) => `${kind} ${Array.from(subject).slice(0, 256).join('')}`));
            expect(held).toBe(Math.min(keys.size, 256));
          },
        ),
      );
    });
  });
});
