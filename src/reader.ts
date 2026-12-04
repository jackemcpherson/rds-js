import { RdsError } from "./errors.js";
import { NA } from "./types.js";

/** Cursor-based binary reader over a Uint8Array using big-endian (XDR) byte order. */
export class RdsReader {
  private readonly view: DataView;
  private readonly bytes: Uint8Array;
  private pos: number;

  constructor(data: Uint8Array) {
    this.bytes = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.pos = 0;
  }

  get position(): number {
    return this.pos;
  }

  get remaining(): number {
    return this.bytes.byteLength - this.pos;
  }

  readByte(): number {
    this.ensureAvailable(1);
    const value = this.view.getUint8(this.pos);
    this.pos += 1;
    return value;
  }

  readInt(): number {
    this.ensureAvailable(4);
    const value = this.view.getInt32(this.pos, false); // big-endian
    this.pos += 4;
    return value;
  }

  readDouble(): number {
    this.ensureAvailable(8);
    const value = this.view.getFloat64(this.pos, false); // big-endian
    this.pos += 8;
    return value;
  }

  /**
   * Read an IEEE 754 float64, returning `null` for R's `NA_real_` sentinel.
   *
   * Inspects the big-endian wire words directly when the value is `NaN` because
   * NaN-boxing engines (JavaScriptCore in Bun/Safari, SpiderMonkey in Firefox)
   * canonicalize NaN payloads on `getFloat64`, erasing the `0x7a2` marker.
   */
  readDoubleOrNa(): number | null {
    this.ensureAvailable(8);
    const value = this.view.getFloat64(this.pos, false); // big-endian
    if (Number.isNaN(value)) {
      const hi = this.view.getUint32(this.pos, false);
      const lo = this.view.getUint32(this.pos + 4, false);
      this.pos += 8;
      if ((hi === NA.REAL_HI || hi === NA.REAL_QUIET_HI) && lo === NA.REAL_LO) {
        return null;
      }
      return value;
    }
    this.pos += 8;
    return value;
  }

  readBytes(length: number): Uint8Array {
    this.ensureAvailable(length);
    const slice = this.bytes.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  /** Read the serialization format header (`"X\n"` for XDR binary). */
  readFormatByte(): string {
    const byte = this.readByte();
    if (byte === 0x58) {
      const newline = this.readByte();
      if (newline !== 0x0a) {
        throw new RdsError("Invalid XDR header: expected newline after format byte");
      }
    }
    return String.fromCharCode(byte);
  }

  private ensureAvailable(n: number): void {
    // A negative or non-integer count would bypass the end-of-data check below
    // or move the cursor backwards — crafted input could loop the parser forever.
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new RdsError(`Invalid negative read length ${n} at offset ${this.pos}`);
    }
    if (this.pos + n > this.bytes.byteLength) {
      throw new RdsError(
        `Unexpected end of data: needed ${n} bytes at offset ${this.pos}, but only ${this.remaining} remain`,
      );
    }
  }
}
