import { beforeAll, describe, expect, test } from "bun:test";

import { S3Client } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";

import { PROVIDER_NAMES } from "../src/providers/index.js";
import { PENDING, TARGETS } from "./conformance/backends.js";
import { describeAdapter } from "./conformance/suite.js";
import { isBun } from "./runtime.js";

// Other test files stub `S3Client.prototype.send` for the whole process and
// never restore it. The S3 backends here need the real one; the files that mock
// it do so again for themselves.
beforeAll(() => {
  mockClient(S3Client).restore();
});

for (const [name, target] of TARGETS) {
  // The one adapter that needs its runtime's own client.
  if (isBun || name !== "bun-s3") {
    describeAdapter(name, target);
  }
}

describe("conformance coverage", () => {
  // A new adapter has to join the suite, or say here why it can't yet.
  test("every adapter is either covered or listed as pending", () => {
    const covered = new Set(
      [...TARGETS.keys()].map((name) => name.replace(/ \(.*\)$/u, ""))
    );

    expect([...covered, ...PENDING.keys()].toSorted()).toEqual(
      [...PROVIDER_NAMES].toSorted()
    );
  });
});
