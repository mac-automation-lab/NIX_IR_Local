import { Tiktoken } from "js-tiktoken/lite";
import o200k from "js-tiktoken/ranks/o200k_base";

export const encoding = "o200k_base";
const tokenizer = new Tiktoken(o200k);
export function countTokens(text: string): number {
  return tokenizer.encode(text, [], []).length;
}
export const size = (value: unknown) => countTokens(JSON.stringify(value));
