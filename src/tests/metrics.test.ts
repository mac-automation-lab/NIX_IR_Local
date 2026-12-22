import { expect, it } from "vitest";
import { metrics, saved } from "../benchmark/metrics.js";

it("includes failures and retries without double counting cached input", () => {
  const usage = { input: 10, output: 5, cached: 7 };
  expect(metrics([
    { attempts: [usage], success: false },
    { attempts: [usage, usage], success: true },
    { attempts: [], success: true },
  ])).toMatchObject({ calls: 3, completed: 2, total: 45, cached: 21, perSuccess: 22.5 });
});
it("avoids division by zero", () => {
  expect(metrics([{success: false, attempts: []}]).perSuccess).toBeNull();
  expect(saved(0, 0)).toBeNull();
  expect(saved(1, 0)).toEqual(100);
});
