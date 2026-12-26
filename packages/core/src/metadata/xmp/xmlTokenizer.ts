import type { WorkBudget } from '../../error/workBudget.ts';

import { VALUE_WEIGHT } from '../../error/workBudget.ts';
import { TextBuffer } from '../../unicode/textBuffer.ts';

import { RefusalError } from './xmlRefusal.ts';

/** A half-open range: start inclusive, end exclusive. XmpProperty.span uses byte offsets in the input packet; tokenizer spans use UTF-16 code unit offsets in decoded text. */
export interface XmlSpan {
  readonly start: number;
  readonly end: number;
}

export interface XmlAttribute {
  /** The qualified name as written, prefix included. */
  readonly name: string;
  /** The value with references expanded and white space normalized. */
  readonly value: string;
  /** From the first character of the name to the closing quote. */
  readonly span: XmlSpan;
}

export type XmlToken =
  | { readonly kind: 'start'; readonly name: string; readonly attributes: ReadonlyArray<XmlAttribute>; readonly selfClosing: boolean; readonly span: XmlSpan }
  | { readonly kind: 'end'; readonly name: string; readonly span: XmlSpan }
  | { readonly kind: 'text'; readonly text: string; readonly span: XmlSpan }
  | { readonly kind: 'cdata'; readonly text: string; readonly span: XmlSpan }
  | { readonly kind: 'comment'; readonly span: XmlSpan }
  | { readonly kind: 'pi'; readonly target: string; readonly content: string; readonly span: XmlSpan };

/** Why text is not read: a DOCTYPE declaration, an entity other than the five predefined ones, a limit, or text that is not well-formed XML. */
export type XmlRefusal = 'doctype' | 'undefined-entity' | 'too-deep' | 'too-many-attributes' | 'too-many-tokens' | 'invalid-character' | 'not-well-formed';

export type XmlTokens =
  | { readonly ok: true; readonly tokens: ReadonlyArray<XmlToken> }
  | { readonly ok: false; readonly reason: XmlRefusal; readonly offset: number };

export type XmlVisitResult = { readonly ok: true } | { readonly ok: false; readonly reason: XmlRefusal; readonly offset: number };

export interface XmlLimits {
  /** Deepest element nesting; default 64. */
  readonly maxDepth: number;
  /** Most attributes on one element; default 256. */
  readonly maxAttributes: number;
  /** Most tokens in one packet; default 160,000. */
  readonly maxTokens: number;
}

export const DEFAULT_XML_LIMITS: XmlLimits = { maxDepth: 64, maxAttributes: 256, maxTokens: 160_000 };

/** A character XML 1.0 (Fifth Edition), 2.2, production [2] Char, leaves out: one other than tab, line feed, carriage return and the scalar values from U+0020 other than surrogates, U+FFFE and U+FFFF. None can appear in XML text, even as a reference. */
export const INVALID_CHARACTER: RegExp = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u;
// XML 1.0, 2.3, productions [4] and [4a], widened to every character from U+0080, since a name only has to be matched against its closing tag and namespace declarations.
const NAME = /[A-Za-z_:\u0080-\u{10FFFF}][\w.:\u0080-\u{10FFFF}-]*/uy;
const SPACE = /[ \t\r\n]*/uy;
// XML 1.0, 4.6: the five predefined entities.
const PREDEFINED: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['apos', "'"],
  ['quot', '"'],
]);

const isCharacter = (code: number): boolean => !INVALID_CHARACTER.test(String.fromCodePoint(code));

// XML 1.0, 4.1, production [66] CharRef: '&#' [0-9]+ ';' | '&#x' [0-9a-fA-F]+ ';', so any number of leading zeros, and the number must name a Char.
const characterReference = (name: string): number | undefined => {
  const decimal = /^#(\d+)$/u.exec(name);
  if (decimal !== null) {
    return Number(decimal[1]);
  }
  const hex = /^#x([\dA-Fa-f]+)$/u.exec(name);
  return hex === null ? undefined : Number.parseInt(hex[1] ?? '', 16);
};

