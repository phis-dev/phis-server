/** Whether PostgreSQL refused with this SQLSTATE, and where named, over this constraint. */
export function isPhiPgError(error: unknown, code: string, constraint?: string) {
  const refusal = error as { code?: unknown; constraint?: unknown } | null | undefined;
  return refusal?.code === code && (constraint === undefined || refusal.constraint === constraint);
}
