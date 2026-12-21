/** Sources above this size skip the full-file SHA-256: the second pass over
 * multi-GiB masters costs more than content-addressed dedup can save, and the
 * import pipeline (hash + normalize + ASR) already saturates disk I/O. */
export const LARGE_HASH_SKIP_BYTES = 1.5 * 1024 * 1024 * 1024;

const SHA256_HEX = /^[0-9a-fA-F]{64}$/;

/** Accept only a complete SHA-256 hex digest and persist its canonical lowercase form. */
export function normalizeSha256Hash(value: unknown): string | undefined {
  return typeof value === 'string' && SHA256_HEX.test(value)
    ? value.toLowerCase()
    : undefined;
}
