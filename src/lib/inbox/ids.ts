const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An id from a request that is safe to give to a uuid column (anything else is an error there, not "not found"). */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}
