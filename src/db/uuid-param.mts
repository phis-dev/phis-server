const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * A caller's id as a `uuid` parameter. `id = $n::uuid` uses the column's indexes, `id::text = $n` does not;
 * anything that is not an id as Core writes it becomes NULL and names no row.
 */
export const phisUuidParam = (value: string | null | undefined): string | null => value && UUID.test(value) ? value : null;
