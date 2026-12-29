export { RdsError, UnsupportedTypeError } from "./errors.js";
export type { DataFrame } from "./types.js";

import { decompress } from "./decompress.js";
import { RdsError } from "./errors.js";
import { parseStream, setOwnProperty } from "./parser.js";
import type { DataFrame } from "./types.js";

/** Options for {@link parseRds}. */
export interface ParseRdsOptions {
  /**
   * Ceiling in bytes on the decompressed payload, and separately on the total
   * size of all expanded compact ALTREP sequences. Both expand fully in memory,
   * so without a cap a small crafted file can exhaust memory. Unset = unlimited,
   * matching the primary trusted-file use case.
   */
  readonly maxDecompressedBytes?: number | undefined;
  /**
   * Maximum element count allowed when expanding ALTREP compact sequences
   * (`compact_intseq` / `compact_realseq`). Defaults to `100_000_000`.
   */
  readonly maxAltrepLength?: number | undefined;
}

/**
 * Parse an RDS file from a byte buffer.
 *
 * Handles gzip decompression automatically. Returns the parsed R object
 * as a JavaScript value:
 *
 * - Data frames → {@link DataFrame} (column-major: `{ names, columns }`)
 * - Vectors → arrays of primitives (with `null` for NA values)
 * - Factors → resolved to string arrays
 * - Dates and POSIXct → arrays of ISO 8601 strings
 * - Named lists → plain objects
 * - Unnamed lists → arrays
 *
 * @param data - The raw (possibly gzipped) RDS bytes.
 * @param options - Optional safety limits for untrusted input.
 * @returns The deserialized R object as a JavaScript value.
 * @throws {RdsError} if the file is malformed, exceeds limits, or uses unsupported compression
 * @throws {UnsupportedTypeError} if the file contains unsupported R types (closures, environments, etc.)
 * @example
 * ```ts
 * const result = await parseRds(bytes);
 * if (isDataFrame(result)) {
 *   console.log(toRows(result));
 * }
 * ```
 */
export async function parseRds(data: Uint8Array, options?: ParseRdsOptions): Promise<unknown> {
  const maxBytes = options?.maxDecompressedBytes;
  const decompressed = await decompress(data, maxBytes);
  try {
    return parseStream(decompressed, {
      maxBytes,
      maxAltrepLength: options?.maxAltrepLength,
    });
  } catch (err) {
    // Belt-and-braces: any allocation failure that slips past the length
    // validation surfaces as a typed parse error, never a bare RangeError.
    if (err instanceof RangeError) {
      throw new RdsError(`Malformed RDS data: ${err.message}`);
    }
    throw err;
  }
}

/**
 * Check whether a value is a {@link DataFrame} (column-major data frame).
 *
 * @param value - Value to inspect.
 * @returns `true` if `value` has matching `string[]` `names` and `unknown[][]` `columns`.
 */
export function isDataFrame(value: unknown): value is DataFrame {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.names) || !Array.isArray(obj.columns)) return false;
  if (obj.names.length !== obj.columns.length) return false;
  return obj.names.every((n) => typeof n === "string") && obj.columns.every(Array.isArray);
}

/**
 * Pivot a column-major {@link DataFrame} into an array of row objects.
 *
 * Convenience helper for small datasets. For large data frames (100K+ rows),
 * prefer working with the column-major format directly to avoid doubling
 * memory usage.
 *
 * @param frame - Column-major data frame from {@link parseRds}.
 * @returns Array of row objects with column names as keys.
 */
export function toRows(frame: DataFrame): Record<string, unknown>[] {
  const { names, columns } = frame;
  if (names.length === 0 || columns.length === 0) return [];

  const firstCol = columns[0];
  const nRows = Array.isArray(firstCol) ? firstCol.length : 0;
  if (nRows === 0) return [];

  const rows: Record<string, unknown>[] = new Array(nRows);
  for (let r = 0; r < nRows; r++) {
    const row: Record<string, unknown> = {};
    for (let c = 0; c < names.length; c++) {
      const name = names[c];
      const col = columns[c];
      if (name !== undefined && Array.isArray(col)) {
        setOwnProperty(row, name, col[r] ?? null);
      }
    }
    rows[r] = row;
  }

  return rows;
}
