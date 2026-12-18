import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

/** The text `readColorantName` reads a colorant name's bytes as, and the encoding it read them in. */
export interface ColorantNameText {
  /** The name as text. */
  readonly text: string;
  /** `utf8` for bytes that are valid UTF-8, `shift_jis` for other bytes read as Windows-31J. */
  readonly encoding: 'utf8' | 'shift_jis';
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The text of a colorant name's bytes when they are valid UTF-8, a byte order mark kept as U+FEFF, since the bytes are the name; otherwise undefined. */
export const colorantText = (bytes: Uint8Array): string | undefined => {
  // ISO 32000-1:2008, 7.3.5 recommends UTF-8 when interpreting a colorant name as text.
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
};

// Constructed for each call, since a runtime without the decoder, such as Node built without full ICU, throws RangeError here.
const shiftJisText = (bytes: Uint8Array): string | undefined => {
  try {
    return new TextDecoder('shift_jis', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return undefined;
  }
};

// The code points that Shift_JIS decoders of different runtimes read differently: Node's ICU table reads 1A, 1C and 7F as other controls and refuses 80, which the WHATWG decoder reads as U+0080, and workerd refuses the F9 row, which the WHATWG decoder reads as private use.
const sharedByRuntimes = (text: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit <= 0x1f || unit === 0x7f || unit === 0x80 || (unit >= 0xe0_00 && unit <= 0xf8_ff)) {
      return false;
    }
  }
  return true;
};

/**
 * Reads the bytes of a colorant name, such as `ColorantUse.name` from `listColorants`, a Separation paint's `colorantBytes`, or one entry of a DeviceN paint's `colorantBytes`, as text: as UTF-8 when they are valid UTF-8, which ISO 32000-1:2008, 7.3.5 recommends for a name interpreted as text, a byte order mark kept as U+FEFF since the bytes are the name; otherwise as Shift_JIS, the encoding Illustrator on a Japanese system writes spot names in, through the runtime's WHATWG `shift_jis` decoder, which is Windows-31J, so NEC and IBM extensions read.
 * A Shift_JIS reading that holds a C0 control, U+007F, U+0080 or a private-use character (U+E000 to U+F8FF) is no reading, since runtimes' decoders differ there, so a name with a user-defined character (lead bytes F0 to F9) has none. Bytes that are neither, and bytes that are not UTF-8 in a runtime without a Shift_JIS decoder, such as Node built without full ICU, give undefined.
 * A name's bytes carry no encoding (7.3.5), so this is a reading, not a detection: bytes valid in both encodings read as UTF-8, and single-byte Latin text can read as Shift_JIS, as WinAnsi `52 E9 66 6C 65 78` (Réflex) reads `R馭lex`.
 * A value that is not a `Uint8Array` throws `InvalidArgumentError`.
 */
export const readColorantName = (bytes: Uint8Array): ColorantNameText | undefined => {
  if (!isUint8Array(bytes)) {
    throw new InvalidArgumentError('readColorantName needs the bytes of a name as a Uint8Array', 'invalid-stream-data', 'bytes');
  }
  const utf8 = colorantText(bytes);
  if (utf8 !== undefined) {
    return { text: utf8, encoding: 'utf8' };
  }
  const text = shiftJisText(bytes);
  return text === undefined || !sharedByRuntimes(text) ? undefined : { text, encoding: 'shift_jis' };
};
