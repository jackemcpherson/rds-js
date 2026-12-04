/** R SEXPTYPE codes for the types we support. */
export const SEXP = {
  NIL: 0,
  SYM: 1,
  LIST: 2, // pairlist (dotted pair)
  CHAR: 9,
  LGL: 10,
  INT: 13,
  REAL: 14,
  CPLX: 15,
  STR: 16,
  VEC: 19, // generic vector (list)
  RAW: 24,
} as const;

/** Pseudo-SEXPTYPE codes used during serialization (`src/main/serialize.c`). */
export const PSEUDO = {
  ALTREP: 238,
  ATTRLISTSXP: 239,
  BASEENV: 241,
  EMPTYENV: 242,
  PERSISTSXP: 247,
  PACKAGESXP: 248,
  NAMESPACESXP: 249,
  BASENAMESPACE: 250,
  MISSINGARG: 251,
  UNBOUNDVALUE: 252,
  GLOBALENV: 253,
  NILVALUE: 254,
  REF: 255,
} as const;

/** Bit masks for the packed flags integer. */
export const FLAGS = {
  TYPE_MASK: 0xff as const,
  OBJECT_BIT: 0x100 as const,
  ATTR_BIT: 0x200 as const,
  TAG_BIT: 0x400 as const,
  GP_SHIFT: 12 as const,
  GP_MASK: 0x0ffff000 as const,
};

/** NA sentinel values in R's binary format. */
export const NA = {
  INTEGER: -2147483648, // 0x80000000 as signed int32
  // NA_REAL has payload 1954 (0x7a2) with signaling (0x7ff00000) or quiet (0x7ff80000) NaN high word
  REAL_HI: 0x7ff00000,
  REAL_QUIET_HI: 0x7ff80000,
  REAL_LO: 0x000007a2,
} as const;

/** CHARSXP encoding bits (within the GP field). */
export const CHAR_ENCODING = {
  BYTES: 0x2 as const,
  LATIN1: 0x4 as const,
  UTF8: 0x8 as const,
};

/** Serialization format versions we support. */
export const SUPPORTED_VERSIONS = [2, 3] as const;

/**
 * Column-major representation of an R data frame.
 *
 * This is the natural storage format for R data frames and avoids the
 * memory cost of pivoting to row-major objects (which can OOM on large
 * datasets like 685K+ rows).
 */
export interface DataFrame {
  readonly names: readonly string[];
  readonly columns: readonly unknown[][];
}
