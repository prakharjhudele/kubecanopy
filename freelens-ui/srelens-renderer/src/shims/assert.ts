// Browser shim for node:assert (Freelens renderer uses assert() for
// invariants). Mirrors the Node behaviour the renderer relies on: a falsy value
// throws an AssertionError carrying the message and the compared values.

export class AssertionError extends Error {
  code = "ERR_ASSERTION";
  actual: unknown;
  expected: unknown;
  operator: string;

  constructor(options: { message?: string; actual?: unknown; expected?: unknown; operator?: string }) {
    super(options.message ?? "Assertion failed");
    this.name = "AssertionError";
    this.actual = options.actual;
    this.expected = options.expected;
    this.operator = options.operator ?? "==";
  }
}

function fail(message?: string, actual?: unknown, expected?: unknown, operator?: string): never {
  throw new AssertionError({ message, actual, expected, operator });
}

function ok(value: unknown, message?: string | Error): asserts value {
  if (!value) {
    fail(message instanceof Error ? message.message : message ?? "The expression evaluated to a falsy value");
  }
}

function equal(actual: unknown, expected: unknown, message?: string | Error): void {
  // eslint-disable-next-line eqeqeq
  if (actual != expected) {
    fail(message instanceof Error ? message.message : message ?? `Expected ${String(actual)} == ${String(expected)}`, actual, expected, "==");
  }
}

function strictEqual(actual: unknown, expected: unknown, message?: string | Error): void {
  if (!Object.is(actual, expected)) {
    fail(message instanceof Error ? message.message : message ?? `Expected ${String(actual)} === ${String(expected)}`, actual, expected, "strictEqual");
  }
}

function notEqual(actual: unknown, expected: unknown, message?: string | Error): void {
  // eslint-disable-next-line eqeqeq
  if (actual == expected) {
    fail(message instanceof Error ? message.message : message ?? `Expected ${String(actual)} != ${String(expected)}`, actual, expected, "!=");
  }
}

function deepEqual(actual: unknown, expected: unknown, message?: string | Error): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(message instanceof Error ? message.message : message ?? "Expected values to be deeply equal", actual, expected, "deepEqual");
  }
}

const assert: {
  (value: unknown, message?: string | Error): asserts value;
  ok: typeof ok;
  equal: typeof equal;
  strictEqual: typeof strictEqual;
  notEqual: typeof notEqual;
  deepEqual: typeof deepEqual;
  deepStrictEqual: typeof deepEqual;
  fail: typeof fail;
  AssertionError: typeof AssertionError;
  strict: typeof assert;
} = Object.assign(
  (value: unknown, message?: string | Error) => {
    ok(value, message);
  },
  { ok, equal, strictEqual, notEqual, deepEqual, deepStrictEqual: deepEqual, fail, AssertionError },
) as never;

(assert as { strict: unknown }).strict = assert;

export const strict = assert;
export { ok, equal, strictEqual, notEqual, deepEqual, deepEqual as deepStrictEqual, fail };
export default assert;
