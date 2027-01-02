import { TextDecoder, TextEncoder } from "util";

import { beforeAll } from "vitest";

beforeAll(() => {
  if (!globalThis.fetch)
    throw new Error("Native fetch is required for vitest tests");
  globalThis.TextEncoder = TextEncoder;
  // @ts-ignore
  globalThis.TextDecoder = TextDecoder;
});
