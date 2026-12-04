import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isDataFrame, parseRds, RdsError, toRows, UnsupportedTypeError } from "../src/index.js";
import { parseStream } from "../src/parser.js";
import { CHAR_ENCODING, FLAGS, NA, PSEUDO, SEXP } from "../src/types.js";

const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", name)));

/** Helper to assemble big-endian XDR streams from raw 32-bit ints, doubles, and byte chunks. */
class XdrBuilder {
  private readonly chunks: number[] = [];

  headerV2(): this {
    this.chunks.push(0x58, 0x0a); // "X\n"
    return this.int(2).int(0x040102).int(0x020300);
  }

  headerV3(encoding = "UTF-8"): this {
    this.chunks.push(0x58, 0x0a); // "X\n"
    this.int(3).int(0x040102).int(0x030500);
    const encoded = new TextEncoder().encode(encoding);
    this.int(encoded.byteLength);
    for (const b of encoded) this.chunks.push(b);
    return this;
  }

  int(value: number): this {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setInt32(0, value, false);
    for (const b of new Uint8Array(buf)) this.chunks.push(b);
    return this;
  }

  u32Pair(hi: number, lo: number): this {
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    dv.setUint32(0, hi, false);
    dv.setUint32(4, lo, false);
    for (const b of new Uint8Array(buf)) this.chunks.push(b);
    return this;
  }

  f64(value: number): this {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, value, false);
    for (const b of new Uint8Array(buf)) this.chunks.push(b);
    return this;
  }

  charsxp(text: string, gpFlags = CHAR_ENCODING.UTF8): this {
    const encoded = new TextEncoder().encode(text);
    this.int(SEXP.CHAR | (gpFlags << FLAGS.GP_SHIFT));
    this.int(encoded.byteLength);
    for (const b of encoded) this.chunks.push(b);
    return this;
  }

  rawCharsxp(bytes: number[], gpFlags = 0): this {
    this.int(SEXP.CHAR | (gpFlags << FLAGS.GP_SHIFT));
    this.int(bytes.length);
    for (const b of bytes) this.chunks.push(b);
    return this;
  }

  sym(name: string): this {
    return this.int(SEXP.SYM).charsxp(name);
  }

  strsxp(values: (string | null)[]): this {
    this.int(SEXP.STR).int(values.length);
    for (const v of values) {
      if (v === null) {
        this.int(SEXP.CHAR).int(-1);
      } else {
        this.charsxp(v);
      }
    }
    return this;
  }

  build(): Uint8Array {
    return new Uint8Array(this.chunks);
  }
}

