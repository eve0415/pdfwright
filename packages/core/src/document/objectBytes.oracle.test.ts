import { execFile } from 'node:child_process';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execPath } from 'node:process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const run = promisify(execFile);

// The soft and hard RLIMIT_AS (POSIX.1-2024, setrlimit) the child runs under, in KiB as `ulimit -v` takes it: 1.5 GiB. Measured on Node 26, the child has mapped about 1.15 GiB under this limit once it has loaded the library, which leaves about 370 MiB.
const ADDRESS_SPACE_KIB = 1_572_864;

// 768 MiB of string bytes, more than the room the limit leaves, so that a load that held the string only once would still be refused.
const STRING_BYTES = 805_306_368;

const MAX_OBJECT_BYTES = 16_777_216;

// Loads, through a RandomAccessSource that generates its bytes on each read, a file whose trailer holds a literal string of argv[3] bytes crossing many pages, with the library argv[2] and the maxObjectBytes argv[4] when given, and the processed allowances past the file. Prints one line holding the soft address-space limit and the address space mapped before the load, in bytes, then one holding what the load threw, or `loaded`.
const CHILD = `
import { readFileSync } from 'node:fs';
const [moduleUrl, stringBytes, maxObjectBytes] = process.argv.slice(2);
const { loadDocument } = await import(moduleUrl);
const length = Number(stringBytes);
const encode = text => Uint8Array.from(text, character => character.codePointAt(0));
const bodies = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[]/Count 0>>'];
let head = '%PDF-1.7\\n';
const offsets = bodies.map((body, index) => {
  const offset = head.length;
  head += String(index + 1) + ' 0 obj\\n' + body + '\\nendobj\\n';
  return offset;
});
const entries = offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \\n').join('');
const prefix = encode(head + 'xref\\n0 3\\n0000000000 65535 f \\n' + entries + 'trailer\\n<</Size 3/Root 1 0 R/X (');
const suffix = encode(')>>\\nstartxref\\n' + String(head.length) + '\\n%%EOF\\n');
const source = {
  byteLength: prefix.length + length + suffix.length,
  read(offset, target) {
    for (let index = 0; index < target.length; ) {
      const at = offset + index;
      if (at < prefix.length) {
        const part = prefix.subarray(at, at + target.length - index);
        target.set(part, index);
        index += part.length;
      } else if (at < prefix.length + length) {
        const end = Math.min(target.length, index + prefix.length + length - at);
        target.fill(0x61, index, end);
        index = end;
      } else {
        const part = suffix.subarray(at - prefix.length - length, at - prefix.length - length + target.length - index);
        target.set(part, index);
        index += part.length;
      }
    }
    return target.length;
  },
};
const limit = readFileSync('/proc/self/limits', 'utf8').split('\\n').find(line => line.startsWith('Max address space'))?.split(/\\s+/u)[3];
const mapped = Number(/^VmSize:\\s+(\\d+) kB$/mu.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]) * 1024;
console.log(limit + ' ' + String(mapped));
const options = { maxProcessedBytes: 2 ** 40, maxLoadProcessedBytes: 2 ** 40 };
try {
  loadDocument(source, maxObjectBytes === undefined ? options : { ...options, maxObjectBytes: Number(maxObjectBytes) });
  console.log('loaded');
} catch (error) {
  console.log(error.name + ' ' + error.reason + ' ' + String(error.cause instanceof RangeError));
}
`;

// Linux only: the child reads its limit from /proc/self/limits and its mapped address space from /proc/self/status, and what it can allocate depends on the address space a 64-bit V8 reserves. A shell that cannot set the limit fails the test rather than skipping it.
describe('a long string under an address-space limit', () => {
  it('refuses the string with max-object-bytes inside a limit that the same load without maxObjectBytes cannot pass', async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-object-bytes-'));
    const child = path.join(directory.path, 'load.mjs');
    await writeFile(child, CHILD);
    const moduleUrl = pathToFileURL(path.join(import.meta.dirname, '..', 'index.ts')).href;
    // The lines the child printed, then `heap out of memory` when V8 ended it for want of address space for its heap, which it can meet before an array is refused.
    const load = async (...cap: ReadonlyArray<string>): Promise<Array<string>> => {
      const command = ['-c', `ulimit -v ${String(ADDRESS_SPACE_KIB)} || exit 3; exec "$0" "$@"`, execPath, child, moduleUrl, String(STRING_BYTES), ...cap];
      try {
        const { stdout } = await run('sh', command, { maxBuffer: 1024 * 1024 });
        return stdout.trim().split('\n');
      } catch (error: unknown) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'stdout' in error &&
          typeof error.stdout === 'string' &&
          'stderr' in error &&
          typeof error.stderr === 'string'
        ) {
          return [...error.stdout.trim().split('\n'), ...(error.stderr.includes('JavaScript heap out of memory') ? ['heap out of memory'] : [])];
        }
        throw error;
      }
    };
    const [capped, uncapped] = [await load(String(MAX_OBJECT_BYTES)), await load()];
    const [limit = Number.NaN, mapped = Number.NaN] = (uncapped[0] ?? '').split(' ').map(Number);
    expect(limit).toBe(ADDRESS_SPACE_KIB * 1024);
    expect(limit - mapped, 'The limit must leave less room than the string, so that no load can hold it.').toBeLessThan(STRING_BYTES);
    expect([capped[0]?.split(' ')[0], capped[1], capped.length]).toStrictEqual([String(limit), 'ResourceLimitError max-object-bytes false', 2]);
    expect([uncapped[1], uncapped.length]).toStrictEqual([
      expect.stringMatching(/^(?:ResourceLimitError (?:source-read-)?allocation-failed true|heap out of memory)$/u),
      2,
    ]);
  }, 120_000);
});
