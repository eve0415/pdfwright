import { describe, expect, it } from 'vitest';

import { EncryptedDocumentError } from './encryptedDocumentError.ts';
import { GenerationMismatchError } from './generationMismatchError.ts';
import { InvalidArgumentError } from './invalidArgumentError.ts';
import { InvalidProfileError } from './invalidProfileError.ts';
import { ParseError } from './parseError.ts';
import { PdfwrightError } from './pdfwrightError.ts';
import { ResourceLimitError } from './resourceLimitError.ts';
import { UnsupportedFeatureError } from './unsupportedFeatureError.ts';
import { ValidationError } from './validationError.ts';

describe('pdf errors', () => {
  it('exposes a stable code and class name for each error', () => {
    const errors = [
      [new InvalidArgumentError('bad argument'), 'invalid-argument', 'InvalidArgumentError'],
      [new ParseError('bad byte', 17), 'parse', 'ParseError'],
      [new EncryptedDocumentError('encrypted'), 'encrypted-document', 'EncryptedDocumentError'],
      [new UnsupportedFeatureError('unsupported'), 'unsupported-feature', 'UnsupportedFeatureError'],
      [new ValidationError('invalid'), 'validation', 'ValidationError'],
      [new ResourceLimitError('max-decoded-bytes', 'too large'), 'resource-limit', 'ResourceLimitError'],
      [new InvalidProfileError('bad ICC header', 'bad-signature', { offset: 36 }), 'invalid-profile', 'InvalidProfileError'],
    ] as const;

    for (const [error, code, name] of errors) {
      expect(error).toBeInstanceOf(PdfwrightError);
      expect(error.code).toBe(code);
      expect(error.name).toBe(name);
    }
    expect(errors[1][0].offset).toBe(17);
  });

  it('reports a generation mismatch as a parse error with its offset', () => {
    const error = new GenerationMismatchError('generation 1 does not match 0', 42);
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toBeInstanceOf(PdfwrightError);
    expect([error.name, error.code, error.offset, error.reason]).toStrictEqual(['GenerationMismatchError', 'parse', 42, undefined]);
  });
});

describe('invalid ICC profile errors', () => {
  it('reports a typed reason, byte offset and optional tag signature', () => {
    const error = new InvalidProfileError('invalid curve', 'bad-tag-data', { offset: 256, tag: 'rTRC' });
    expect([error.reason, error.offset, error.tag]).toStrictEqual(['bad-tag-data', 256, 'rTRC']);
    expect(new UnsupportedFeatureError('unsupported tag', 'icc-mpet').reason).toBe('icc-mpet');
    expect([new InvalidProfileError('truncated', 'truncated', { offset: 0 }).tag, new UnsupportedFeatureError('unsupported').reason]).toStrictEqual([
      undefined,
      undefined,
    ]);
  });
});

describe('error reasons', () => {
  it('carries a typed reason on validation and invalid argument errors, and none when not given', () => {
    const errors = [
      new ValidationError('no identifier', 'document-id-required'),
      new ValidationError('invalid'),
      new InvalidArgumentError('keeps history', 'metadata-history'),
      new InvalidArgumentError('bad argument'),
    ];
    expect(errors.map(error => [error.code, error.reason])).toStrictEqual([
      ['validation', 'document-id-required'],
      ['validation', undefined],
      ['invalid-argument', 'metadata-history'],
      ['invalid-argument', undefined],
    ]);
  });
});
