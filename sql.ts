export type SqlParameter = string | number | Uint8Array;

export function logSql(
  sql: string,
  parameters: readonly SqlParameter[],
  verbose: boolean,
): void {
  if (verbose) {
    const values = parameters.map((value) =>
      value instanceof Uint8Array ? `[BLOB ${value.byteLength} bytes]` : value
    );
    console.error(`[SQL] ${sql} | parameters: ${JSON.stringify(values)}`);
  }
}
