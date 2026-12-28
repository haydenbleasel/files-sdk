import { describe, expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";

import { createKeyedQueue } from "../src/internal/keyed-queue.js";

describe("createKeyedQueue", () => {
  test("runs one key's tasks in order and other keys' alongside", async () => {
    const inTurn = createKeyedQueue();
    const log: string[] = [];

    const task = (name: string, ms: number) => async () => {
      log.push(`${name} starts`);
      await delay(ms);
      log.push(`${name} ends`);

      return name;
    };

    const results = await Promise.all([
      inTurn("a", task("a1", 20)),
      inTurn("a", task("a2", 1)),
      inTurn("b", task("b1", 1)),
    ]);

    expect(results).toEqual(["a1", "a2", "b1"]);
    expect(log).toEqual([
      "a1 starts",
      "b1 starts",
      "b1 ends",
      "a1 ends",
      "a2 starts",
      "a2 ends",
    ]);
  });

  test("a task that fails reports it once and lets the next one run", async () => {
    const inTurn = createKeyedQueue();

    const [first, second] = await Promise.allSettled([
      inTurn("a", async () => {
        await delay(1);
        throw new Error("no");
      }),
      inTurn("a", async () => await delay(1, "yes")),
    ]);

    expect(first).toMatchObject({ reason: new Error("no") });
    expect(second).toMatchObject({ value: "yes" });
  });
});
