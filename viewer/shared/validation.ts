const FAILURE = "Public observation rejected";
export type Raw = Readonly<Record<string, unknown>>;

export const fail = (): never => {
  throw new Error(FAILURE);
};

// Any internal failure, including a throwing getter, becomes one fresh generic Error.
export const guarded = <A>(run: () => A): A => {
  try {
    return run();
  } catch {
    return fail();
  }
};

export const isRecord = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const own = (record: Raw, key: string): unknown =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/** JSON with object keys sorted, so equal values compare equal whatever their key order. */
export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};
