# Changelog

This file records all notable project changes.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
The project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.1] - 2026-12-29

This patch release makes a documented memory limit hold for files you do not
control.

### Fixed in 0.4.1

- `maxDecompressedBytes` now covers the total size of all expanded ALTREP
  compact sequences in a file. It was checked against each sequence alone, so a
  small file holding many sequences could still exhaust memory.

## [0.4.0] - 2026-12-04

This release fixes cross-runtime `NA_real_` parsing, hardens ALTREP and gzip
handling, and unifies the error hierarchy.

### Changed in 0.4.0

- `UnsupportedTypeError` now extends `RdsError`. Check
  `e instanceof UnsupportedTypeError` before `e instanceof RdsError` when
  handling both separately.
- `isDataFrame()` now verifies matching `names` and `columns` lengths, string
  column names, and array column values.

### Added in 0.4.0

- `parseRds(data, { maxAltrepLength })` configures the maximum element count for
  expanded ALTREP compact sequences (default 100,000,000).
- Integer-backed `Date` and `POSIXct` vectors (such as `data.table::IDate`),
  `ALTREP` `wrap_*` and `deferred_string` vectors, unpacked `REFSXP` indices,
  and v3 Latin-1 native string encoding now parse accurately.

### Fixed in 0.4.0

- `NA_real_` detection now inspects raw big-endian wire bytes on `NaN` values,
  fixing `NA_real_` parsing in Bun, Safari, Firefox, and big-endian platforms
  and handling quiet `NA_real_` bit patterns.
- Corrupt or truncated gzip streams now throw `RdsError` instead of bare
  `TypeError` values, and `maxDecompressedBytes` validates negative/`NaN` inputs
  and enforces limits on uncompressed payloads.
- Fixed swapped `BASENAMESPACE` and `PACKAGESXP` pseudo-type codes and
  implemented R's `InStringVec` wire format for `NAMESPACESXP`, `PACKAGESXP`,
  and `PERSISTSXP`.
- Hardened `ALTREP` compact sequences against negative, non-integer, and
  oversized lengths, made pairlist parsing iterative, validated attribute
  shapes, and protected object construction against `__proto__` keys.
- `Date` and `POSIXct` parsing now uses `Math.floor` for fractional days, pads
  years to 4 digits, maps non-finite dates to `null`, and throws `RdsError` on
  out-of-range timestamps.
- `readRawVector()` now returns an independent `Uint8Array` copy so small raw
  vectors do not retain the full decompressed RDS buffer.

## [0.3.0] - 2026-06-11

This release added hostile-input limits and typed failures.

### Added in 0.3.0

- `parseRds(data, { maxDecompressedBytes })` adds an optional ceiling to the
  decompressed payload size. Gzip bombs stop mid-stream with `RdsError`.
- The adversarial test corpus covers invalid lengths, deep nesting, and gzip
  bombs. The README documents untrusted input.

### Fixed in 0.3.0

- The parser rejects negative read, vector, and string lengths with `RdsError`
  instead of moving the cursor backwards on crafted input.
- The parser rejects length claims beyond the remaining data before allocation.
  It reports residual allocation failures as `RdsError` values.
- The parser limits SEXP recursion to 1,000 levels to prevent stack overflow
  on nested crafted input.

## [0.2.0] - 2026-04-05

This release changed the data-frame representation.

### Changed in 0.2.0

- R data frames now return column-major `DataFrame` objects instead of
  row-major object arrays. This change reduces memory use by 3.7 times and
  improves parsing speed by 2.2 times for large data sets.

### Added in 0.2.0

- The `DataFrame` type represents column-major data frames.
- The `isDataFrame()` type guard identifies parsed data frames.
- The `toRows()` helper converts small data frames to row-major format.

## [0.1.0] - 2026-04-05

This release introduced the parser and its public error types.

### Added in 0.1.0

- `parseRds(data: Uint8Array): Promise<unknown>` parses RDS files from a byte
  buffer.
- Gzip decompression via web-standard `DecompressionStream`
- Data frames convert to arrays of row objects.
- Factors resolve to strings.
- Dates convert to ISO 8601 date strings such as `"2024-03-15"`.
- POSIXct values convert to ISO 8601 date-time strings.
- NA values convert to `null` for integer, real, string, and logical types.
- ALTREP compact sequence expansion (such as `1:1000`)
- Named lists convert to plain objects.
- `RdsError` for malformed files and unsupported compression
- `UnsupportedTypeError` for unhandled R types such as closures and environments
