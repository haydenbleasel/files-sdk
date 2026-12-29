import { describe, expect, test } from "bun:test";

import type { FilesErrorCode } from "../src/internal/errors.js";
import { FilesError } from "../src/internal/errors.js";
import type { WireErrorCode } from "../src/internal/files-router/protocol.js";
import {
  isReportedError,
  markClientFacing,
  RouterError,
  toErrorResult,
} from "../src/internal/router-core/envelope.js";

// Another copy of the SDK can throw a code this one doesn't know. The last two
// are names every plain object inherits.
const UNKNOWN_CODES = ["FromANewerVersion", "constructor", "toString"];

const unknownError = (code: string) =>
  new FilesError(code as FilesErrorCode, "ENOENT /var/app/secret");

describe("toErrorResult", () => {
  test.each([
    ["Conflict", "Conflict", 409],
    ["Invalid", "Validation", 422],
    ["NotFound", "NotFound", 404],
    ["Provider", "Provider", 500],
    ["ReadOnly", "ReadOnly", 403],
    ["Unauthorized", "Unauthorized", 401],
    ["Unsupported", "Unsupported", 422],
  ] as const)("sends a FilesError %s as %s with a %d", (code, wire, status) => {
    const result = toErrorResult(new FilesError(code, "boom"));

    expect(result.status).toBe(status);
    expect(result.body.error.code).toBe(wire);
  });

  test.each(UNKNOWN_CODES)(
    "sends a FilesError with the unknown code %s as a Provider failure",
    (code) => {
      expect(toErrorResult(unknownError(code))).toEqual({
        body: {
          error: { code: "Provider", message: "storage provider error" },
        },
        status: 500,
      });
    }
  );

  test("sends the message an app hook gave an unknown code", () => {
    const error = markClientFacing(
      new FilesError("constructor" as FilesErrorCode, "sign in")
    );

    expect(toErrorResult(error).body.error.message).toBe("sign in");
  });

  test.each(UNKNOWN_CODES)(
    "answers a RouterError with the unknown code %s with a 500",
    (code) => {
      const result = toErrorResult(
        new RouterError(code as WireErrorCode, "boom")
      );

      expect(result.status).toBe(500);
    }
  );
});

describe("isReportedError", () => {
  test.each(UNKNOWN_CODES)(
    "reports a FilesError with the unknown code %s, whose message is withheld",
    (code) => {
      expect(isReportedError(unknownError(code))).toBe(true);
    }
  );
});