/** Expands character and predefined entity references in `raw`, whose first character is at `offset` of the text. */
const expandReferences = (raw: string, offset: number): string => {
  let at = raw.indexOf('&');
  if (at === -1) {
    return raw;
  }
  const result = new TextBuffer();
  let from = 0;
  for (; at !== -1; at = raw.indexOf('&', from)) {
    result.append(raw, from, at);
    const end = raw.indexOf(';', at);
    if (end === -1) {
      throw new RefusalError('not-well-formed', offset + at);
    }
    const name = raw.slice(at + 1, end);
    const code = characterReference(name);
    if (code === undefined) {
      const replacement = PREDEFINED.get(name);
      if (replacement === undefined) {
        throw new RefusalError(/^[A-Za-z_:]/u.test(name) ? 'undefined-entity' : 'not-well-formed', offset + at);
      }
      result.append(replacement, 0, replacement.length);
    } else {
      if (code > 0x10_ff_ff || !isCharacter(code)) {
        throw new RefusalError('invalid-character', offset + at);
      }
      result.push(code);
    }
    from = end + 1;
  }
  result.append(raw, from, raw.length);
  return result.text();
};

// XML 1.0, 2.11: every CR LF pair and every CR not followed by LF reads as LF.
const normalizeLineEnds = (text: string): string => text.replaceAll(/\r\n?/gu, '\n');

class Tokenizer {
  private readonly text: string;
  private readonly limits: XmlLimits;
  private readonly visit: (token: XmlToken) => void;
  private readonly work: WorkBudget | undefined;
  private tokenCount = 0;
  private readonly open: Array<string> = [];
  private position = 0;
  private rootClosed = false;
  private rootSeen = false;
  private trailerSeen = false;

  constructor(text: string, limits: XmlLimits, visit: (token: XmlToken) => void, work: WorkBudget | undefined) {
    this.text = text;
    this.limits = limits;
    this.visit = visit;
    this.work = work;
  }

  private emit(token: XmlToken): void {
    this.tokenCount++;
    this.visit(token);
  }

  private match(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.position;
    const found = pattern.exec(this.text);
    if (found === null) {
      return undefined;
    }
    this.position = pattern.lastIndex;
    return found[0];
  }

  private expect(literal: string): void {
    if (!this.text.startsWith(literal, this.position)) {
      throw new RefusalError('not-well-formed', this.position);
    }
    this.position += literal.length;
  }

  private name(): string {
    const name = this.match(NAME);
    if (name === undefined || name === '') {
      throw new RefusalError('not-well-formed', this.position);
    }
    return name;
  }

  private until(terminator: string): number {
    const end = this.text.indexOf(terminator, this.position);
    if (end === -1) {
      throw new RefusalError('not-well-formed', this.position);
    }
    return end;
  }

  private attribute(): XmlAttribute {
    const start = this.position;
    const name = this.name();
    this.match(SPACE);
    this.expect('=');
    this.match(SPACE);
    const quote = this.text[this.position];
    if (quote !== '"' && quote !== "'") {
      throw new RefusalError('not-well-formed', this.position);
    }
    this.position++;
    const end = this.until(quote);
    const raw = this.text.slice(this.position, end);
    if (raw.includes('<')) {
      throw new RefusalError('not-well-formed', this.position + raw.indexOf('<'));
    }
    // XML 1.0, 3.3.3: each literal white space character of an attribute value reads as a space.
    const value = expandReferences(raw.replaceAll(/\r\n|[\t\n\r]/gu, ' '), this.position);
    this.position = end + 1;
    return { name, value, span: { start, end: this.position } };
  }

