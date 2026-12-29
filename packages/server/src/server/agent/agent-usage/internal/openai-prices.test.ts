import path from "node:path";
import { expect, test } from "vitest";
import { createTempDirSync } from "../../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { OpenAiPriceList } from "./openai-prices.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

test("asks once a day, and after a failure again once a minute has passed or after a restart", async () => {
  const file = path.join(createTempDirSync("openai-prices-"), "prices.json");
  const good = { cost: { input: 1, output: 2 } };
  const odd = { cost: { input: null, output: 1 } };
  let now = 10 * DAY;
  let online = false;
  let asked = 0;
  const start = () =>
    new OpenAiPriceList(
      file,
      createTestLogger(),
      async () => {
        asked += 1;
        if (!online) throw new Error("offline");
        return { openai: { models: { good, odd } } };
      },
      () => now,
    );

  const list = start();
  expect(await list.get()).toBeNull();
  now += MINUTE - 1;
  expect(await list.get()).toBeNull();
  expect(asked).toBe(1);
  now += 1;
  expect(await list.get()).toBeNull();
  expect(asked).toBe(2);

  online = true;
  const restarted = start();
  expect(await restarted.get()).toEqual({ good });
  now += DAY - 1;
  expect(await restarted.get()).toEqual({ good });
  expect(asked).toBe(3);
  now += 1;
  // The prices there are serve while newer ones are fetched.
  expect(await restarted.get()).toEqual({ good });
  expect(asked).toBe(4);
});
