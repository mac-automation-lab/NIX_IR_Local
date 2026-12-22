import { IRFailure } from "../converter/validate.js";
import { invokeLocal } from "./local.js";
import { parseJson, publicError, tools } from "./tools.js";

async function main() {
  const [name, arg] = process.argv.slice(2);
  if (name === "list") return tools;
  let input = arg ?? "";
  if (!arg) {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 300000) throw new IRFailure("INPUT_LIMIT");
    }
  }
  return invokeLocal(name, parseJson(input));
}

main().then(value => console.log(JSON.stringify(value))).catch(error => {
  console.error(JSON.stringify(publicError(error)));
  process.exitCode = 1;
});