  // Whether the start tag at `start` ends with "/>", found by skipping quoted attribute values, so that the depth limit can be checked before the tag is read; undefined when it has no end.
  private endsEmpty(start: number): boolean | undefined {
    const { text } = this;
    for (let position = start + 1; position < text.length; position++) {
      const character = text[position];
      if (character === '"' || character === "'") {
        const close = text.indexOf(character, position + 1);
        if (close === -1) {
          return undefined;
        }
        position = close;
      } else if (character === '>') {
        return text[position - 1] === '/';
      }
    }
    return undefined;
  }

  private startTag(): void {
    const start = this.position;
    if (this.rootClosed) {
      throw new RefusalError('not-well-formed', start);
    }
    // An element with content past the depth limit is refused before its start tag is read; an empty-element tag opens no level.
    if (this.open.length >= this.limits.maxDepth && this.endsEmpty(start) === false) {
      throw new RefusalError('too-deep', start);
    }
    this.position++;
    const name = this.name();
    const attributes: Array<XmlAttribute> = [];
    const names = new Set<string>();
    for (;;) {
      const space = this.match(SPACE) ?? '';
      if (this.text.startsWith('/>', this.position) || this.text.startsWith('>', this.position)) {
        break;
      }
      // The attribute past the limit is refused before it is read, so that nothing in it or after it decides the refusal.
      if (attributes.length >= this.limits.maxAttributes) {
        throw new RefusalError('too-many-attributes', this.position);
      }
      if (space === '') {
        throw new RefusalError('not-well-formed', this.position);
      }
      this.work?.charge(VALUE_WEIGHT);
      const attribute = this.attribute();
      // XML 1.0, 3.1, well-formedness constraint Unique Att Spec.
      if (names.has(attribute.name)) {
        throw new RefusalError('not-well-formed', attribute.span.start);
      }
      names.add(attribute.name);
      attributes.push(attribute);
    }
    const selfClosing = this.text.startsWith('/>', this.position);
    this.position += selfClosing ? 2 : 1;
    // A start tag whose end the scan above could not find, but the lexer did, is checked here.
    if (!selfClosing && this.open.length >= this.limits.maxDepth) {
      throw new RefusalError('too-deep', start);
    }
    this.emit({ kind: 'start', name, attributes, selfClosing, span: { start, end: this.position } });
    this.rootSeen = true;
    if (selfClosing) {
      if (this.open.length === 0) {
        this.rootClosed = true;
      }
      return;
    }
    this.open.push(name);
  }

  private endTag(): void {
    const start = this.position;
    this.position += 2;
    const name = this.name();
    this.match(SPACE);
    this.expect('>');
    // XML 1.0, 3, well-formedness constraint Element Type Match.
    if (this.open.pop() !== name) {
      throw new RefusalError('not-well-formed', start);
    }
    if (this.open.length === 0) {
      this.rootClosed = true;
    }
    this.emit({ kind: 'end', name, span: { start, end: this.position } });
  }

