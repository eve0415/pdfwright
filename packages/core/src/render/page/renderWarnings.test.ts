import type { RenderWarning } from './renderWarnings.ts';

import { describe, expect, it } from 'vitest';

import { RenderWarnings } from './renderWarnings.ts';

const distinct = (count: number): RenderWarnings => {
  const warnings = new RenderWarnings();
  for (let index = 0; index < count; index++) {
    warnings.add('image-not-drawn', `image ${String(index)}`, `detail ${String(index)}`);
  }
  return warnings;
};

// The truncation warning for `dropped` warnings, whose detail begins with that count.
const truncated = (dropped: number): RenderWarning => ({
  kind: 'warnings-truncated',
  detail: `${String(dropped)} further warnings were not kept past the first 256`,
});

const firstKept = (count: number): ReadonlyArray<{ kind: 'image-not-drawn'; detail: string }> =>
  Array.from({ length: count }, (_, index) => ({ kind: 'image-not-drawn' as const, detail: `detail ${String(index)}` }));

describe('RenderWarnings', () => {
  it('lists nothing before a warning is added', () => {
    expect(new RenderWarnings().list()).toStrictEqual([]);
  });

  it('keeps the first warning of a kind and subject and drops its repeats', () => {
    const warnings = new RenderWarnings();
    warnings.add('image-not-drawn', 'image 7 0 R', 'first');
    warnings.add('image-not-drawn', 'image 7 0 R', 'second');
    warnings.add('image-not-drawn', 'image 7 0 R', 'third', 'some-reason');
    expect(warnings.list()).toStrictEqual([{ kind: 'image-not-drawn', detail: 'first' }]);
  });

  it('keeps one warning for each kind of a subject and one for each subject of a kind, in the order they were first added', () => {
    const warnings = new RenderWarnings();
    warnings.add('font-not-drawn', 'F1', 'font F1');
    warnings.add('image-not-drawn', 'F1', 'image F1');
    warnings.add('font-not-drawn', 'F2', 'font F2');
    warnings.add('font-not-drawn', 'F1', 'again');
    warnings.add('image-not-drawn', 'F1', 'again');
    expect(warnings.list()).toStrictEqual([
      { kind: 'font-not-drawn', detail: 'font F1' },
      { kind: 'image-not-drawn', detail: 'image F1' },
      { kind: 'font-not-drawn', detail: 'font F2' },
    ]);
  });

  it('carries a reason when one is given and has no reason property when it is not', () => {
    const warnings = new RenderWarnings();
    warnings.add('paint-not-drawn', 'paint 1', 'with a reason', 'max-render-bytes');
    warnings.add('paint-not-drawn', 'paint 2', 'without a reason');
    warnings.add('paint-not-drawn', 'paint 3', 'with an empty reason', '');
    expect(warnings.list()).toStrictEqual([
      { kind: 'paint-not-drawn', detail: 'with a reason', reason: 'max-render-bytes' },
      { kind: 'paint-not-drawn', detail: 'without a reason' },
      { kind: 'paint-not-drawn', detail: 'with an empty reason', reason: '' },
    ]);
  });

  it('keeps the first 256 code points of a subject and a detail, so that subjects alike in those are one subject', () => {
    // 255 letters then an astral character, whose two UTF-16 code units make the 256th code point, then text that differs.
    const head = `${'a'.repeat(255)}\u{1F600}`;
    const warnings = new RenderWarnings();
    warnings.add('image-not-drawn', `${head}x`, `${head}first`);
    warnings.add('image-not-drawn', `${head}y`, 'second');
    warnings.add('image-not-drawn', 'a'.repeat(256), 'b'.repeat(256));
    expect(warnings.list()).toStrictEqual([
      { kind: 'image-not-drawn', detail: head },
      { kind: 'image-not-drawn', detail: 'b'.repeat(256) },
    ]);
  });

  it('keeps exactly 256 distinct warnings with no truncation warning', () => {
    expect(distinct(256).list()).toStrictEqual(firstKept(256));
  });

  it('keeps 256 warnings and counts the 257th in one truncation warning', () => {
    expect(distinct(257).list()).toStrictEqual([...firstKept(256), truncated(1)]);
    expect(distinct(258).list().at(-1)).toStrictEqual(truncated(2));
  });

  it('counts each repeat of a dropped key and none of a kept key after the cap', () => {
    const warnings = distinct(256);
    // Three adds of the dropped key "image 256" and one of "image 257" are four dropped warnings.
    warnings.add('image-not-drawn', 'image 256', 'dropped');
    warnings.add('image-not-drawn', 'image 256', 'dropped');
    warnings.add('image-not-drawn', 'image 256', 'dropped');
    warnings.add('image-not-drawn', 'image 257', 'dropped');
    // A kept key repeated after the cap is a repeat and not counted; the same subject under another kind is another key, which was not kept, so it is the fifth dropped warning.
    warnings.add('image-not-drawn', 'image 0', 'repeat');
    warnings.add('image-not-drawn', 'image 255', 'repeat');
    warnings.add('font-not-drawn', 'image 0', 'another kind');
    const list = warnings.list();
    expect(list).toHaveLength(257);
    expect(list.slice(0, 256)).toStrictEqual(firstKept(256));
    expect(list[256]).toStrictEqual(truncated(5));
  });

  it('lists the truncation warning once however often it is listed, and counts what is added between lists', () => {
    const warnings = distinct(257);
    expect(warnings.list()).toHaveLength(257);
    warnings.add('image-not-drawn', 'image 300', 'dropped');
    expect(warnings.list().at(-1)).toStrictEqual(truncated(2));
    expect(warnings.list()).toHaveLength(257);
  });

  describe('forwarded warnings', () => {
    const unreadable = { kind: 'content-unreadable', detail: 'forwarded' } as const;

    it('keeps a forwarded warning added to 255 renderer warnings beside them, with no truncation warning', () => {
      const warnings = distinct(255);
      warnings.addForwarded('content-unreadable', 'resource:XObject:Nope', 'forwarded');
      expect(warnings.list()).toStrictEqual([...firstKept(255), unreadable]);
    });

    it('keeps a forwarded warning added to 256 renderer warnings in place of the renderer warning added last, which is counted as dropped', () => {
      const warnings = distinct(256);
      warnings.addForwarded('content-unreadable', 'resource:XObject:Nope', 'forwarded');
      expect(warnings.list()).toStrictEqual([...firstKept(255), unreadable, truncated(1)]);
    });

    it('keeps a renderer warning whose key a forwarded warning joined in place of an earlier renderer warning', () => {
      const warnings = distinct(255);
      warnings.add('font-not-drawn', '100.0', 'from the renderer');
      warnings.addForwarded('font-not-drawn', '100.0', 'from the interpreter');
      warnings.addForwarded('content-unreadable', 'resource:XObject:Nope', 'forwarded');
      expect(warnings.list()).toStrictEqual([...firstKept(254), { kind: 'font-not-drawn', detail: 'from the renderer' }, unreadable, truncated(1)]);
    });

    it('drops a renderer warning added after forwarded warnings filled the store, and a forwarded one only when every kept warning is forwarded', () => {
      const warnings = new RenderWarnings();
      for (let index = 0; index < 256; index++) {
        warnings.addForwarded('content-unreadable', `operator:${String(index)}`, `forwarded ${String(index)}`);
      }
      warnings.add('image-not-drawn', 'image 0', 'dropped');
      warnings.addForwarded('content-unreadable', 'operator:256', 'dropped');
      const list = warnings.list();
      expect(list.slice(0, 256)).toStrictEqual(
        Array.from({ length: 256 }, (_, index) => ({ kind: 'content-unreadable', detail: `forwarded ${String(index)}` })),
      );
      expect(list.slice(256)).toStrictEqual([truncated(2)]);
    });

    it('counts a displaced renderer warning added again as dropped', () => {
      const warnings = distinct(256);
      warnings.addForwarded('content-unreadable', 'resource:XObject:Nope', 'forwarded');
      warnings.add('image-not-drawn', 'image 255', 'again');
      expect(warnings.list()).toStrictEqual([...firstKept(255), unreadable, truncated(2)]);
    });
  });
});
