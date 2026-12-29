import { RdsError, UnsupportedTypeError } from "./errors.js";
import { RdsReader } from "./reader.js";
import {
  CHAR_ENCODING,
  type DataFrame,
  FLAGS,
  NA,
  PSEUDO,
  SEXP,
  SUPPORTED_VERSIONS,
} from "./types.js";

const textDecoder = new TextDecoder("utf-8");
const latin1Decoder = new TextDecoder("latin1");

/**
 * Maximum SEXP nesting depth. Real-world R objects nest a handful of
 * levels; deeply nested VEC/pairlist chains in crafted input would
 * otherwise overflow the stack as an uncontrolled RangeError.
 */
const MAX_DEPTH = 1_000;

/**
 * Default ceiling on expanded ALTREP compact sequences when
 * `maxAltrepLength` is not specified (~800 MB of boxed numbers).
 */
const DEFAULT_MAX_ALTREP_LENGTH = 100_000_000;

/** ECMAScript `TimeClip` limit for valid `Date` timestamps (±100,000,000 days). */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** Attributes parsed from an R object. */
interface RAttributes {
  names?: unknown;
  class?: unknown;
  levels?: unknown;
  [key: string]: unknown;
}

/** Internal stream parsing limits. */
export interface ParseStreamOptions {
  readonly maxBytes?: number | undefined;
  readonly maxAltrepLength?: number | undefined;
}

/** Per-invocation state for `parseStream` (back-references, recursion depth, limits). */
class ParseContext {
  private readonly refs: unknown[] = [];
  depth = 0;
  readonly nativeLatin1: boolean;
  readonly maxBytes: number | undefined;
  readonly maxAltrepLength: number;
  /** Bytes allocated so far by expanding compact sequences, across the whole file. */
  private expandedBytes = 0;

  constructor(nativeLatin1: boolean, maxBytes?: number, maxAltrepLength?: number) {
    this.nativeLatin1 = nativeLatin1;
    this.maxBytes = maxBytes;
    this.maxAltrepLength = maxAltrepLength ?? DEFAULT_MAX_ALTREP_LENGTH;
  }

  /** Count an expansion against `maxBytes` before allocating it. */
  chargeExpansion(bytes: number): void {
    this.expandedBytes += bytes;
    if (this.maxBytes !== undefined && this.expandedBytes > this.maxBytes) {
      throw new RdsError(
        `Expanded ALTREP sequences (${this.expandedBytes} bytes) exceed the ${this.maxBytes}-byte limit`,
      );
    }
  }

  addRef(obj: unknown): void {
    this.refs.push(obj);
  }

  getRef(index: number): unknown {
    if (index < 1 || index > this.refs.length) {
      throw new RdsError(`Invalid reference index: ${index}`);
    }
    return this.refs[index - 1];
  }
}

/** Assign an own enumerable property without triggering `Object.prototype.__proto__`. */
export function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

export function parseStream(data: Uint8Array, options?: ParseStreamOptions): unknown {
  const maxAltrepLength = options?.maxAltrepLength;
  if (
    maxAltrepLength !== undefined &&
    (!Number.isSafeInteger(maxAltrepLength) || maxAltrepLength < 0)
  ) {
    throw new RdsError(`Invalid maxAltrepLength: ${maxAltrepLength}`);
  }

  const reader = new RdsReader(data);
  const format = reader.readFormatByte();

  if (format !== "X") {
    throw new RdsError(
      `Unsupported serialization format: "${format}". Only XDR binary format ("X") is supported.`,
    );
  }

  const version = reader.readInt();
  if (!SUPPORTED_VERSIONS.includes(version as 2 | 3)) {
    throw new RdsError(`Unsupported serialization version: ${version}. Expected 2 or 3.`);
  }

  // Writer R version (informational, skip)
  reader.readInt();
  // Minimum reader R version (informational, skip)
  reader.readInt();

  // Version 3 records the writer's native string encoding
  let nativeLatin1 = false;
  if (version === 3) {
    const encodingLen = reader.readInt();
    const encoding = textDecoder.decode(reader.readBytes(encodingLen));
    nativeLatin1 = /^(?:latin1|iso-?8859-1|cp1252|windows-1252)$/i.test(encoding);
  }

  const ctx = new ParseContext(nativeLatin1, options?.maxBytes, maxAltrepLength);
  return readItem(reader, ctx);
}

function readItem(reader: RdsReader, ctx: ParseContext): unknown {
  const flags = reader.readInt();
  return readItemWithFlags(reader, ctx, flags);
}

