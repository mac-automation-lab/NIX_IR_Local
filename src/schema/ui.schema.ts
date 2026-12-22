import { z } from "zod";

export const UI_COMPONENTS = ["box", "txt", "inp", "btn", "lst", "chk"] as const;
export const identifier = z.string().regex(/^[\p{L}\d_][\p{L}\d_-]{0,127}$/u)
  .refine(value => !["__proto__", "prototype", "constructor"].includes(value));
export const direction = z.enum(["r", "c"]);

export interface UI {
  t: typeof UI_COMPONENTS[number];
  id?: string;
  c?: UI[];
  d?: "r" | "c";
  v?: string | boolean;
  p?: string;
  l?: string;
  a?: string;
}

const id = identifier.optional();
const label = z.string().optional();
const action = identifier.optional();

// Build only the needed levels. A child of level 10 never reaches a UI parser.
function nodeAt(depth: number): z.ZodType<UI> {
  return z.lazy(() => {
    const children = z.array(depth === 10 ? z.never() : nodeAt(depth + 1)).optional();
    return z.discriminatedUnion("t", [
      z.object({ t: z.literal("box"), id, d: direction.optional(), c: children }).strict(),
      z.object({ t: z.literal("txt"), id, v: label }).strict(),
      z.object({ t: z.literal("inp"), id, p: label, v: label }).strict(),
      z.object({ t: z.literal("btn"), id, l: label, a: action }).strict(),
      z.object({ t: z.literal("lst"), id, c: children }).strict(),
      z.object({ t: z.literal("chk"), id, l: label, v: z.boolean().optional(), a: action }).strict(),
    ]);
  });
}

export const uiSchema = nodeAt(1);
