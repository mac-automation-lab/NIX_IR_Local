import { z } from "zod";
import { identifier } from "./ui.schema.js";

export const BE_OPERATIONS = ["get", "add", "mod", "del"] as const;
const operators = ["eq", "ne", "lt", "lte", "gt", "gte"] as const;
type Operation = typeof BE_OPERATIONS[number];
type Operator = typeof operators[number];

export interface TablePolicy {
  fields: Readonly<Record<string, "number" | "boolean" | "string">>;
  operations: readonly Operation[];
  publicOps?: readonly Operation[];
  operators?: Readonly<Record<string, readonly Operator[]>>;
  dateField?: string;
}

export interface Policy {
  tables: Readonly<Record<string, TablePolicy>>;
  actions: readonly string[];
  maxLimit: number;
  maxOffset: number;
}

export const DEFAULT_POLICY = {
  tables: {
    todos: {
      fields: { id: "number", done: "boolean", created: "string", title: "string" },
      operations: BE_OPERATIONS,
      dateField: "created",
    },
  },
  actions: ["addTodo"],
  maxLimit: 100,
  maxOffset: 10000,
} as const satisfies Policy;

const scalar = z.union([z.boolean(), z.number(), z.string()]);
const comparison = z.partialRecord(z.enum(operators), scalar)
  .refine(value => Object.keys(value).length > 0);

export const queryFields = {
  w: z.record(identifier, z.union([scalar, comparison])).optional(),
  ord: z.record(identifier, z.enum(["asc", "desc"])).optional(),
  lim: z.number().int().positive().optional(),
  off: z.number().int().positive().optional(),
};

export const backendSchema = z.object({
  id: identifier.optional(),
  op: z.enum(BE_OPERATIONS),
  tbl: z.union([identifier, z.string().regex(/^@d[1-9]\d*$/)]),
  ...queryFields,
  auth: z.boolean().default(true),
  call: identifier.optional(),
}).strict();

export type Backend = z.infer<typeof backendSchema>;