function readItemWithFlags(reader: RdsReader, ctx: ParseContext, flags: number): unknown {
  if (ctx.depth >= MAX_DEPTH) {
    throw new RdsError(`Maximum nesting depth (${MAX_DEPTH}) exceeded`);
  }
  ctx.depth++;
  try {
    return readItemUnguarded(reader, ctx, flags);
  } finally {
    ctx.depth--;
  }
}

function readItemUnguarded(reader: RdsReader, ctx: ParseContext, flags: number): unknown {
  const sexpType = flags & FLAGS.TYPE_MASK;
  const hasAttributes = (flags & FLAGS.ATTR_BIT) !== 0;
  const isObject = (flags & FLAGS.OBJECT_BIT) !== 0;
  const gpFlags = (flags & FLAGS.GP_MASK) >>> FLAGS.GP_SHIFT;

  switch (sexpType) {
    case SEXP.NIL:
    case PSEUDO.NILVALUE:
    case PSEUDO.GLOBALENV:
    case PSEUDO.EMPTYENV:
    case PSEUDO.BASEENV:
    case PSEUDO.BASENAMESPACE:
    case PSEUDO.MISSINGARG:
    case PSEUDO.UNBOUNDVALUE:
      return null;

    case PSEUDO.REF: {
      const refIndex = readRefIndex(reader, flags);
      return ctx.getRef(refIndex);
    }

    case PSEUDO.PERSISTSXP:
    case PSEUDO.PACKAGESXP:
    case PSEUDO.NAMESPACESXP: {
      const info = readPersistentNames(reader, ctx);
      ctx.addRef(info);
      return info;
    }

    case SEXP.SYM:
      return readSymbol(reader, ctx);

    case SEXP.LIST:
    case PSEUDO.ATTRLISTSXP:
      return readPairlist(reader, ctx, flags);

    case SEXP.CHAR: {
      const value = readCharsxp(reader, ctx, gpFlags);
      if (hasAttributes) {
        readAttributes(reader, ctx);
      }
      return value;
    }

    case SEXP.LGL:
      return readLogicalVector(reader, ctx, hasAttributes);

    case SEXP.INT:
      return readIntegerVector(reader, ctx, hasAttributes, isObject);

    case SEXP.REAL:
      return readRealVector(reader, ctx, hasAttributes, isObject);

    case SEXP.STR:
      return readStringVector(reader, ctx, hasAttributes);

    case SEXP.VEC:
      return readGenericVector(reader, ctx, hasAttributes, isObject);

    case SEXP.RAW:
      return readRawVector(reader, ctx, hasAttributes);

    case SEXP.CPLX:
      return readComplexVector(reader, ctx, hasAttributes);

    case PSEUDO.ALTREP:
      return readAltrep(reader, ctx, hasAttributes, isObject);

    default:
      throw new UnsupportedTypeError(
        `Unsupported R type: SEXPTYPE ${sexpType}. Only tabular data types are supported.`,
        sexpType,
      );
  }
}

function readRefIndex(reader: RdsReader, flags: number): number {
  const index = flags >>> 8;
  return index === 0 ? reader.readInt() : index;
}

/** Read R's `InStringVec` representation (`int32(0)` + `length` + `CHARSXP` items). */
function readPersistentNames(reader: RdsReader, ctx: ParseContext): string[] {
  const hasNames = reader.readInt();
  if (hasNames !== 0) {
    throw new RdsError(`Unsupported persistent string names flag: ${hasNames}`);
  }
  const length = readLength(reader);
  const names: string[] = [];
  for (let i = 0; i < length; i++) {
    const item = readItem(reader, ctx);
    if (typeof item === "string") {
      names.push(item);
    }
  }
  return names;
}

function readSymbol(reader: RdsReader, ctx: ParseContext): string {
  const charValue = readItem(reader, ctx);
  if (typeof charValue !== "string") {
    throw new RdsError("Expected CHARSXP for symbol name");
  }
  ctx.addRef(charValue);
  return charValue;
}

function readCharsxp(reader: RdsReader, ctx: ParseContext, gpFlags: number): string | null {
  const length = reader.readInt();

  // NA string sentinel
  if (length === -1) {
    return null;
  }
  // -1 is the only meaningful negative; anything else is corrupt input
  // that previously flowed into readBytes and moved the cursor backwards.
  if (length < 0) {
    throw new RdsError(`Invalid negative string length: ${length}`);
  }

  const bytes = reader.readBytes(length);

  if (gpFlags & CHAR_ENCODING.LATIN1) {
    return latin1Decoder.decode(bytes);
  }
  if (gpFlags & CHAR_ENCODING.UTF8) {
    return textDecoder.decode(bytes);
  }
  if (gpFlags & CHAR_ENCODING.BYTES) {
    return decodeBytesAsLatin1CodePoints(bytes);
  }

  return ctx.nativeLatin1 ? latin1Decoder.decode(bytes) : textDecoder.decode(bytes);
}

