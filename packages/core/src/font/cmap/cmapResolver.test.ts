import type { CMap } from './cmap.ts';
import type { CMapProvider } from './cmapProvider.ts';
import type { CMapResult } from './cmapResolver.ts';

import { describe, expect, it, vi } from 'vitest';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../../testing/pdfBuilder.ts';
import { fontDocument } from '../testing/fontDocument.ts';

import { CMapResolver } from './cmapResolver.ts';
import { parseCMap } from './parseCMap.ts';

const provider = (files: Readonly<Record<string, string>>): CMapProvider => ({
  cmap: vi.fn<(name: string) => Uint8Array | undefined>((name: string) => (name in files ? latin1Bytes(files[name] ?? '') : undefined)),
});

const cmapOf = (result: CMapResult): CMap => {
  if (result.kind !== 'cmap') {
    throw new Error(`expected a CMap, got ${result.kind}`);
  }
  return result.cmap;
};

const PARENT = '/CMapName /Parent def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidrange <0000> <00FF> 100 endcidrange';

describe('resolved CMaps', () => {
  it('shares one set of problems when the CMap or its parent has no problems', () => {
    const clean = parseCMap(latin1Bytes(''), 2).problems;
    const damaged = parseCMap(latin1Bytes('usecmap'), 2).problems;
    expect(clean.followedBy(damaged)).toBe(damaged);
    expect(damaged.followedBy(clean)).toBe(damaged);
    expect(clean.followedBy(clean).empty).toBe(true);
  });

  it('builds in Identity-H and Identity-V without a provider', () => {
    const resolver = new CMapResolver(fontDocument(), undefined);
    const horizontal = cmapOf(resolver.named('Identity-H'));
    expect(horizontal.read(Uint8Array.of(0x4e, 0x00, 0x41), 0, { checks: 0 })).toStrictEqual({ code: { value: 0x4e_00, length: 2 }, valid: true });
    expect(horizontal.mapped({ value: 0x4e_00, length: 2 })).toBe(0x4e_00);
    expect([horizontal.writingMode, cmapOf(resolver.named('Identity-V')).writingMode]).toStrictEqual([0, 1]);
  });

  it('reports another predefined CMap as unavailable without a provider', () => {
    expect(new CMapResolver(fontDocument(), undefined).named('UniJIS-UTF16-H')).toStrictEqual({ kind: 'unavailable', name: 'UniJIS-UTF16-H' });
  });

  it('reports a CMap the provider supplies as empty or unparsable bytes as unavailable', () => {
    const resolver = new CMapResolver(fontDocument(), provider({ Empty: '', Garbage: 'not a CMap )]>> at all' }));
    expect(inOperation(() => [resolver.named('Empty'), resolver.named('Garbage')])).toStrictEqual([
      { kind: 'unavailable', name: 'Empty' },
      { kind: 'unavailable', name: 'Garbage' },
    ]);
  });

  it('parses a CMap the provider supplies once, and follows its usecmap through the provider', () => {
    const files = provider({ Parent: PARENT, Child: '/Parent usecmap /WMode 1 def 1 begincidchar <0041> 7 endcidchar' });
    const resolver = new CMapResolver(fontDocument(), files);
    const child = cmapOf(inOperation(() => resolver.named('Child')));
    expect(inOperation(() => [child.mapped({ value: 0x41, length: 2 }), child.mapped({ value: 0x42, length: 2 }), child.writingMode])).toStrictEqual([
      7, 166, 1,
    ]);
    inOperation(() => [resolver.named('Child'), resolver.named('Parent')]);
    expect(files.cmap).toHaveBeenCalledTimes(2);
  });

  it.each([128, 256])('builds one key for each range in a cached chain of %i CMaps', count => {
    const resolver = new CMapResolver(fontDocument([], { maxNesting: 2 }), {
      cmap: name => {
        const index = Number(name.slice(1));
        const use = index === 0 ? '' : `/C${String(index - 1)} usecmap `;
        const hex = index.toString(16).padStart(4, '0');
        return latin1Bytes(`${use}1 begincodespacerange <${hex}> <${hex}> endcodespacerange`);
      },
    });
    using fromCharCode = vi.spyOn(String, 'fromCharCode');
    let last = inOperation(() => resolver.named('C0'));
    for (let index = 1; index < count; index++) {
      last = inOperation(() => resolver.named(`C${String(index)}`));
    }
    expect(fromCharCode.mock.calls.filter(call => call.length === 5 && call[0] === 2)).toHaveLength(count);
    const budget = { checks: 0 };
    expect([cmapOf(last).read(Uint8Array.of(0, 0), 0, budget), budget.checks]).toStrictEqual([{ code: { value: 0, length: 2 }, valid: true }, count]);
  });

  it('reports a usecmap cycle as unreadable', () => {
    const resolver = new CMapResolver(fontDocument(), provider({ A: '/B usecmap', B: '/A usecmap' }));
    expect(inOperation(() => resolver.named('A')).kind).toBe('unreadable');
  });

  it('keeps a CMap whose usecmap names a CMap that is not available, and records the name', () => {
    const files = provider({ Child: '/UniJIS-UTF16-H usecmap 1 begincodespacerange <0000> <FFFF> endcodespacerange' });
    const child = cmapOf(inOperation(() => new CMapResolver(fontDocument(), files).named('Child')));
    expect(child.unavailableParent).toBe('UniJIS-UTF16-H');
    expect(child.mapped({ value: 0x41, length: 2 })).toBeUndefined();
  });

  it('reads an embedded CMap stream whose UseCMap entry is another stream', () => {
    const internals = fontDocument([
      { number: 4, body: streamBody('/Type/CMap/CMapName/Child/UseCMap 5 0 R', '/Parent usecmap 1 begincidchar <0041> 7 endcidchar') },
      { number: 5, body: streamBody('/Type/CMap/CMapName/Parent', PARENT) },
    ]);
    const cmap = cmapOf(inOperation(() => new CMapResolver(internals, undefined).encoding(pdfReference(4, 0))));
    expect(inOperation(() => [cmap.mapped({ value: 0x41, length: 2 }), cmap.mapped({ value: 0x42, length: 2 })])).toStrictEqual([7, 166]);
  });

  it('resolves an Encoding name through the provider and reports a stream that does not decode as unreadable', () => {
    const internals = fontDocument([{ number: 4, body: streamBody('/Filter/FlateDecode', 'not deflate data') }]);
    const resolver = new CMapResolver(internals, provider({ Custom: PARENT }));
    expect(cmapOf(inOperation(() => resolver.encoding(pdfName('Custom')))).mapped({ value: 0x41, length: 2 })).toBe(165);
    expect(inOperation(() => resolver.encoding(pdfReference(4, 0))).kind).toBe('unreadable');
    expect(inOperation(() => resolver.encoding({ kind: 'integer', value: 3 })).kind).toBe('unreadable');
  });

  it('reads a ToUnicode CMap only from a stream', () => {
    const internals = fontDocument([
      { number: 4, body: streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <0042> endbfchar') },
    ]);
    const resolver = new CMapResolver(internals, undefined);
    const toUnicode = cmapOf(inOperation(() => resolver.stream(pdfReference(4, 0))));
    expect(toUnicode.unicode({ value: 0x41, length: 1 })).toBe('B');
    expect(inOperation(() => resolver.stream(pdfName('Identity-H'))).kind).toBe('unreadable');
  });
});

// A provider of the chain C0, C1, …, each using the next, the last defining a codespace range and a cidrange.
const chain = (length: number): CMapProvider => {
  const files: Record<string, string> = {};
  for (let index = 0; index < length - 1; index++) {
    files[`C${String(index)}`] = `/C${String(index + 1)} usecmap`;
  }
  files[`C${String(length - 1)}`] = PARENT;
  return provider(files);
};

// The first CMap of a chain of `length`, resolved in a document whose maxNesting is 8.
const resolveChain = (length: number): CMapResult => inOperation(() => new CMapResolver(fontDocument([], { maxNesting: 8 }), chain(length)).named('C0'));

describe('resolved CMaps, at their limits', () => {
  it('resolves a usecmap chain as deep as maxNesting and throws ResourceLimitError for one CMap more', () => {
    const chain = cmapOf(resolveChain(8));
    expect(inOperation(() => chain.mapped({ value: 0x41, length: 2 }))).toBe(165);
    expect(() => resolveChain(9)).toThrow(ResourceLimitError);
    expect(() => resolveChain(9)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('reads an embedded CMap stream once', () => {
    const resolver = new CMapResolver(fontDocument([{ number: 4, body: streamBody('/Type/CMap', PARENT) }]), undefined);
    expect(cmapOf(inOperation(() => resolver.stream(pdfReference(4, 0))))).toBe(cmapOf(inOperation(() => resolver.stream(pdfReference(4, 0)))));
  });

  it('follows the usecmap of an embedded CMap stream without a UseCMap entry through the provider, keeping the problems of both', () => {
    const parent = `${PARENT} 1 begincidchar <0042> -1 endcidchar`;
    const internals = fontDocument([{ number: 4, body: streamBody('/Type/CMap', '/Parent usecmap 2 begincidchar <0041> 7 <0043> endcidchar (cut') }]);
    const result = inOperation(() => new CMapResolver(internals, provider({ Parent: parent })).encoding(pdfReference(4, 0)));
    const cmap = cmapOf(result);
    // The child's final lexer error follows its incomplete cidchar and precedes the parent's malformed CID.
    expect([
      inOperation(() => cmap.mapped({ value: 0x41, length: 2 })),
      inOperation(() => cmap.mapped({ value: 0x44, length: 2 })),
      result.kind === 'cmap' ? [...result.problems].map(problem => problem.detail) : [],
    ]).toStrictEqual([
      7,
      168,
      ['a CID mapping is incomplete', 'the CMap cannot be read past byte 58: unterminated literal string', 'a CID mapping at <0042> is malformed'],
    ]);
  });

  it('keeps the problems of the CMap a usecmap names when the CMap that names it has none', () => {
    const internals = fontDocument([{ number: 4, body: streamBody('/Type/CMap', '/Parent usecmap 1 begincidchar <0041> 7 endcidchar') }]);
    const result = inOperation(() =>
      new CMapResolver(internals, provider({ Parent: `${PARENT} 1 begincidchar <0042> -1 endcidchar` })).encoding(pdfReference(4, 0)),
    );
    expect(result.kind === 'cmap' ? [result.problems.empty, ...Array.from(result.problems, problem => problem.detail)] : result.kind).toStrictEqual([
      false,
      'a CID mapping at <0042> is malformed',
    ]);
  });

  it('reads mappings and warnings through a cached usecmap chain deeper than maxNesting', () => {
    const length = 12_000;
    const resolver = new CMapResolver(fontDocument([], { maxNesting: 2 }), {
      cmap: name => {
        const index = Number(name.slice(1));
        return latin1Bytes(
          index === 0
            ? `${PARENT} 1 beginnotdefchar <0141> 19 endnotdefchar 1 beginbfchar <0041> <0058> endbfchar`
            : `/C${String(index - 1)} usecmap 1 begincidchar <${index.toString(16).padStart(4, '0')}> -1 endcidchar`,
        );
      },
    });
    let result = inOperation(() => resolver.named('C0'));
    for (let index = 1; index <= length; index++) {
      result = inOperation(() => resolver.named(`C${String(index)}`));
    }
    const cmap = cmapOf(result);
    expect(result.kind === 'cmap' ? Array.from(result.problems, problem => problem.detail) : result.kind).toStrictEqual(
      Array.from({ length }, (_, index) => `a CID mapping at <${(length - index).toString(16).padStart(4, '0')}> is malformed`),
    );
    const a = { value: 0x41, length: 2 };
    expect(inOperation(() => [cmap.mapped(a), cmap.notdef({ value: 0x01_41, length: 2 }), cmap.unicode(a)])).toStrictEqual([165, 19, 'X']);
  });

  it('does not rebuild the keys of inherited codespace ranges for children with only a writing mode', () => {
    const ranges = Array.from({ length: 1000 }, (_, index) => {
      const code = index.toString(16).padStart(4, '0');
      return `<${code}> <${code}>`;
    }).join(' ');
    const resolver = new CMapResolver(fontDocument(), {
      cmap: name => latin1Bytes(name === 'Parent' ? `1000 begincodespacerange ${ranges} endcodespacerange` : '/Parent usecmap /WMode 1 def'),
    });
    using keys = vi.spyOn(String, 'fromCharCode');
    // A 2-byte range's key is its code length followed by the bytes of its bounds; the name WMode is five characters too.
    const rangeKeys = (): number => keys.mock.calls.filter(call => call.length === 5 && call[0] === 2).length;
    const parent = cmapOf(inOperation(() => resolver.named('Parent')));
    const parentKeys = rangeKeys();
    keys.mockClear();
    const children = inOperation(() => [cmapOf(resolver.named('A')), cmapOf(resolver.named('B')), cmapOf(resolver.named('C'))]);
    expect([parentKeys, rangeKeys()]).toStrictEqual([1000, 0]);
    const bytes = Uint8Array.of(3, 0xe7);
    expect([parent, ...children].map(cmap => [cmap.writingMode, cmap.read(bytes, 0, { checks: 0 })])).toStrictEqual(
      [0, 1, 1, 1].map(mode => [mode, { code: { value: 999, length: 2 }, valid: true }]),
    );
  });

  it('reads an embedded CMap stream whose UseCMap entry cannot be read as unreadable', () => {
    const internals = fontDocument([{ number: 4, body: streamBody('/Type/CMap/UseCMap 5', PARENT) }]);
    expect(inOperation(() => new CMapResolver(internals, undefined).encoding(pdfReference(4, 0))).kind).toBe('unreadable');
  });
});
