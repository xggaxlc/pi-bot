/** Extract `Error.message` when `error` is an `Error`, otherwise stringify safely without stack traces. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