function decodeBytesAsLatin1CodePoints(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    const byte = bytes[i];
    if (byte !== undefined) {
      out += String.fromCharCode(byte);
    }
  }
  return out;
}

/**
 * Read a pairlist (`LISTSXP` / `ATTRLISTSXP`) iteratively along `CDR`.
 *
 * Returns a plain object when any element has a tag (e.g. R object attributes),
 * or an array of values when all elements are untagged (e.g. ALTREP info/state).
 */
function readPairlist(
  reader: RdsReader,
  ctx: ParseContext,
  initialFlags: number,
): Record<string, unknown> | unknown[] {
  const tagged: Record<string, unknown> = {};
  const untagged: unknown[] = [];
  let sawTag = false;
  let flags = initialFlags;

  for (;;) {
    const sexpType = flags & FLAGS.TYPE_MASK;
    const hasAttributes = sexpType === PSEUDO.ATTRLISTSXP || (flags & FLAGS.ATTR_BIT) !== 0;
    const hasTag = (flags & FLAGS.TAG_BIT) !== 0;

    if (hasAttributes) {
      // Attributes on the pairlist cell itself (rare, skip)
      readItem(reader, ctx);
    }

    let tag: string | null = null;
    if (hasTag) {
      const tagValue = readItem(reader, ctx);
      tag = typeof tagValue === "string" ? tagValue : null;
    }

    const value = readItem(reader, ctx);
    if (tag !== null) {
      sawTag = true;
      setOwnProperty(tagged, tag, value);
    } else {
      untagged.push(value);
    }

    const nextFlags = reader.readInt();
    const nextType = nextFlags & FLAGS.TYPE_MASK;
    if (nextType === SEXP.NIL || nextType === PSEUDO.NILVALUE) {
      break;
    }
    if (nextType === SEXP.LIST || nextType === PSEUDO.ATTRLISTSXP) {
      flags = nextFlags;
      continue;
    }

    // Dotted pair with a non-pairlist CDR
    const cdr = readItemWithFlags(reader, ctx, nextFlags);
    if (isPlainRecord(cdr)) {
      sawTag = true;
      for (const [k, v] of Object.entries(cdr)) {
        setOwnProperty(tagged, k, v);
      }
    }
    break;
  }

  return sawTag ? tagged : untagged;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  );
}

function readAttributes(reader: RdsReader, ctx: ParseContext): RAttributes {
  const attrs = readItem(reader, ctx);
  return isPlainRecord(attrs) ? attrs : {};
}

function readLength(reader: RdsReader): number {
  const len = reader.readInt();
  const resolved =
    len === -1
      ? // Long vector: two ints forming a 64-bit length
        reader.readInt() * 0x100000000 + (reader.readInt() >>> 0)
      : len;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new RdsError(`Invalid negative vector length: ${resolved}`);
  }
  // Every element of every vector type consumes at least one input byte,
  // so a claimed length beyond the remaining data is provably corrupt —
  // and rejecting it here turns a would-be giant allocation (uncontrolled
  // RangeError) into a typed parse error.
  if (resolved > reader.remaining) {
    throw new RdsError(
      `Vector length ${resolved} exceeds remaining data (${reader.remaining} bytes)`,
    );
  }
  return resolved;
}

function readLogicalVector(
  reader: RdsReader,
  ctx: ParseContext,
  hasAttributes: boolean,
): (boolean | null)[] {
  const length = readLength(reader);
  const result: (boolean | null)[] = new Array(length);

  for (let i = 0; i < length; i++) {
    const val = reader.readInt();
    result[i] = val === NA.INTEGER ? null : val !== 0;
  }

  if (hasAttributes) {
    readAttributes(reader, ctx);
  }

  return result;
}

function readIntegerVector(
  reader: RdsReader,
  ctx: ParseContext,
  hasAttributes: boolean,
  isObject: boolean,
): (number | string | null)[] {
  const length = readLength(reader);
  const raw: (number | null)[] = new Array(length);

  for (let i = 0; i < length; i++) {
    const val = reader.readInt();
    raw[i] = val === NA.INTEGER ? null : val;
  }

  if (hasAttributes) {
    const attrs = readAttributes(reader, ctx);
    if (isObject) {
      return applyNumericClassAttributes(raw, attrs, true);
    }
  }

  return raw;
}

