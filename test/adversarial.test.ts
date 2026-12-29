import { describe, expect, it } from "vitest";
import { parseRds, RdsError, toRows } from "../src/index.js";
import { parseStream } from "../src/parser.js";
import { PSEUDO, SEXP } from "../src/types.js";

/**
 * Hand-built malformed inputs (TST-05). A binary parser's classic
 * robustness hotspot is hostile input: every case here must surface as
 * a typed RdsError — never a hang, infinite loop, stack overflow,
 * prototype mutation, or uncontrolled RangeError / TypeError.
 */

/** Build an uncompressed XDR v2 stream: "X\n" + 3 header ints + body ints. */
function xdrStream(bodyInts: number[]): Uint8Array {
  const header = [2, 0x030203, 0x020300]; // version 2, writer, min reader
  const ints = [...header, ...bodyInts];
  const out = new Uint8Array(2 + ints.length * 4);
  out[0] = 0x58; // 'X'
  out[1] = 0x0a; // '\n'
  const view = new DataView(out.buffer);
  ints.forEach((value, i) => {
    view.setInt32(2 + i * 4, value, false);
  });
  return out;
}

const INTSXP = SEXP.INT;
const REALSXP = SEXP.REAL;
const STRSXP = SEXP.STR;
const CHARSXP = SEXP.CHAR;
const VECSXP = SEXP.VEC;
const LISTSXP = SEXP.LIST;
const NILVALUE = PSEUDO.NILVALUE;

