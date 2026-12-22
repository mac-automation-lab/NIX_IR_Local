import { ABBR_MAP } from "../dictionary/core.dict.js";
import { countTokens, encoding, size } from "./tokens.js";

const candidates = {
  ...ABBR_MAP, configuration: "config", request: "req", response: "res",
  database: "db", parameter: "param", environment: "env", repository: "repo",
  identifier: "id", dependency: "dep", attribute: "attr", algorithm: "algo",
  authentication: "auth", button: "btn",
};
console.log(encoding);
const results = Object.entries(candidates).map(([word, short]) => {
  const tokens = countTokens(short);
  const original = size({ terms: [word] });
  const compact = size({ terms: [short] });
  const selected = tokens <= 2 && compact < original;
  if (Object.hasOwn(ABBR_MAP, word) !== selected) throw Error("Check ABBR_MAP: " + word);
  return { word, short, tokens, original, compact, saved: original - compact, selected };
});
console.table(results);
