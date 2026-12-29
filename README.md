# RDS File Parser for JavaScript

Parse R [RDS files](https://cran.r-project.org/doc/manuals/r-release/R-ints.html#Serialization-Formats)
in JavaScript and TypeScript. The parser has no runtime dependencies and uses
Web Standard APIs.

[![CI](https://github.com/jackemcpherson/rds-js/actions/workflows/ci.yml/badge.svg)](https://github.com/jackemcpherson/rds-js/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@jackemcpherson/rds-js)](https://www.npmjs.com/package/@jackemcpherson/rds-js)

- Data frames become memory-efficient, column-major `DataFrame` objects.
- Factors resolve to strings.
- Dates become ISO 8601 strings.
- NA values become `null`.

## Install

```sh
npm install @jackemcpherson/rds-js
```

## Usage

```ts
import { parseRds, isDataFrame, toRows } from "@jackemcpherson/rds-js";

const response = await fetch("https://example.com/data.rds");
const buffer = new Uint8Array(await response.arrayBuffer());
const result = await parseRds(buffer);

// Data frames return column-major DataFrame objects
if (isDataFrame(result)) {
  console.log(result.names);    // ["name", "score"]
  console.log(result.columns);  // [["Alice", "Bob"], [95.5, 87.3]]

  // Convert to row objects for small datasets
  const rows = toRows(result);
  // => [{ name: "Alice", score: 95.5 }, { name: "Bob", score: 87.3 }]
}
```

`parseRds` accepts a `Uint8Array` and returns `Promise<unknown>`. It represents
data frames as `DataFrame` objects with `names` and `columns` fields. Use
`toRows()` to convert small data frames to row objects. The parser automatically
decompresses gzip-compressed files.

## Supported Types

| R type              | JS output                                                                 |
| ------------------- | ------------------------------------------------------------------------- |
| Data frame          | `DataFrame` (`{ names: string[], columns: unknown[][] }`)                 |
| Integer/real vector | `(number \| null)[]`                                                      |
| Character vector    | `(string \| null)[]`                                                      |
| Logical vector      | `(boolean \| null)[]`                                                     |
| Complex vector      | `{ re: number \| null, im: number \| null }[]`                            |
| Factor / ordered    | `(string \| null)[]` (resolved from levels)                               |
| Date                | `(string \| null)[]` (ISO 8601, such as `"2024-03-15"`)                   |
| POSIXct             | `(string \| null)[]` (ISO 8601 UTC, such as `"2024-03-15T10:30:00.000Z"`) |
| NA                  | `null`                                                                    |
| NULL                | `null`                                                                    |
| Named list          | `Record<string, unknown>`                                                 |
| Unnamed list        | `unknown[]`                                                               |
| Raw vector          | `Uint8Array`                                                              |

Unsupported closures, environments, and byte-code values throw
`UnsupportedTypeError` (a subclass of `RdsError`).

Known mapping limits:

- Matrices and arrays return flat 1D vectors (`dim` attributes do not reshape
  arrays).
- Named atomic vectors return plain arrays without keys.
- `DataFrame` omits columns whose parsed value is not a JS array (such as raw
  byte columns).
- Named lists with duplicate names keep the last value for that key, and
  unnamed entries in a partially named list map to the `""` key.

## Errors

```ts
import { parseRds, RdsError, UnsupportedTypeError } from "@jackemcpherson/rds-js";

try {
  const data = await parseRds(buffer);
} catch (e) {
  if (e instanceof UnsupportedTypeError) {
    // File contains an R type this library doesn't handle
    console.log(e.sexpType);
  } else if (e instanceof RdsError) {
    // Malformed file, unsupported compression, or exceeded limits
  }
}
```

## Untrusted Input

The parser validates hostile input. It reports negative or oversized lengths,
truncated vectors, and malformed headers as typed `RdsError` values. These
checks prevent hangs, backwards cursor movement, and uncontrolled `RangeError`
values. The parser limits SEXP nesting to 1,000 levels and defaults ALTREP
compact sequence expansion to 100,000,000 elements.

Gzip payloads and compact ALTREP sequences expand fully in memory. Set explicit
ceilings when you parse files that you do not control:

```ts
// Throws RdsError if the decompressed bytes exceed 64 MB, if all compact ALTREP
// sequences together expand past 64 MB, or if one exceeds 1,000,000 elements.
const data = await parseRds(buffer, {
  maxDecompressedBytes: 64 * 1024 * 1024,
  maxAltrepLength: 1_000_000,
});
```

The parser does not limit decompressed file size when you omit
`maxDecompressedBytes`.

## Runtime Compatibility

Works in any environment with `DecompressionStream`, `DataView`, and `TextDecoder`:

- Node.js 20+
- Bun
- Deno
- Cloudflare Workers
- Modern browsers

## Contributing

```sh
bun install
bun run test        # run tests
bun run check       # lint & format
bun run typecheck   # type check
bun run build       # build
```

## License

MIT