  private markup(): void {
    const start = this.position;
    const { text } = this;
    if (text.startsWith('<!--', start)) {
      this.position += 4;
      const end = this.until('-->');
      // XML 1.0, 2.5, production [15] Comment: '<!--' ((Char - '-') | ('-' (Char - '-')))* '-->', so the content holds no "--" and does not end with a hyphen ("the grammar does not allow a comment ending in --->").
      const content = text.slice(this.position, end);
      if (content.includes('--') || content.endsWith('-')) {
        throw new RefusalError('not-well-formed', start);
      }
      this.position = end + 3;
      this.emit({ kind: 'comment', span: { start, end: this.position } });
    } else if (text.startsWith('<![CDATA[', start)) {
      if (this.open.length === 0) {
        throw new RefusalError('not-well-formed', start);
      }
      this.position += 9;
      const end = this.until(']]>');
      const data = normalizeLineEnds(text.slice(this.position, end));
      this.position = end + 3;
      this.emit({ kind: 'cdata', text: data, span: { start, end: this.position } });
    } else if (text.startsWith('<!DOCTYPE', start)) {
      // A document type declaration can declare entities, including external ones; none is read.
      throw new RefusalError('doctype', start);
    } else if (text.startsWith('<?', start)) {
      this.position += 2;
      const target = this.name();
      const end = this.until('?>');
      const content = text.slice(this.position, end).replace(/^[ \t\r\n]+/u, '');
      this.position = end + 2;
      this.emit({ kind: 'pi', target, content, span: { start, end: this.position } });
      // XMP Part 1 7.3.2: a wrapped packet is "a header PI, the serialized XMP data model (the XMP packet) with optional white-space padding, and a trailer PI", so the trailer after the root element ends the packet.
      this.trailerSeen = this.rootClosed && target === 'xpacket' && content.startsWith('end=');
    } else if (text.startsWith('</', start)) {
      this.endTag();
    } else if (text.startsWith('<!', start)) {
      throw new RefusalError('not-well-formed', start);
    } else {
      this.startTag();
    }
  }

  private characterData(): void {
    const start = this.position;
    const end = this.text.indexOf('<', start);
    this.position = end === -1 ? this.text.length : end;
    const raw = this.text.slice(start, this.position);
    // XML 1.0, 2.8 and 2.1: only white space (and a leading byte-order mark) may stand outside the root element.
    if (this.open.length === 0) {
      const blank = start === 0 ? raw.replace(/^\u{FEFF}/u, '') : raw;
      if (!/^[ \t\r\n]*$/u.test(blank)) {
        throw new RefusalError('not-well-formed', start);
      }
      return;
    }
    if (raw.includes(']]>')) {
      throw new RefusalError('not-well-formed', start + raw.indexOf(']]>'));
    }
    this.emit({ kind: 'text', text: expandReferences(normalizeLineEnds(raw), start), span: { start, end: this.position } });
  }

  // What follows the packet trailer, such as padding with NUL bytes, is not read; an invalid character before it is refused.
  run(): void {
    const invalid = INVALID_CHARACTER.exec(this.text)?.index ?? this.text.length;
    while (!this.trailerSeen && this.position < this.text.length) {
      // Markup always makes a token, and so does character data inside the root element, an invalid character included; the token past the limit is refused before it is read.
      const makesToken = this.text[this.position] === '<' || this.open.length > 0;
      if (this.tokenCount >= this.limits.maxTokens && makesToken) {
        throw new RefusalError('too-many-tokens', this.position);
      }
      if (this.position >= invalid) {
        break;
      }
      if (makesToken) {
        this.work?.charge(VALUE_WEIGHT);
      }
      try {
        if (this.text[this.position] === '<') {
          this.markup();
        } else {
          this.characterData();
        }
      } catch (error: unknown) {
        // Markup that runs into the invalid character is refused for that character.
        const intoInvalid = error instanceof RefusalError && error.reason === 'not-well-formed' && error.offset >= invalid;
        throw intoInvalid ? new RefusalError('invalid-character', invalid) : error;
      }
      if (this.position > invalid) {
        throw new RefusalError('invalid-character', invalid);
      }
    }
    if (!this.trailerSeen && invalid < this.text.length) {
      throw new RefusalError('invalid-character', invalid);
    }
    if (this.open.length > 0 || !this.rootSeen) {
      throw new RefusalError('not-well-formed', this.text.length);
    }
  }
}

/**
 * Tokenizes XML text without validating it and without a document type: a DOCTYPE declaration is refused, so no entity is ever declared, and only the five predefined entities and character references are expanded.
 * Element nesting and attributes per element are limited; the scan is a loop over the text, never recursion.
 * The text must hold one root element, with only white space, comments and processing instructions around it; after the root element, an xpacket trailer processing instruction ends the text read.
 * `work`, when given, is charged VALUE_WEIGHT for each token and for each attribute, before it is read.
 */
