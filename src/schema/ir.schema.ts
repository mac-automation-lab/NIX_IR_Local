import { z } from "zod";
import { backendSchema } from "./backend.schema.js";
import { uiSchema } from "./ui.schema.js";

export const irSchema = z.object({
  ui: uiSchema.optional(),
  be: z.array(backendSchema).optional(),
}).strict().refine(doc => Boolean(doc.ui || doc.be?.length));

export type IR = z.infer<typeof irSchema>;
