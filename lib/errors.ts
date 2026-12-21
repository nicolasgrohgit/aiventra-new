// Helpers for reading a caught value safely. `catch (err)` is `unknown` under strict mode —
// it may be an Error, a library's error-shaped object, or anything else that was thrown.

/** The thrown value's `message` if it has a string one, otherwise `fallback`. */
export function errorMessage(err: unknown, fallback = ''): string {
  const message = errorField(err, 'message');
  return typeof message === 'string' && message ? message : fallback;
}

/** Reads one property off a thrown value without assuming its shape. */
export function errorField(err: unknown, key: string): unknown {
  if (err && typeof err === 'object' && key in err) {
    return (err as Record<string, unknown>)[key];
  }
  return undefined;
}

/** `{ name, status }` of a thrown value — enough to log an upstream API failure without its payload. */
export function errorSummary(err: unknown): { name: unknown; status: unknown } {
  return { name: errorField(err, 'name'), status: errorField(err, 'status') };
}
