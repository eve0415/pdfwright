import type { ParsedPdfDate, PdfDate, PdfDateComponents, PdfDatePrecision } from '../../date/pdfDate.ts';

import { clockDigits, parsePdfDate, PRECISIONS, reaches, zoneText } from '../../date/pdfDate.ts';

export interface XmpDate {
  /** The date with omitted fields at their defaults, and offset Z when the value has no time zone designator. */
  readonly date: PdfDate;
  readonly precision: Exclude<PdfDatePrecision, 'hour'>;
  /** Whether the value has a time zone designator; a value without a time has none. */
  readonly zone: 'explicit' | 'absent';
}

// XMP Part 1 8.2.1.2: YYYY, YYYY-MM, YYYY-MM-DD, YYYY-MM-DDThh:mmTZD, YYYY-MM-DDThh:mm:ssTZD, YYYY-MM-DDThh:mm:ss.sTZD, where "The time zone designator need not be present in XMP".
const XMP_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/u;

/** Reads an XMP date (XMP Part 1 8.2.1.2); undefined for any other text or a day that does not exist. */
export const parseXmpDate = (text: string): XmpDate | undefined => {
  const match = XMP_DATE.exec(text);
  if (match === null) {
    return undefined;
  }
  const [, year = '', month, day, hour, minute, second, zone] = match;
  const clock = `${year}${month ?? ''}${day ?? ''}${hour ?? ''}${minute ?? ''}${second ?? ''}`;
  const offset = zone === undefined || zone === 'Z' ? 'Z' : `${zone.slice(0, 3)}'${zone.slice(4)}`;
  // The same fields as a PDF date string, which checks their ranges and the calendar day.
  const parsed = parsePdfDate(`D:${clock}${offset}`);
  if (parsed === undefined) {
    return undefined;
  }
  const precision = parsed.precision === 'hour' ? 'minute' : parsed.precision;
  return { date: parsed.date, precision, zone: zone === undefined ? 'absent' : 'explicit' };
};

/** Whether `left` gives a later field than `right`. */
export const finerThan = (left: ParsedPdfDate, right: ParsedPdfDate): boolean => PRECISIONS.indexOf(left.precision) > PRECISIONS.indexOf(right.precision);

/**
 * Writes a date as an XMP date to its own precision (XMP Part 1 8.2.1.2), adding nothing but the minutes of an hour, which XMP cannot give alone.
 * A time's designator is its offset, and Z for a PDF date without one, which ISO 32000-1:2008, 7.9.4 has "considered to be GMT".
 */
export const xmpDateText = (value: ParsedPdfDate): string => {
  const [year, month, dayOfMonth, hour, minute, second] = clockDigits(value.date);
  const day = [year, ...(reaches(value, 'month') ? [month] : []), ...(reaches(value, 'day') ? [dayOfMonth] : [])].join('-');
  if (!reaches(value, 'hour')) {
    return day;
  }
  return `${day}T${hour}:${minute}${reaches(value, 'second') ? `:${second}` : ''}${zoneText(value.date.offset, ':')}`;
};

/** Writes a PDF date as an XMP date with seconds and its time zone designator, keeping the local time as XMP Part 1 8.2.1.2 recommends. */
export const xmpDateString = (date: PdfDate): string => xmpDateText({ date, precision: 'second', zone: 'explicit' });

const UNIT_MS: Readonly<Record<'hour' | 'minute' | 'second', number>> = { hour: 3_600_000, minute: 60_000, second: 1000 };

const offsetMinutes = (offset: PdfDateComponents['offset']): number =>
  offset === 'Z' ? 0 : (offset.sign === '-' ? -1 : 1) * (offset.hours * 60 + offset.minutes);

/** Milliseconds since 1970-01-01T00:00:00Z; years 0 to 99 are those years, not 1900 to 1999 as Date.UTC reads them. */
export const instant = (date: PdfDate): number => {
  const time = new Date(0);
  time.setUTCFullYear(date.year, date.month - 1, date.day);
  time.setUTCHours(date.hour, date.minute, date.second, 0);
  return time.getTime() - offsetMinutes(date.offset) * 60_000;
};

/**
 * Whether a PDF date and an XMP date name the same time at the coarser of their precisions.
 * Dates are compared by their fields; times as instants, with a PDF date without offset read as GMT (ISO 32000-1:2008, 7.9.4) and an XMP time without a designator as unknown, since XMP Part 1 8.2.1.2 says "an XMP processor should not assume anything about the missing time zone".
 */
export const compareDates = (pdf: ParsedPdfDate, xmp: XmpDate): 'equal' | 'different' | 'indeterminate' => {
  const precision = PRECISIONS[Math.min(PRECISIONS.indexOf(pdf.precision), PRECISIONS.indexOf(xmp.precision))] ?? 'year';
  if (precision === 'year' || precision === 'month' || precision === 'day') {
    const count = PRECISIONS.indexOf(precision) + 1;
    const fields = (date: PdfDate): string => [date.year, date.month, date.day].slice(0, count).join('-');
    const same = fields(pdf.date) === fields(xmp.date);
    return same ? 'equal' : 'different';
  }
  if (xmp.zone === 'absent') {
    return 'indeterminate';
  }
  // The coarser value names an hour or minute of its own local time, which a finer value must fall within; UTC hours would split an hour of a +05:30 zone.
  const [coarse, fine] = pdf.precision === precision ? [pdf, xmp] : [xmp, pdf];
  const start = instant(coarse.date);
  const at = instant(fine.date);
  if (fine.precision === precision) {
    return start === at ? 'equal' : 'different';
  }
  return at >= start && at < start + UNIT_MS[precision] ? 'equal' : 'different';
};
