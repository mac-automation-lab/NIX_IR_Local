import { availability } from "./availability-fixture.mjs";
import { runDevelopment } from "./dev-benchmark.mjs";
import { aggregate } from "./check-v313.mjs";

await runDevelopment("3.13.0", aggregate, [availability]);
