import type { ParsedPdfDate } from '../../date/pdfDate.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { parsePdfDate, pdfDate, pdfDateString } from '../../date/pdfDate.ts';

import { compareDates, finerThan, instant, parseXmpDate, pdfDateText, xmpDateString, xmpDateText } from './xmpDate.ts';

const described = (text: string): ReadonlyArray<unknown> | undefined => {
  const parsed = parseXmpDate(text);
  return parsed === undefined ? undefined : [pdfDateString(parsed.date), parsed.precision, parsed.zone];
};

const agreement = (pdf: string, xmp: string): string => {
  const left = parsePdfDate(pdf);
  const right = parseXmpDate(xmp);
  return left === undefined || right === undefined ? 'unparsed' : compareDates(left, right);
};

// A date written as a PDF date and as an XMP date.
const both = (value: ParsedPdfDate | undefined): ReadonlyArray<string> => (value === undefined ? [] : [pdfDateText(value), xmpDateText(value)]);

describe('dates in XMP', () => {
  it('reads every form of XMP Part 1 8.2.1.2', () => {
    expect(
      ['2024', '2024-02', '2024-02-29', '2024-02-29T12:34Z', '2024-02-29T12:34:56+09:00', '2024-02-29T12:34:56.789-05:30', '2024-02-29T12:34:56'].map(text =>
        described(text),
      ),
    ).toStrictEqual([
      ['D:20240101000000Z', 'year', 'absent'],
      ['D:20240201000000Z', 'month', 'absent'],
      ['D:20240229000000Z', 'day', 'absent'],
      ['D:20240229123400Z', 'minute', 'explicit'],
      ["D:20240229123456+09'00", 'second', 'explicit'],
      ["D:20240229123456-05'30", 'second', 'explicit'],
      ['D:20240229123456Z', 'second', 'absent'],
    ]);
  });

  it('rejects other forms', () => {
    const rejected = [
      '',
      '24',
      '2024-2',
      '2024-02-30',
      '2024-02-29T12',
      '2024-02-29T12:34:56+0900',
      '2024-02-29 12:34:56Z',
      '2024-02-29T24:00:00Z',
      '2024-02-29T12:34:56.Z',
      '2024-02-29T12:34:56+24:00',
      '2024-02-29T12:34:56+09:60',
      '2024-12-31T23:59:60Z',
    ];
    expect(rejected.filter(text => parseXmpDate(text) !== undefined)).toStrictEqual([]);
  });

  it('writes a PDF date with its offset', () => {
    const fields = { year: 2024, month: 2, day: 29, hour: 12, minute: 34, second: 56 };
    expect([
      xmpDateString(pdfDate({ ...fields, offset: 'Z' })),
      xmpDateString(pdfDate({ ...fields, offset: { sign: '+', hours: 9, minutes: 0 } })),
      xmpDateString(pdfDate({ ...fields, offset: { sign: '-', hours: 5, minutes: 30 } })),
    ]).toStrictEqual(['2024-02-29T12:34:56Z', '2024-02-29T12:34:56+09:00', '2024-02-29T12:34:56-05:30']);
  });

  it('writes a date to its own precision on either side', () => {
    expect([
      both(parsePdfDate('D:2024')),
      both(parsePdfDate('D:202402')),
      both(parsePdfDate("D:2024022912+09'00")),
      both(parsePdfDate('D:20240229123456')),
      both(parseXmpDate('2024-02-29T12:34-05:30')),
      both(parseXmpDate('2024-02-29T12:34:56')),
    ]).toStrictEqual([
      ['D:2024', '2024'],
      ['D:202402', '2024-02'],
      ["D:20240229120000+09'00", '2024-02-29T12:00+09:00'],
      ['D:20240229', '2024-02-29T12:34:56Z'],
      ["D:20240229123400-05'30", '2024-02-29T12:34-05:30'],
      ['D:20240229', '2024-02-29T12:34:56Z'],
    ]);
  });

  it('compares the same instant at the coarser precision', () => {
    expect([
      agreement("D:20030826163921-06'00'", '2003-08-26T22:39:21Z'),
      agreement("D:20030826163921-06'00'", '2003-08-26T23:39:02Z'),
      agreement("D:20030826163921-06'00'", '2003-08-26T16:39-06:00'),
      agreement("D:20030826163921-06'00'", '2003-08-26T16:40-06:00'),
      agreement('D:20030826', '2003-08-26T16:39:21-06:00'),
      agreement('D:2003082622', '2003-08-26T22:39:21Z'),
      agreement('D:20030826163921', '2003-08-26T16:39:21Z'),
      agreement('D:20030826163921Z', '2003-08-26T16:39:21.9Z'),
    ]).toStrictEqual(['equal', 'different', 'equal', 'different', 'equal', 'equal', 'equal', 'equal']);
  });

  it('takes a coarse time as the hour or minute it names in its own time zone', () => {
    expect([
      agreement("D:2024030112+05'30'", '2024-03-01T12:45:00+05:30'),
      agreement("D:2024030112+05'30'", '2024-03-01T06:45:00Z'),
      agreement("D:2024030112+05'30'", '2024-03-01T13:10:00+05:30'),
      agreement("D:202403011245+05'45'", '2024-03-01T12:45:30+05:45'),
      agreement("D:20240301124530+05'45'", '2024-03-01T12:45+05:45'),
      agreement("D:2024030112+05'30'", '2024-03-01T12:00+06:00'),
    ]).toStrictEqual(['equal', 'equal', 'different', 'equal', 'equal', 'different']);
  });

  it('compares a minute from its first second to the second before the next minute', () => {
    const pdf = "D:202403011245+05'45'";
    const times = ['06:59:59', '07:00:00', '07:00:59', '07:01:00'];
    expect(times.map(time => agreement(pdf, `2024-03-01T${time}Z`))).toStrictEqual(['different', 'equal', 'equal', 'different']);
  });

  it('compares times in the years 0 to 99 as those years', () => {
    expect([
      agreement('D:19990101000000Z', '0099-01-01T00:00:00Z'),
      agreement('D:00990101000000Z', '0099-01-01T00:00:00Z'),
      agreement("D:00000101000000+01'00'", '0000-01-01T00:00:00+01:00'),
    ]).toStrictEqual(['different', 'equal', 'equal']);
    expect(instant(pdfDate({ year: 99, month: 1, day: 1, hour: 0, minute: 0, second: 0, offset: 'Z' }))).toBe(-59_042_995_200_000);
  });

  // The coarser value decides how many fields are compared, so a year names every month and day of that year.
  it.each([
    ['D:2003', '2003-08', 'equal'],
    ['D:2004', '2003-08', 'different'],
    ['D:200308', '2003-08-26T10:00Z', 'equal'],
    ['D:200309', '2003-08-26T10:00Z', 'different'],
    ['D:20030826', '2003-08', 'equal'],
    ['D:20030926', '2003-08', 'different'],
  ])('compares %s with %s at the coarser precision as %s', (pdf, xmp, expected) => {
    expect(agreement(pdf, xmp)).toBe(expected);
  });

  it('orders precisions from year to second', () => {
    const pairs = [
      [parsePdfDate('D:20240229123456Z'), parsePdfDate('D:202402291234Z')],
      [parsePdfDate('D:202402291234Z'), parsePdfDate('D:202402291234Z')],
      [parsePdfDate('D:2024'), parsePdfDate('D:202402')],
    ];
    expect(pairs.map(([left, right]) => (left === undefined || right === undefined ? 'unparsed' : finerThan(left, right)))).toStrictEqual([true, false, false]);
  });

  it('cannot compare a time without a time zone designator', () => {
    expect([agreement('D:20030826163921Z', '2003-08-26T16:39:21'), agreement('D:20030826', '2003-08-26'), agreement('D:20030827', '2003-08-26')]).toStrictEqual(
      ['indeterminate', 'equal', 'different'],
    );
  });
});

