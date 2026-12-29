import { describe, expect, test } from "bun:test";

import { classifyHttpStatus } from "../src/internal/http-status.js";

describe("classifyHttpStatus", () => {
  test.each([
    [404, "NotFound"],
    [401, "Unauthorized"],
    [403, "Unauthorized"],
    [409, "Conflict"],
    [412, "Conflict"],
  ] as const)("maps %d to %s", (status, code) => {
    expect(classifyHttpStatus(status)).toBe(code);
  });

  test.each([undefined, 0, 200, 400, 410, 416, 429, 500, 503])(
    "leaves %p as Provider",
    (status) => {
      expect(classifyHttpStatus(status)).toBe("Provider");
    }
  );
});
