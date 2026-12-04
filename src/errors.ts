/** Error when an RDS file is malformed or has an unsupported header. */
export class RdsError extends Error {
  override readonly name: string = "RdsError";
}

/** Error when the parser encounters an R type it does not support. */
export class UnsupportedTypeError extends RdsError {
  override readonly name = "UnsupportedTypeError";

  /**
   * @param message - Human-readable description of the unsupported R type.
   * @param sexpType - Numeric R `SEXPTYPE` code encountered in the stream.
   */
  constructor(
    message: string,
    readonly sexpType: number,
  ) {
    super(message);
  }
}