describe("adversarial inputs", () => {
  it("rejects a negative vector length instead of looping or throwing RangeError", () => {
    expect(() => parseStream(xdrStream([INTSXP, -5]))).toThrow(RdsError);
    expect(() => parseStream(xdrStream([INTSXP, -5]))).toThrow(/negative vector length/i);
  });

  it("rejects a negative string length (other than the -1 NA sentinel)", () => {
    // STRSXP of 1 element whose CHARSXP claims length -2.
    expect(() => parseStream(xdrStream([STRSXP, 1, CHARSXP, -2]))).toThrow(
      /negative string length/i,
    );
  });

  it("rejects non-CHARSXP elements inside a character vector", () => {
    expect(() => parseStream(xdrStream([STRSXP, 1, INTSXP, 1, 42]))).toThrow(RdsError);
    expect(() => parseStream(xdrStream([STRSXP, 1, INTSXP, 1, 42]))).toThrow(/Expected CHARSXP/i);
  });

  it("rejects an oversized length claim before allocating", () => {
    expect(() => parseStream(xdrStream([INTSXP, 50_000_000, 1, 2, 3]))).toThrow(
      /exceeds remaining data/i,
    );
  });

  it("rejects an absurd long-vector (64-bit) length claim", () => {
    // -1 marks a long vector; hi/lo words claim ~2^33 elements.
    expect(() => parseStream(xdrStream([INTSXP, -1, 2, 0]))).toThrow(/exceeds remaining data/i);
  });

  it("reports truncated vectors as end-of-data, not a hang", () => {
    expect(() => parseStream(xdrStream([INTSXP, 3, 42]))).toThrow(/Unexpected end of data/i);
  });

  it("caps recursion depth on deeply nested generic vectors", () => {
    // 2,000 nested one-element lists, terminated by NILVALUE.
    const body: number[] = [];
    for (let i = 0; i < 2_000; i++) body.push(VECSXP, 1);
    body.push(NILVALUE);
    expect(() => parseStream(xdrStream(body))).toThrow(/Maximum nesting depth/i);
  });

  it("handles long flat pairlists (>1,000 elements) without hitting recursion limits", () => {
    const body: number[] = [];
    for (let i = 0; i < 1_500; i++) {
      body.push(LISTSXP, INTSXP, 1, i);
    }
    body.push(NILVALUE);
    const result = parseStream(xdrStream(body));
    expect(Array.isArray(result)).toBe(true);
    expect((result as unknown[]).length).toBe(1_500);
  });

  it("rejects ALTREP compact sequence bombs and negative/non-integer lengths", async () => {
    const buildCompactSeq = (n: number): Uint8Array => {
      const out = new Uint8Array(58);
      out[0] = 0x58;
      out[1] = 0x0a;
      const dv = new DataView(out.buffer);
      dv.setInt32(2, 2, false); // v2
      dv.setInt32(6, 0x040102, false);
      dv.setInt32(10, 0x020300, false);
      dv.setInt32(14, PSEUDO.ALTREP, false);
      dv.setInt32(18, NILVALUE, false); // info
      dv.setInt32(22, REALSXP, false); // state: REALSXP(3)
      dv.setInt32(26, 3, false);
      dv.setFloat64(30, n, false);
      dv.setFloat64(38, 1, false);
      dv.setFloat64(46, 1, false);
      dv.setInt32(54, NILVALUE, false); // attr
      return out;
    };

    expect(() => parseStream(buildCompactSeq(-5))).toThrow(RdsError);
    expect(() => parseStream(buildCompactSeq(1.5))).toThrow(RdsError);
    expect(() => parseStream(buildCompactSeq(500_000_000))).toThrow(RdsError);
    await expect(
      parseRds(buildCompactSeq(10_000), { maxDecompressedBytes: 1_024 }),
    ).rejects.toThrow(RdsError);
    await expect(parseRds(buildCompactSeq(100), { maxAltrepLength: 50 })).rejects.toThrow(RdsError);
    await expect(parseRds(buildCompactSeq(5), { maxAltrepLength: 5 })).resolves.toEqual([
      1, 2, 3, 4, 5,
    ]);
    await expect(parseRds(buildCompactSeq(5), { maxAltrepLength: -1 })).rejects.toThrow(RdsError);
    await expect(parseRds(buildCompactSeq(5), { maxAltrepLength: 1.5 })).rejects.toThrow(RdsError);
  });

  it("counts every compact sequence in a file against maxDecompressedBytes", async () => {
    // A list of `count` compact sequences of 100 elements (800 bytes) each.
    const listOfSequences = (count: number): Uint8Array => {
      const [oneHundredHi, oneHundredLo] = [0x40590000, 0]; // 100 as a double
      const [oneHi, oneLo] = [0x3ff00000, 0]; // 1 as a double
      const sequence = [
        PSEUDO.ALTREP,
        NILVALUE, // info
        REALSXP, // state: length, start, step
        3,
        oneHundredHi,
        oneHundredLo,
        oneHi,
        oneLo,
        oneHi,
        oneLo,
        NILVALUE, // attr
      ];
      return xdrStream([VECSXP, count, ...Array(count).fill(sequence).flat()]);
    };

    await expect(
      parseRds(listOfSequences(2), { maxDecompressedBytes: 1_600 }),
    ).resolves.toHaveLength(2);
    await expect(parseRds(listOfSequences(3), { maxDecompressedBytes: 1_600 })).rejects.toThrow(
      /2400 bytes\) exceed the 1600-byte limit/,
    );
  });

  it("rejects invalid maxDecompressedBytes and oversized uncompressed payloads", async () => {
    const valid = xdrStream([INTSXP, 1, 42]);
    await expect(parseRds(valid, { maxDecompressedBytes: -1 })).rejects.toThrow(RdsError);
    await expect(parseRds(valid, { maxDecompressedBytes: Number.NaN })).rejects.toThrow(RdsError);
    await expect(parseRds(valid, { maxDecompressedBytes: 4 })).rejects.toThrow(RdsError);
  });

  it("does not throw TypeError on non-array class attribute or pollute __proto__", () => {
    // Stream where class attribute is an INTSXP [7] (not string[]),
    // and a named list has key "__proto__".
    const protoList = new Uint8Array([
      0x58,
      0x0a,
      0x00,
      0x00,
      0x00,
      0x02,
      0x00,
      0x04,
      0x01,
      0x02,
      0x00,
      0x02,
      0x03,
      0x00,
      // VECSXP (1 element) with ATTR_BIT
      0x00,
      0x00,
      0x02,
      0x13,
      0x00,
      0x00,
      0x00,
      0x01,
      // element 0: INTSXP(1) = [99] with OBJECT_BIT | ATTR_BIT where class = INTSXP [7]
      0x00,
      0x00,
      0x03,
      0x0d,
      0x00,
      0x00,
      0x00,
      0x01,
      0x00,
      0x00,
      0x00,
      0x63,
      0x00,
      0x00,
      0x04,
      0x02, // LISTSXP | TAG_BIT
      0x00,
      0x00,
      0x00,
      0x01, // SYMSXP
      0x00,
      0x00,
      0x00,
      0x09, // CHARSXP "class"
      0x00,
      0x00,
      0x00,
      0x05,
      0x63,
      0x6c,
      0x61,
      0x73,
      0x73,
      0x00,
      0x00,
      0x00,
      0x0d, // INTSXP(1) = [7] (not STRSXP!)
      0x00,
      0x00,
      0x00,
      0x01,
      0x00,
      0x00,
      0x00,
      0x07,
      0x00,
      0x00,
      0x00,
      0xfe, // NILVALUE
      // VECSXP attrs: names = ["__proto__"]
      0x00,
      0x00,
      0x04,
      0x02, // LISTSXP | TAG_BIT
      0x00,
      0x00,
      0x00,
      0x01, // SYMSXP
      0x00,
      0x00,
      0x00,
      0x09, // CHARSXP "names"
      0x00,
      0x00,
      0x00,
      0x05,
      0x6e,
      0x61,
      0x6d,
      0x65,
      0x73,
      0x00,
      0x00,
      0x00,
      0x10, // STRSXP(1) = ["__proto__"]
      0x00,
      0x00,
      0x00,
      0x01,
      0x00,
      0x00,
      0x00,
      0x09,
      0x00,
      0x00,
      0x00,
      0x09,
      0x5f,
      0x5f,
      0x70,
      0x72,
      0x6f,
      0x74,
      0x6f,
      0x5f,
      0x5f,
      0x00,
      0x00,
      0x00,
      0xfe, // NILVALUE
    ]);

    const parsed = parseStream(protoList) as Record<string, unknown>;
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(parsed, "__proto__")?.value).toEqual([99]);

    const rows = toRows({ names: ["__proto__"], columns: [[{ injected: true }]] });
    expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
    expect(Object.hasOwn(rows[0] as object, "__proto__")).toBe(true);
  });

  it("rejects out-of-range Date / POSIXct timestamps with RdsError instead of RangeError", () => {
    const out = new Uint8Array([
      0x58,
      0x0a,
      0x00,
      0x00,
      0x00,
      0x02,
      0x00,
      0x04,
      0x01,
      0x02,
      0x00,
      0x02,
      0x03,
      0x00,
      0x00,
      0x00,
      0x03,
      0x0e, // REALSXP | OBJECT_BIT | ATTR_BIT
      0x00,
      0x00,
      0x00,
      0x01, // length 1
      0x47,
      0xe0,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00, // ~1.7e38 seconds
      0x00,
      0x00,
      0x04,
      0x02, // LISTSXP | TAG_BIT
      0x00,
      0x00,
      0x00,
      0x01, // SYMSXP
      0x00,
      0x00,
      0x00,
      0x09, // CHARSXP "class"
      0x00,
      0x00,
      0x00,
      0x05,
      0x63,
      0x6c,
      0x61,
      0x73,
      0x73,
      0x00,
      0x00,
      0x00,
      0x10, // STRSXP(1) = ["POSIXct"]
      0x00,
      0x00,
      0x00,
      0x01,
      0x00,
      0x00,
      0x00,
      0x09,
      0x00,
      0x00,
      0x00,
      0x07,
      0x50,
      0x4f,
      0x53,
      0x49,
      0x58,
      0x63,
      0x74,
      0x00,
      0x00,
      0x00,
      0xfe, // NILVALUE
    ]);
    expect(() => parseStream(out)).toThrow(RdsError);
    expect(() => parseStream(out)).toThrow(/out of representable range/i);
  });

  it("rejects empty input", async () => {
    await expect(parseRds(new Uint8Array(0))).rejects.toThrow(RdsError);
  });

  it("enforces the decompression ceiling on gzip bombs", async () => {
    // 8 MB of zeros compresses to a few KB.
    const bomb = new Uint8Array(8 * 1024 * 1024);
    const cs = new CompressionStream("gzip");
    const compressed = new Uint8Array(
      await new Response(new Blob([bomb]).stream().pipeThrough(cs)).arrayBuffer(),
    );
    expect(compressed.byteLength).toBeLessThan(64 * 1024);

    await expect(parseRds(compressed, { maxDecompressedBytes: 1024 * 1024 })).rejects.toThrow(
      /exceeds the .*limit/i,
    );
  });

  it("still parses a valid stream after a depth-cap failure (state unwinds)", () => {
    const deep: number[] = [];
    for (let i = 0; i < 2_000; i++) deep.push(VECSXP, 1);
    deep.push(NILVALUE);
    expect(() => parseStream(xdrStream(deep))).toThrow(/Maximum nesting depth/i);

    // A simple 2-element integer vector parses fine immediately afterwards.
    expect(parseStream(xdrStream([INTSXP, 2, 7, 9]))).toEqual([7, 9]);
  });
});