describe('properties', () => {
  const offset = fc.oneof(
    fc.constant('Z' as const),
    fc
      .tuple(fc.constantFrom('+' as const, '-' as const), fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
      .map(([sign, hours, minutes]) => ({ sign, hours, minutes })),
  );
  // Days stop at 28 so that every generated month has the day.
  const date = fc
    .record({
      year: fc.integer({ min: 0, max: 9999 }),
      month: fc.integer({ min: 1, max: 12 }),
      day: fc.integer({ min: 1, max: 28 }),
      hour: fc.integer({ min: 0, max: 23 }),
      minute: fc.integer({ min: 0, max: 59 }),
      second: fc.integer({ min: 0, max: 59 }),
      offset,
    })
    .map(pdfDate);

  it('reads back every PDF date it writes as an XMP date', async () => {
    await fc.assert(
      fc.property(date, value => {
        expect(parseXmpDate(xmpDateString(value))).toStrictEqual({ date: value, precision: 'second', zone: 'explicit' });
      }),
    );
  });

  it('writes a time with a time zone as a PDF date and an XMP date that compare equal at its precision', async () => {
    await fc.assert(
      fc.property(date, fc.constantFrom('hour' as const, 'minute' as const, 'second' as const), (value, precision) => {
        // A coarser precision leaves the finer fields at their defaults, as parsePdfDate reads them.
        const parsed: ParsedPdfDate = {
          date: pdfDate({ ...value, minute: precision === 'hour' ? 0 : value.minute, second: precision === 'second' ? value.second : 0 }),
          precision,
          zone: 'explicit',
        };
        const pdf = parsePdfDate(pdfDateText(parsed));
        const xmp = parseXmpDate(xmpDateText(parsed));
        expect([pdf === undefined || xmp === undefined ? 'unparsed' : compareDates(pdf, xmp), xmp?.precision]).toStrictEqual([
          'equal',
          precision === 'hour' ? 'minute' : precision,
        ]);
      }),
    );
  });
});
