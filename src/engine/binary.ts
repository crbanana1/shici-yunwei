export function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 3 && bytes[0] === 0x1f && bytes[1] === 0x8b && bytes[2] === 0x08;
}

export async function decompressGzip(compressed: Uint8Array): Promise<Uint8Array> {
  // Some HTTP servers (e.g. Vite preview / CDNs) attach Content-Encoding: gzip for .gz
  // assets, causing fetch() to transparently decompress the payload already.
  if (!isGzipBytes(compressed)) {
    return compressed;
  }

  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const writePromise = writer.write(copy).then(() => writer.close());

  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let totalLen = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalLen += value.byteLength;
  }
  await writePromise;

  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function decompressJsonGz<T>(compressed: Uint8Array): Promise<T> {
  const raw = await decompressGzip(compressed);
  const text = new TextDecoder('utf-8').decode(raw);
  return JSON.parse(text) as T;
}

export interface ColumnarMeta {
  totalPoems: number;
  dynasty: Uint8Array;
  collection: Uint8Array;
  genre: Uint8Array;
  authorId: Uint16Array;
  endCharId: Uint16Array;
}

export function decodeColumnarMeta(buf: Uint8Array): ColumnarMeta {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = view.getUint32(0, true);
  let off = 4;

  const dynasty = buf.subarray(off, off + n);
  off += n;
  const collection = buf.subarray(off, off + n);
  off += n;
  const genre = buf.subarray(off, off + n);
  off += n;

  const authorLo = buf.subarray(off, off + n);
  off += n;
  const authorHi = buf.subarray(off, off + n);
  off += n;
  const endCharLo = buf.subarray(off, off + n);
  off += n;
  const endCharHi = buf.subarray(off, off + n);

  const authorId = new Uint16Array(n);
  const endCharId = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    authorId[i] = authorLo[i] | (authorHi[i] << 8);
    endCharId[i] = endCharLo[i] | (endCharHi[i] << 8);
  }

  return { totalPoems: n, dynasty, collection, genre, authorId, endCharId };
}

export function decodeInvertedIndex(buf: Uint8Array): Int32Array[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const numChars = view.getUint32(0, true);
  const result: Int32Array[] = new Array(numChars);
  let off = 4;

  for (let c = 0; c < numChars; c++) {
    // Decode posting count varint
    let count = 0;
    let shift = 0;
    for (;;) {
      const b = buf[off++];
      count |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }

    const arr = new Int32Array(count);
    let prev = 0;
    for (let i = 0; i < count; i++) {
      let delta = 0;
      let s = 0;
      for (;;) {
        const b = buf[off++];
        delta |= (b & 0x7f) << s;
        if ((b & 0x80) === 0) break;
        s += 7;
      }
      prev += delta;
      arr[i] = prev;
    }
    result[c] = arr;
  }

  return result;
}

/**
 * Fast deduplicated union of sorted Int32Arrays using a reusable Uint8Array bitset.
 */
export function unionSortedPostings(
  postingsList: Int32Array[],
  totalPoems: number,
  scratchBitset: Uint8Array
): Int32Array {
  if (postingsList.length === 0) return new Int32Array(0);
  if (postingsList.length === 1) return postingsList[0];

  scratchBitset.fill(0);
  let count = 0;
  let minId = totalPoems;
  let maxId = -1;

  for (let k = 0; k < postingsList.length; k++) {
    const arr = postingsList[k];
    for (let i = 0; i < arr.length; i++) {
      const pid = arr[i];
      if (scratchBitset[pid] === 0) {
        scratchBitset[pid] = 1;
        count++;
        if (pid < minId) minId = pid;
        if (pid > maxId) maxId = pid;
      }
    }
  }

  const merged = new Int32Array(count);
  let idx = 0;
  for (let pid = minId; pid <= maxId; pid++) {
    if (scratchBitset[pid] === 1) {
      merged[idx++] = pid;
    }
  }
  return merged;
}