describe("parseRds", () => {
  describe("scalar values", () => {
    it("parses a scalar integer", async () => {
      const result = await parseRds(fixture("scalar_int.rds"));
      expect(result).toEqual([42]);
    });

    it("parses a scalar double", async () => {
      const result = await parseRds(fixture("scalar_double.rds"));
      expect(result).toEqual([3.14]);
    });

    it("parses a scalar string", async () => {
      const result = await parseRds(fixture("scalar_string.rds"));
      expect(result).toEqual(["hello"]);
    });
  });

  describe("vectors", () => {
    it("parses integer vector", async () => {
      const result = await parseRds(fixture("integers.rds"));
      expect(result).toEqual([1, 2, 3, 4, 5]);
    });

    it("parses double vector", async () => {
      const result = await parseRds(fixture("doubles.rds"));
      expect(result).toEqual([1.1, 2.2, 3.3]);
    });

    it("parses string vector", async () => {
      const result = await parseRds(fixture("strings.rds"));
      expect(result).toEqual(["hello", "world", "foo"]);
    });

    it("parses logical vector", async () => {
      const result = await parseRds(fixture("logicals.rds"));
      expect(result).toEqual([true, false, true, false]);
    });

    it("parses complex vector and maps NA_real_ components to null", () => {
      const stream = new XdrBuilder()
        .headerV2()
        .int(SEXP.CPLX)
        .int(2)
        .f64(1.5)
        .f64(-2.5)
        .u32Pair(NA.REAL_HI, NA.REAL_LO)
        .f64(4)
        .build();
      expect(parseStream(stream)).toEqual([
        { re: 1.5, im: -2.5 },
        { re: null, im: 4 },
      ]);
    });

    it("parses unnamed generic vector as array", () => {
      const stream = new XdrBuilder()
        .headerV2()
        .int(SEXP.VEC)
        .int(2)
        .int(SEXP.INT)
        .int(1)
        .int(10)
        .strsxp(["ok"])
        .build();
      expect(parseStream(stream)).toEqual([[10], ["ok"]]);
    });
  });

  describe("NA and special float handling", () => {
    it("maps NA integers to null", async () => {
      const result = await parseRds(fixture("integers_na.rds"));
      expect(result).toEqual([1, null, 3]);
    });

    it("maps NA doubles to null", async () => {
      const result = await parseRds(fixture("doubles_na.rds"));
      expect(result).toEqual([1.1, null, 3.3]);
    });

    it("distinguishes signaling and quiet NA_real_ from IEEE NaN and Infinity", () => {
      const stream = new XdrBuilder()
        .headerV2()
        .int(SEXP.REAL)
        .int(5)
        .u32Pair(NA.REAL_HI, NA.REAL_LO) // signaling NA_real_
        .u32Pair(NA.REAL_QUIET_HI, NA.REAL_LO) // quiet NA_real_
        .u32Pair(0x7ff80000, 0x00000000) // regular IEEE quiet NaN (0/0)
        .f64(Number.POSITIVE_INFINITY)
        .f64(Number.NEGATIVE_INFINITY)
        .build();
      const result = parseStream(stream) as (number | null)[];
      expect(result[0]).toBeNull();
      expect(result[1]).toBeNull();
      expect(Number.isNaN(result[2])).toBe(true);
      expect(result[3]).toBe(Number.POSITIVE_INFINITY);
      expect(result[4]).toBe(Number.NEGATIVE_INFINITY);
    });

    it("maps NA strings to null", async () => {
      const result = await parseRds(fixture("strings_na.rds"));
      expect(result).toEqual(["hello", null, "world"]);
    });

    it("maps NA logicals to null", async () => {
      const result = await parseRds(fixture("logicals_na.rds"));
      expect(result).toEqual([true, null, false]);
    });
  });

  describe("factors", () => {
    it("resolves factors to strings", async () => {
      const result = await parseRds(fixture("factor.rds"));
      expect(result).toEqual(["red", "blue", "red", "green"]);
    });

    it("maps NA factor values to null", async () => {
      const result = await parseRds(fixture("factor_na.rds"));
      expect(result).toEqual(["red", null, "green"]);
    });

    it("resolves ordered factors to strings", () => {
      const stream = new XdrBuilder()
        .headerV2()
        .int(SEXP.INT | FLAGS.OBJECT_BIT | FLAGS.ATTR_BIT)
        .int(3)
        .int(2)
        .int(NA.INTEGER)
        .int(1)
        // attrs pairlist: levels = ["low", "high"], class = ["ordered", "factor"]
        .int(SEXP.LIST | FLAGS.TAG_BIT)
        .sym("levels")
        .strsxp(["low", "high"])
        .int(SEXP.LIST | FLAGS.TAG_BIT)
        .sym("class")
        .strsxp(["ordered", "factor"])
        .int(PSEUDO.NILVALUE)
        .build();
      expect(parseStream(stream)).toEqual(["high", null, "low"]);
    });
  });

  describe("data frames", () => {
    it("returns column-major DataFrame for data frames", async () => {
      const result = await parseRds(fixture("dataframe.rds"));
      expect(isDataFrame(result)).toBe(true);
      if (!isDataFrame(result)) return;

      expect(result.names).toEqual(["name", "age", "score", "passed"]);
      expect(result.columns[0]).toEqual(["Alice", "Bob", "Charlie"]);
      expect(result.columns[1]).toEqual([30, 25, 35]);
      expect(result.columns[2]).toEqual([95.5, 87.3, 92.1]);
      expect(result.columns[3]).toEqual([true, true, false]);
    });

    it("converts to row objects via toRows()", async () => {
      const result = await parseRds(fixture("dataframe.rds"));
      expect(isDataFrame(result)).toBe(true);
      if (!isDataFrame(result)) return;
      expect(toRows(result)).toEqual([
        { name: "Alice", age: 30, score: 95.5, passed: true },
        { name: "Bob", age: 25, score: 87.3, passed: true },
        { name: "Charlie", age: 35, score: 92.1, passed: false },
      ]);
    });

    it("handles NAs in data frames", async () => {
      const result = await parseRds(fixture("dataframe_na.rds"));
      expect(isDataFrame(result)).toBe(true);
      if (!isDataFrame(result)) return;
      expect(toRows(result)).toEqual([
        { x: 1, y: "a", z: 1.1 },
        { x: null, y: null, z: 2.2 },
        { x: 3, y: "c", z: null },
      ]);
    });

    it("resolves factor columns in data frames", async () => {
      const result = await parseRds(fixture("dataframe_factor.rds"));
      expect(isDataFrame(result)).toBe(true);
      if (!isDataFrame(result)) return;
      const rows = toRows(result);
      expect(rows[0]?.team).toBe("Adelaide");
      expect(rows[1]?.team).toBe("Brisbane");
      expect(rows[2]?.team).toBe("Carlton");
    });

    it("parses empty data frame", async () => {
      const result = await parseRds(fixture("empty_dataframe.rds"));
      expect(isDataFrame(result)).toBe(true);
      if (!isDataFrame(result)) return;
      expect(result.names).toEqual([]);
      expect(result.columns).toEqual([]);
      expect(toRows(result)).toEqual([]);
    });

    it("parses data frame with date column", async () => {
      const result = await parseRds(fixture("dataframe_dates.rds"));
      expect(isDataFrame(result)).toBe(true);
      if (!isDataFrame(result)) return;
      const rows = toRows(result);
      expect(rows[0]?.name).toBe("match1");
      expect(rows[0]?.date).toBe("2024-03-15");
      expect(rows[1]?.date).toBe("2024-03-22");
    });

    it("validates DataFrame shape in isDataFrame()", () => {
      expect(isDataFrame(null)).toBe(false);
      expect(isDataFrame(["a"])).toBe(false);
      expect(isDataFrame({ names: ["a", "b"], columns: [1, 2] })).toBe(false);
      expect(isDataFrame({ names: [123], columns: [[1]] })).toBe(false);
      expect(isDataFrame({ names: ["a", "b"], columns: [[1]] })).toBe(false);
      expect(isDataFrame({ names: ["a"], columns: [[1, 2]] })).toBe(true);
    });
  });

  describe("dates", () => {
    it("converts Date to ISO date strings", async () => {
      const result = await parseRds(fixture("dates.rds"));
      expect(result).toEqual(["2024-01-15", "2024-06-30", "2024-12-25"]);
    });

    it("converts POSIXct to ISO datetime strings", async () => {
      const result = await parseRds(fixture("datetimes.rds"));
      expect(result).toEqual(["2024-01-15T10:30:00.000Z", "2024-06-30T14:00:00.000Z"]);
    });

    it("supports integer-backed Date vectors, 4-digit year padding, floor semantics, and NaN", () => {
      const intDateStream = new XdrBuilder()
        .headerV2()
        .int(SEXP.INT | FLAGS.OBJECT_BIT | FLAGS.ATTR_BIT)
        .int(2)
        .int(19797) // 2024-03-15
        .int(NA.INTEGER)
        .int(SEXP.LIST | FLAGS.TAG_BIT)
        .sym("class")
        .strsxp(["IDate", "Date"])
        .int(PSEUDO.NILVALUE)
        .build();
      expect(parseStream(intDateStream)).toEqual(["2024-03-15", null]);

      const realDateStream = new XdrBuilder()
        .headerV2()
        .int(SEXP.REAL | FLAGS.OBJECT_BIT | FLAGS.ATTR_BIT)
        .int(3)
        .f64(19797.9) // fractional days floor to 2024-03-15
        .f64(-683368) // 0099-01-01 (4-digit year padding)
        .f64(Number.NaN)
        .int(SEXP.LIST | FLAGS.TAG_BIT)
        .sym("class")
        .strsxp(["Date"])
        .int(PSEUDO.NILVALUE)
        .build();
      expect(parseStream(realDateStream)).toEqual(["2024-03-15", "0099-01-01", null]);
    });
  });

  describe("encodings, references, and ALTREP", () => {
    it("decodes Latin-1 CHARSXP and v3 Latin-1 native encoding", () => {
      const latin1FlagStream = new XdrBuilder()
        .headerV2()
        .int(SEXP.STR)
        .int(1)
        .rawCharsxp([0x63, 0x61, 0x66, 0xe9], CHAR_ENCODING.LATIN1) // "café"
        .build();
      expect(parseStream(latin1FlagStream)).toEqual(["café"]);

      const nativeLatin1Stream = new XdrBuilder()
        .headerV3("ISO8859-1")
        .int(SEXP.STR)
        .int(1)
        .rawCharsxp([0x6e, 0x61, 0xef, 0x76, 0x65], 0) // "naïve"
        .build();
      expect(parseStream(nativeLatin1Stream)).toEqual(["naïve"]);
    });

    it("resolves unpacked REFSXP indices, BASENAMESPACE, and NAMESPACESXP entries", () => {
      const stream = new XdrBuilder()
        .headerV2()
        .int(SEXP.VEC)
        .int(5)
        .sym("alpha") // ref 1
        .int(PSEUDO.BASENAMESPACE) // 0-byte singleton, does NOT shift ref table
        .int(PSEUDO.NAMESPACESXP) // ref 2 via InStringVec
        .int(0)
        .int(2)
        .charsxp("stats")
        .charsxp("4.4.0")
        .int(PSEUDO.REF) // unpacked ref (index === 0 -> read next int)
        .int(1)
        .int(PSEUDO.REF | (2 << 8)) // packed ref 2
        .build();
      expect(parseStream(stream)).toEqual([
        "alpha",
        null,
        ["stats", "4.4.0"],
        "alpha",
        ["stats", "4.4.0"],
      ]);
    });

    it("unwraps ALTREP wrap_real with Date attributes and deferred_string", () => {
      const wrapDate = new XdrBuilder()
        .headerV2()
        .int(PSEUDO.ALTREP | FLAGS.OBJECT_BIT)
        // info: untagged pairlist ("wrap_real", "base", 14L)
        .int(SEXP.LIST)
        .sym("wrap_real")
        .int(SEXP.LIST)
        .sym("base")
        .int(SEXP.LIST)
        .int(SEXP.INT)
        .int(1)
        .int(14)
        .int(PSEUDO.NILVALUE)
        // state: untagged pairlist ([19797.0], [0L])
        .int(SEXP.LIST)
        .int(SEXP.REAL)
        .int(1)
        .f64(19797)
        .int(SEXP.LIST)
        .int(SEXP.INT)
        .int(1)
        .int(0)
        .int(PSEUDO.NILVALUE)
        // attr: class = "Date"
        .int(SEXP.LIST | FLAGS.TAG_BIT)
        .sym("class")
        .strsxp(["Date"])
        .int(PSEUDO.NILVALUE)
        .build();
      expect(parseStream(wrapDate)).toEqual(["2024-03-15"]);

      const deferredStr = new XdrBuilder()
        .headerV2()
        .int(PSEUDO.ALTREP)
        // info: ("deferred_string", "base", 16L)
        .int(SEXP.LIST)
        .sym("deferred_string")
        .int(SEXP.LIST)
        .sym("base")
        .int(SEXP.LIST)
        .int(SEXP.INT)
        .int(1)
        .int(16)
        .int(PSEUDO.NILVALUE)
        // state: ([10, NA, 30], [0L])
        .int(SEXP.LIST)
        .int(SEXP.INT)
        .int(3)
        .int(10)
        .int(NA.INTEGER)
        .int(30)
        .int(SEXP.LIST)
        .int(SEXP.INT)
        .int(1)
        .int(0)
        .int(PSEUDO.NILVALUE)
        // attr: NILVALUE
        .int(PSEUDO.NILVALUE)
        .build();
      expect(parseStream(deferredStr)).toEqual(["10", null, "30"]);
    });
  });

  describe("other types", () => {
    it("parses NULL", async () => {
      const result = await parseRds(fixture("null.rds"));
      expect(result).toBeNull();
    });

    it("parses named list as object", async () => {
      const result = await parseRds(fixture("named_list.rds"));
      expect(result).toEqual({ a: [1], b: ["hello"], c: [true] });
    });

    it("parses raw bytes into an independent Uint8Array and supports non-zero input byteOffset", async () => {
      const rawFixture = fixture("raw.rds");
      const padded = new Uint8Array(rawFixture.byteLength + 8);
      padded.set(rawFixture, 4);
      const view = padded.subarray(4, 4 + rawFixture.byteLength);

      const result = await parseRds(view);
      expect(result).toBeInstanceOf(Uint8Array);
      const bytes = result as Uint8Array;
      expect(bytes.byteOffset).toBe(0);
      expect(bytes.buffer.byteLength).toBe(4);
      expect(Array.from(bytes)).toEqual([0x00, 0x01, 0x02, 0xff]);
    });
  });

  describe("errors", () => {
    it("throws RdsError for empty input", async () => {
      await expect(parseRds(new Uint8Array(0))).rejects.toThrow(RdsError);
    });

    it("throws RdsError for truncated input", async () => {
      await expect(parseRds(new Uint8Array([0x58, 0x0a]))).rejects.toThrow(RdsError);
    });

    it("throws RdsError for corrupt or truncated gzip streams", async () => {
      await expect(parseRds(new Uint8Array([0x1f, 0x8b]))).rejects.toThrow(RdsError);
      await expect(
        parseRds(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef])),
      ).rejects.toThrow(RdsError);
    });

    it("throws RdsError for bzip2 compressed input", async () => {
      const bzip2 = new Uint8Array([0x42, 0x5a, 0x68, 0x00]);
      await expect(parseRds(bzip2)).rejects.toThrow(RdsError);
      await expect(parseRds(bzip2)).rejects.toThrow(/bzip2/);
    });

    it("throws RdsError for xz compressed input", async () => {
      const xz = new Uint8Array([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
      await expect(parseRds(xz)).rejects.toThrow(RdsError);
      await expect(parseRds(xz)).rejects.toThrow(/xz/);
    });

    it("throws RdsError for unsupported format (ASCII) or unsupported version", async () => {
      // "A\n" header followed by version 2 and R version ints
      const ascii = new Uint8Array([
        0x41, 0x0a, 0x00, 0x00, 0x00, 0x02, 0x00, 0x04, 0x01, 0x02, 0x00, 0x02, 0x03, 0x00,
      ]);
      await expect(parseRds(ascii)).rejects.toThrow(RdsError);
      await expect(parseRds(ascii)).rejects.toThrow(/format/i);

      const v4 = new Uint8Array([
        0x58, 0x0a, 0x00, 0x00, 0x00, 0x04, 0x00, 0x04, 0x01, 0x02, 0x00, 0x02, 0x03, 0x00,
      ]);
      await expect(parseRds(v4)).rejects.toThrow(RdsError);
      await expect(parseRds(v4)).rejects.toThrow(/version/i);
    });

    it("throws UnsupportedTypeError (subclass of RdsError) for unsupported SEXPTYPE", async () => {
      // XDR header with version 2, then a CLOSXP (type 3) flags int
      const buf = new Uint8Array([
        0x58, 0x0a, 0x00, 0x00, 0x00, 0x02, 0x00, 0x04, 0x01, 0x02, 0x00, 0x02, 0x03, 0x00, 0x00,
        0x00, 0x00, 0x03,
      ]);
      await expect(parseRds(buf)).rejects.toThrow(UnsupportedTypeError);
      await expect(parseRds(buf)).rejects.toThrow(RdsError);
    });
  });
});