function readRealVector(
  reader: RdsReader,
  ctx: ParseContext,
  hasAttributes: boolean,
  isObject: boolean,
): (number | string | null)[] {
  const length = readLength(reader);
  const raw: (number | null)[] = new Array(length);

  for (let i = 0; i < length; i++) {
    raw[i] = reader.readDoubleOrNa();
  }

  if (hasAttributes) {
    const attrs = readAttributes(reader, ctx);
    if (isObject) {
      return applyNumericClassAttributes(raw, attrs, false);
    }
  }

  return raw;
}

function applyNumericClassAttributes(
  raw: (number | null)[],
  attrs: RAttributes,
  allowFactor: boolean,
): (number | string | null)[] {
  if (allowFactor && isFactor(attrs)) {
    const levels =
      Object.hasOwn(attrs, "levels") && Array.isArray(attrs.levels) ? attrs.levels : null;
    if (levels !== null) {
      const resolved: (string | null)[] = new Array(raw.length);
      for (let i = 0; i < raw.length; i++) {
        const idx = raw[i];
        const level =
          idx !== null && idx !== undefined && idx >= 1 && idx <= levels.length
            ? levels[idx - 1]
            : null;
        resolved[i] = typeof level === "string" ? level : null;
      }
      return resolved;
    }
  }

  // Date class: days since 1970-01-01 → ISO date string
  if (hasClass(attrs, "Date")) {
    return raw.map((v) => (v === null ? null : epochDaysToIsoDate(v)));
  }

  // POSIXct class: seconds since epoch → ISO datetime string (always UTC)
  if (hasClass(attrs, "POSIXct")) {
    return raw.map((v) => (v === null ? null : epochSecondsToIsoDatetime(v)));
  }

  return raw;
}

function isFactor(attrs: RAttributes): boolean {
  return hasClass(attrs, "factor") || hasClass(attrs, "ordered");
}

function hasClass(attrs: RAttributes, className: string): boolean {
  return (
    Object.hasOwn(attrs, "class") && Array.isArray(attrs.class) && attrs.class.includes(className)
  );
}

