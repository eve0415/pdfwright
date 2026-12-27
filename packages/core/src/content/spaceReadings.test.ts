import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';

import { describe, expect, it } from 'vitest';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { latin1, nameOf } from '../object/objectValues.ts';
import { pdfArray, pdfName } from '../object/pdfObject.ts';
import { readContentByteSpans } from '../parse/contentOperations.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { SpaceReadings } from './spaceReadings.ts';
import { SpaceScopes } from './spaceScopes.ts';

// Resources whose spaces have the given numbers of components, and the names asked of them.
const resources = (counts: Readonly<Record<string, number>>): { readonly components: SpaceComponents; readonly asked: Array<string> } => {
  const asked: Array<string> = [];
  return {
    components: space => {
      const name = nameOf(space) ?? space.kind;
      asked.push(name);
      return counts[name];
    },
    asked,
  };
};

const operatorsOf = (content: string, components: SpaceComponents): string =>
  Array.from(readContentByteSpans(latin1Bytes(content), 32, undefined, components), ({ operator, inlineImage }) =>
    inlineImage === undefined ? operator : `${operator}(${isUint8Array(inlineImage.data) ? latin1(inlineImage.data) : ''})`,
  ).join(' ');

// Reads content for each of the resources in turn, keeping the readings, and tells which made a new one.
const readAll = (content: string, all: ReadonlyArray<Readonly<Record<string, number>>>) => {
  const readings = new SpaceReadings<string>();
  const results = all.map(counts => {
    let fresh = false;
    const value = readings.read(resources(counts).components, components => {
      fresh = true;
      return operatorsOf(content, components);
    });
    return [value, fresh] as const;
  });
  return { readings, results };
};

describe('SpaceReadings', () => {
  it('keeps one reading for every resources of content whose images name no space in them', () => {
    const { readings, results } = readAll('q BI /W 1 /H 1 /BPC 8 /CS /G ID A EI Q', [{ Z: 1 }, { Z: 3 }]);
    expect(results).toStrictEqual([
      ['q BI(A) Q', true],
      ['q BI(A) Q', false],
    ]);
    expect(readings.dependent).toBe(false);
  });

  // The samples of an image of two bytes a component spell an EI and a second image, which only a reading of one component a pixel meets.
  it('keeps a reading for each number of components, the spaces asked for later depending on the numbers before', () => {
    const inner = 'BI /W 1 /H 1 /BPC 8 /CS /Y ID ab EI ';
    const content = `BI /W 2 /H 1 /BPC 8 /CS /Z ID ab EI ${inner}EI S`;
    const one = resources({ Z: 1, Y: 2 });
    const { readings, results } = readAll(content, [{ Z: 1, Y: 1 }, { Z: 1, Y: 2 }, { Z: 21, Y: 1 }, { Z: 21, Y: 2 }, { Z: 1, Y: 2 }, {}]);
    expect(results).toStrictEqual([
      ['BI(ab) BI(ab) EI S', true],
      ['BI(ab) BI(ab) EI S', true],
      [`BI(ab EI ${inner}) S`, true],
      [`BI(ab EI ${inner}) S`, false],
      ['BI(ab) BI(ab) EI S', false],
      ['BI(ab) BI(ab) EI S', true],
    ]);
    expect([readings.dependent, readings.kept(one.components)?.value, one.asked]).toStrictEqual([true, 'BI(ab) BI(ab) EI S', ['Z', 'Y']]);
    expect(readings.kept(resources({ Z: 2 }).components)).toBeUndefined();
  });

  it('asks for a space named again once, and keeps nothing of a space given as an array', () => {
    const { components, asked } = resources({ array: 3, Z: 4 });
    const readings = new SpaceReadings<ReadonlyArray<number | undefined>>();
    const spaces: ReadonlyArray<PdfDirectObject> = [pdfArray([pdfName('ICCBased')]), pdfName('Z'), pdfName('Z')];
    const read = (from: SpaceComponents) => readings.read(from, given => spaces.map(space => given(space)));
    expect([read(components), asked]).toStrictEqual([
      [3, 4, 4],
      ['array', 'Z'],
    ]);
    const other = resources({ array: 1, Z: 4 });
    expect([read(other.components), other.asked]).toStrictEqual([[3, 4, 4], ['Z']]);
  });

  // The second image names /Y, which only a reading of one component a pixel in /Z meets.
  it('gives each reading once with the scopes that give it, asking each scope for a space once however many contents name it', () => {
    const inner = 'BI /W 1 /H 1 /BPC 8 /CS /Y ID a EI EI ';
    const content = `BI /W 2 /H 1 /BPC 8 /CS /Z ID ab EI ${inner}EI S`;
    const [Z, Y] = [(6 + inner.length) / 2, 4];
    const counts = { a: { Z: 1, Y: 1 }, b: { Z, Y: 1 }, c: { Z: 1, Y }, d: { Z: 1, Y: 1 }, e: { Z, Y } };
    const asked: Array<string> = [];
    const scopes = new SpaceScopes<keyof typeof counts>(['a', 'b', 'c', 'd', 'e'], scope => space => {
      const name = nameOf(space) ?? '';
      asked.push(`${scope} ${name}`);
      return name === 'Z' || name === 'Y' ? counts[scope][name] : undefined;
    });
    const read = (): ReadonlyArray<readonly [string, ReadonlyArray<string>]> => {
      const readings = new SpaceReadings<string>();
      return Array.from(
        readings.each(scopes, components => operatorsOf(content, components)),
        ({ value, scopes: { scopes: from } }) => [value, from] as const,
      );
    };
    const expected = [
      ['BI(ab) BI(a) EI EI S', ['a', 'd']],
      ['BI(ab) BI(a EI) EI S', ['c']],
      [`BI(ab EI ${inner}) S`, ['b', 'e']],
    ];
    expect([inOperation(read), asked.filter(each => each.startsWith('d'))]).toStrictEqual([expected, ['d Z', 'd Y']]);
    // A second content is read with the first scope of each part alone.
    asked.length = 0;
    expect([inOperation(read), asked.filter(each => /^[de]/u.test(each))]).toStrictEqual([expected, []]);
  });

  it('keeps nothing of a reading that throws', () => {
    const readings = new SpaceReadings<string>();
    const { components } = resources({ Z: 3 });
    expect(() =>
      readings.read(components, given => {
        given(pdfName('Z'));
        throw new RangeError('stopped');
      }),
    ).toThrow(RangeError);
    expect([readings.dependent, readings.kept(components), readings.read(components, () => 'read')]).toStrictEqual([false, undefined, 'read']);
  });
});
