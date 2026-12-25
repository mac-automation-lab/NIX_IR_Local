import { runDevelopment } from "./dev-benchmark.mjs";
import { aggregate } from "./check-v312.mjs";

await runDevelopment("3.12.0", aggregate);
