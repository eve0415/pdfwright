import { execFile } from 'node:child_process';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execPath } from 'node:process';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createDeflate } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

const run = promisify(execFile);

// 1.5 GiB of zeros: the inflated data's buffer doubles past 1 GiB on the way, and the address-space limit below cannot hold the next doubling beside what the runtime has already mapped.
const DECODED_MIB = 1536;

// The soft and hard RLIMIT_AS (POSIX.1-2024, setrlimit) the child runs under, in KiB as `ulimit -v` takes it: 4 GiB.
const ADDRESS_SPACE_KIB = 4_194_304;

// Limits above the decoded size, so that only the engine's allocator can refuse the decode, and not max-processed-bytes or max-decoded-bytes.
const ROOM = 2 ** 33;

// Decodes object 4 of the file argv[3] with the library argv[2] and prints, as one JSON line, the soft address-space limit the kernel reports and what the decode threw.
const CHILD = `
import { readFileSync } from 'node:fs';
const [moduleUrl, file] = process.argv.slice(2);
const { loadDocument, pdfReference } = await import(moduleUrl);
const limit = readFileSync('/proc/self/limits', 'utf8').split('\\n').find(line => line.startsWith('Max address space'))?.split(/\\s+/u)[3];
const document = loadDocument(new Uint8Array(readFileSync(file)), { maxProcessedBytes: ${String(ROOM)}, maxDecodedBytes: ${String(ROOM)} });
try {
  const { data } = document.decodeStream(pdfReference(4, 0), { maxDecodedBytes: ${String(ROOM)} });
  console.log(JSON.stringify({ limit, decoded: data.length }));
} catch (error) {
  console.log(JSON.stringify({ limit, name: error.name, reason: error.reason, causeIsRangeError: error.cause instanceof RangeError }));
}
`;

// A zlib stream (RFC 1950) of DECODED_MIB MiB of zeros, deflated a MiB at a time so that the zeros are never held whole.
const zeroStream = async (): Promise<Uint8Array> => {
  const zeros = new Uint8Array(1024 * 1024);
  const chunks = Readable.from(Array.from({ length: DECODED_MIB }, () => zeros));
  return new Uint8Array(await buffer(chunks.pipe(createDeflate({ level: 9 }))));
};

// Linux only: the child reads its limit from /proc/self/limits, and the refusal depends on the address space a 64-bit V8 reserves. The child touches about 1 GiB of real pages before the allocation of 2 GiB is refused. A shell that cannot set the limit fails the test rather than skipping it.
describe('decodeStream under an address-space limit', () => {
  it('reports the refused allocation of the inflated data as ResourceLimitError with reason allocation-failed', async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-address-space-'));
    const file = path.join(directory.path, 'zeros.pdf');
    const child = path.join(directory.path, 'decode.mjs');
    const pdf = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('/Filter/FlateDecode', latin1Text(await zeroStream())) },
        ],
      },
    ]);
    await writeFile(file, pdf.bytes);
    await writeFile(child, CHILD);
    const moduleUrl = pathToFileURL(path.join(import.meta.dirname, '..', 'index.ts')).href;
    const { stdout } = await run('sh', ['-c', `ulimit -v ${String(ADDRESS_SPACE_KIB)} || exit 3; exec "$0" "$@"`, execPath, child, moduleUrl, file]);
    expect(JSON.parse(stdout)).toStrictEqual({
      limit: String(ADDRESS_SPACE_KIB * 1024),
      name: 'ResourceLimitError',
      reason: 'allocation-failed',
      causeIsRangeError: true,
    });
  });
});