function epochDaysToIsoDate(days: number): string | null {
  if (!Number.isFinite(days)) return null;
  const ms = Math.floor(days) * 86_400_000;
  if (Math.abs(ms) > MAX_DATE_MS) {
    throw new RdsError(`Date value out of representable range: ${days}`);
  }
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  const yearStr = year < 0 ? `-${String(-year).padStart(4, "0")}` : String(year).padStart(4, "0");
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${yearStr}-${month}-${day}`;
}

function epochSecondsToIsoDatetime(seconds: number): string | null {
  if (!Number.isFinite(seconds)) return null;
  const ms = Math.round(seconds * 1_000);
  if (Math.abs(ms) > MAX_DATE_MS) {
    throw new RdsError(`POSIXct value out of representable range: ${seconds}`);
  }
  return new Date(ms).toISOString();
}

function readStringVector(
  reader: RdsReader,
  ctx: ParseContext,
  hasAttributes: boolean,
): (string | null)[] {
  const length = readLength(reader);
  const result: (string | null)[] = new Array(length);

  // Inline CHARSXP reading on the common path to avoid dispatch overhead per element
  for (let i = 0; i < length; i++) {
    const flags = reader.readInt();
    const sexpType = flags & FLAGS.TYPE_MASK;
    if (sexpType === SEXP.CHAR && (flags & FLAGS.ATTR_BIT) === 0) {
      const gpFlags = (flags & FLAGS.GP_MASK) >>> FLAGS.GP_SHIFT;
      result[i] = readCharsxp(reader, ctx, gpFlags);
    } else {
      const elem = readItemWithFlags(reader, ctx, flags);
      if (elem !== null && typeof elem !== "string") {
        throw new RdsError(`Expected CHARSXP in character vector, got SEXPTYPE ${sexpType}`);
      }
      result[i] = elem;
    }
  }

  if (hasAttributes) {
    readAttributes(reader, ctx);
  }

  return result;
}

function readGenericVector(
  reader: RdsReader,
  ctx: ParseContext,
  hasAttributes: boolean,
  isObject: boolean,
): unknown {
  const length = readLength(reader);
  const elements: unknown[] = new Array(length);

  for (let i = 0; i < length; i++) {
    elements[i] = readItem(reader, ctx);
  }

  if (hasAttributes) {
    const attrs = readAttributes(reader, ctx);
    return applyListAttributes(elements, attrs, isObject);
  }

  return elements;
}

function applyListAttributes(elements: unknown[], attrs: RAttributes, isObject: boolean): unknown {
  const names = Object.hasOwn(attrs, "names") && Array.isArray(attrs.names) ? attrs.names : null;

  // Data frame: return column-major DataFrame (avoids OOM on large datasets)
  if (isObject && hasClass(attrs, "data.frame") && names !== null) {
    return toDataFrame(names, elements);
  }

  // Named list (not a data frame): return as object with named keys
  if (names !== null) {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < names.length && i < elements.length; i++) {
      const name = names[i];
      if (typeof name === "string") {
        setOwnProperty(obj, name, elements[i]);
      }
    }
    return obj;
  }

  return elements;
}

function toDataFrame(names: unknown[], columns: unknown[]): DataFrame {
  const validNames: string[] = [];
  const validColumns: unknown[][] = [];
  const nCols = Math.min(names.length, columns.length);

  for (let c = 0; c < nCols; c++) {
    const name = names[c];
    const col = columns[c];
    if (typeof name === "string" && Array.isArray(col)) {
      validNames.push(name);
      validColumns.push(col);
    }
  }

  return { names: validNames, columns: validColumns };
}

function readRawVector(reader: RdsReader, ctx: ParseContext, hasAttributes: boolean): Uint8Array {
  const length = readLength(reader);
  const data = reader.readBytes(length).slice();

  if (hasAttributes) {
    readAttributes(reader, ctx);
  }

  return data;
}

function readComplexVector(
  reader: RdsReader,
  ctx: ParseContext,
  hasAttributes: boolean,
): { re: number | null; im: number | null }[] {
  const length = readLength(reader);
  const result: { re: number | null; im: number | null }[] = new Array(length);

  for (let i = 0; i < length; i++) {
    const re = reader.readDoubleOrNa();
    const im = reader.readDoubleOrNa();
    result[i] = { re, im };
  }

  if (hasAttributes) {
    readAttributes(reader, ctx);
  }

  return result;
}

function readAltrep(
  reader: RdsReader,
  ctx: ParseContext,
  hasAttributes: boolean,
  isObject: boolean,
): unknown {
  // ALTREP serialization: class info pairlist, state, then attr
  const info = readItem(reader, ctx);
  const state = readItem(reader, ctx);
  const attrItem = readItem(reader, ctx);
  const trailingAttrs = hasAttributes ? readAttributes(reader, ctx) : null;

  const className = Array.isArray(info) && typeof info[0] === "string" ? info[0] : null;
  let value: unknown;

  if (
    className === "compact_intseq" ||
    className === "compact_realseq" ||
    (className === null && isCompactSeqState(state))
  ) {
    value = expandCompactSeq(state, ctx);
  } else if (className?.startsWith("wrap_")) {
    value = Array.isArray(state) && state.length === 2 ? state[0] : state;
  } else if (className === "deferred_string") {
    const source = Array.isArray(state) ? state[0] : null;
    value = Array.isArray(source)
      ? source.map((v) => (v === null || v === undefined ? null : String(v)))
      : state;
  } else {
    value = state;
  }

  const attrs = isPlainRecord(attrItem) ? attrItem : trailingAttrs;
  if (attrs !== null && Array.isArray(value)) {
    const treatAsObject = isObject || Object.hasOwn(attrs, "class");
    if (treatAsObject && isNumericOrNullArray(value)) {
      return applyNumericClassAttributes(value, attrs, true);
    }
    if (Object.hasOwn(attrs, "names")) {
      return applyListAttributes(value, attrs, treatAsObject);
    }
  }

  return value;
}

function expandCompactSeq(state: unknown, ctx: ParseContext): number[] {
  if (!isCompactSeqState(state)) {
    throw new RdsError("Invalid ALTREP compact sequence state");
  }
  const [n, start, step] = state;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RdsError(`Invalid ALTREP sequence length: ${n}`);
  }
  if (!Number.isFinite(start) || !Number.isFinite(step)) {
    throw new RdsError("Invalid non-finite ALTREP sequence parameters");
  }
  ctx.chargeExpansion(n * 8);
  if (n > ctx.maxAltrepLength) {
    throw new RdsError(
      `ALTREP sequence length ${n} exceeds maximum supported length (${ctx.maxAltrepLength})`,
    );
  }

  const result: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    result[i] = start + i * step;
  }
  return result;
}

function isCompactSeqState(state: unknown): state is [number, number, number] {
  return (
    Array.isArray(state) &&
    state.length === 3 &&
    typeof state[0] === "number" &&
    typeof state[1] === "number" &&
    typeof state[2] === "number"
  );
}

function isNumericOrNullArray(arr: unknown[]): arr is (number | null)[] {
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v !== null && typeof v !== "number") return false;
  }
  return true;
}