export const visitXml = (text: string, visit: (token: XmlToken) => void, limits: XmlLimits = DEFAULT_XML_LIMITS, work?: WorkBudget): XmlVisitResult => {
  try {
    new Tokenizer(text, limits, visit, work).run();
    return { ok: true };
  } catch (error: unknown) {
    if (error instanceof RefusalError) {
      return { ok: false, reason: error.reason, offset: error.offset };
    }
    throw error;
  }
};

export const tokenizeXml = (text: string, limits: XmlLimits = DEFAULT_XML_LIMITS): XmlTokens => {
  const tokens: Array<XmlToken> = [];
  const result = visitXml(
    text,
    token => {
      tokens.push(token);
    },
    limits,
  );
  return result.ok ? { ok: true, tokens } : result;
};

/** One supported UTF-8, UTF-16, or UTF-32 byte ordering for an XMP packet; XML 1.0 encoding detection selects it before token limits are applied. */
export type XmlEncoding = 'utf8' | 'utf-16be' | 'utf-16le' | 'utf-32be' | 'utf-32le';

export type DecodedXml = { readonly ok: true; readonly text: string; readonly encoding: XmlEncoding } | { readonly ok: false; readonly reason: 'undecodable' };

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>): boolean => prefix.every((byte, index) => bytes[index] === byte);

// XML 1.0, Appendix F.1: a byte-order mark, or else the bytes of "<" in each encoding, tell the encoding; anything else reads as UTF-8.
const detectEncoding = (bytes: Uint8Array): XmlEncoding => {
  if (startsWith(bytes, [0x00, 0x00, 0xfe, 0xff]) || startsWith(bytes, [0x00, 0x00, 0x00, 0x3c])) {
    return 'utf-32be';
  }
  if (startsWith(bytes, [0xff, 0xfe, 0x00, 0x00]) || startsWith(bytes, [0x3c, 0x00, 0x00, 0x00])) {
    return 'utf-32le';
  }
  if (startsWith(bytes, [0xfe, 0xff]) || startsWith(bytes, [0x00, 0x3c, 0x00, 0x3f])) {
    return 'utf-16be';
  }
  if (startsWith(bytes, [0xff, 0xfe]) || startsWith(bytes, [0x3c, 0x00, 0x3f, 0x00])) {
    return 'utf-16le';
  }
  return 'utf8';
};

// The WHATWG Encoding Standard defines no UTF-32 decoder, and TextDecoder('utf-32') throws on every runtime, so UTF-32 is decoded here.
const decodeUtf32 = (bytes: Uint8Array, bigEndian: boolean): string | undefined => {
  if (bytes.length % 4 !== 0) {
    return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const text = new TextBuffer();
  for (let index = 0; index < bytes.length; index += 4) {
    const code = view.getUint32(index, !bigEndian);
    if (code > 0x10_ff_ff || (code >= 0xd8_00 && code <= 0xdf_ff)) {
      return undefined;
    }
    text.push(code);
  }
  return text.text();
};

/**
 * Decodes XML bytes as UTF-8, UTF-16 or UTF-32, by a leading byte-order mark or the encoding of the first "<", and refuses bytes that are not valid in that encoding.
 * A byte-order mark stays in the text as U+FEFF, so that offsets in the text map back to the bytes and unchanged text encodes back to the same bytes.
 */
export const decodeXml = (bytes: Uint8Array): DecodedXml => {
  const encoding = detectEncoding(bytes);
  if (encoding === 'utf-32be' || encoding === 'utf-32le') {
    const text = decodeUtf32(bytes, encoding === 'utf-32be');
    return text === undefined ? { ok: false, reason: 'undecodable' } : { ok: true, text, encoding };
  }
  try {
    return { ok: true, text: new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes), encoding };
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return { ok: false, reason: 'undecodable' };
    }
    throw error;
  }
};
