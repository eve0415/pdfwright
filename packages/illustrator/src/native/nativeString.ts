import { ValidationError } from '@pdfwright/core';

const encoder = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

export const isUtf8 = (bytes: Uint8Array): boolean => {
  try {
    utf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
};

// PostScript Language Reference, 3.2.2 and ISO 32000-1:2008, 7.3.4.2 define the literal delimiters and octal byte escapes.
const escapeLiteral = (bytes: Uint8Array, escapeHighBytes: boolean): Uint8Array => {
  const escaped = [40];
  for (const byte of bytes) {
    if (byte < 32 || byte === 127 || (byte > 127 && escapeHighBytes)) {
      escaped.push(92, 48 + (byte >> 6), 48 + ((byte >> 3) & 7), 48 + (byte & 7));
    } else {
      if (byte === 40 || byte === 41 || byte === 92) {
        escaped.push(92);
      }
      escaped.push(byte);
    }
  }
  escaped.push(41);
  return Uint8Array.from(escaped);
};

export const escapeNativeBytes = (bytes: Uint8Array): Uint8Array => escapeLiteral(bytes, bytes.some(byte => byte > 127) && !isUtf8(bytes));

/** Encodes a PostScript literal string, preserving UTF-8 bytes in name fields. */
export const escapeNativeString = (value: string, encoding: 'utf8' | 'ascii' = 'utf8'): Uint8Array => {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && code >= 0xd8_00 && code <= 0xdf_ff) {
      throw new ValidationError('native strings cannot contain lone surrogates', 'illustrator-model');
    }
  }
  const bytes = encoder.encode(value);
  for (const byte of bytes) {
    if (byte < 32 || byte === 127) {
      throw new ValidationError('native strings cannot contain control characters', 'illustrator-model');
    }
    if (encoding === 'ascii' && byte > 127) {
      throw new ValidationError('native field requires ASCII', 'illustrator-model');
    }
  }
  return escapeLiteral(bytes, false);
};

/** Escapes a layer name into an XML name for its XMLUID; two different names can escape alike, which `layerXmlIdentifiers` resolves. */
export const escapeXmlIdentifier = (name: string): string => {
  let output = '';
  for (const character of name) {
    if (character === ' ') {
      output += '_';
    } else if (character === '_') {
      output += '_x5f_';
    } else if (character === '%') {
      output += '_x25_';
    } else if (output.length === 0 ? /^[\p{L}_]$/u.test(character) : /^[\p{L}\p{M}\p{N}_.-]$/u.test(character)) {
      output += character;
    } else {
      output += `_x${String(character.codePointAt(0)?.toString(16))}_`;
    }
  }
  return output;
};

/**
 * Gives each layer, in paint order, an XMLUID that no other layer in the document uses.
 * A layer keeps its escaped name unless an earlier layer's name escaped alike; that later layer gets its escaped name followed by `_n_`, with the smallest n from 1 that is neither another layer's escaped name nor an identifier already given.
 * XML 1.0, 2.3, production [4a]: digits and the underscore are name characters, so the suffix keeps the identifier an XML name.
 */
export const layerXmlIdentifiers = (names: ReadonlyArray<string>): Array<string> => {
  const escaped = names.map(name => escapeXmlIdentifier(name));
  const reserved = new Set(escaped);
  const given = new Set<string>();
  // The next number to try for each escaped name, so every number is tried at most once per escaped name and the whole pass stays linear in the layer count.
  const nextSuffix = new Map<string, number>();
  return escaped.map(identifier => {
    if (!given.has(identifier)) {
      given.add(identifier);
      return identifier;
    }
    let suffix = nextSuffix.get(identifier) ?? 1;
    let candidate = `${identifier}_${String(suffix)}_`;
    while (reserved.has(candidate) || given.has(candidate)) {
      suffix++;
      candidate = `${identifier}_${String(suffix)}_`;
    }
    nextSuffix.set(identifier, suffix + 1);
    given.add(candidate);
    return candidate;
  });
};
