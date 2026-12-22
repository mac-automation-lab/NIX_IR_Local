import { z } from "zod";
import { queryFields } from "./backend.schema.js";
import { direction, identifier } from "./ui.schema.js";

const fields = z.object({
  d: direction.optional(),
  v: z.union([z.string(), z.boolean()]).optional(),
  l: z.string().optional(),
  p: z.string().optional(),
  ...queryFields,
}).strict().refine(set => Object.keys(set).length > 0);

export const patchSchema = z.object({
  rev: z.number().int().nonnegative(),
  changes: z.array(z.object({
    target: identifier,
    set: fields,
  }).strict()).min(1),
}).strict();

export type Patch = z.infer<typeof patchSchema>;
