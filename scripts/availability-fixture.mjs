// Standalone example: node scripts/availability-fixture.mjs <new-directory>
// The sandbox receives just this project plus an offline copy of the test runner.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const file = "src/calendar/availability.ts", test = "src/tests/availability.test.ts";
const booking = `// A booking covers a nonempty interval of minutes on one workday.
export interface Booking {
  room: string;
  start: number;
  end: number;
  status: "confirmed" | "cancelled";
}

export function blocksRoom(existing: Booking, requested: Booking): boolean {
  return existing.room === requested.room &&
    existing.status !== "cancelled" && requested.status !== "cancelled";
}
`;

const before = `import { blocksRoom, type Booking } from "./booking";

export function hasConflict(existing: Booking, requested: Booking): boolean {
  return blocksRoom(existing, requested) &&
    existing.start <= requested.end && requested.start <= existing.end;
}

export function available(bookings: readonly Booking[], requested: Booking): boolean {
  return !bookings.some(existing => hasConflict(existing, requested));
}
`;

const files = {
  "package.json": JSON.stringify({
    name: "room-calendar", private: true, type: "module", packageManager: "pnpm@10.32.1",
    scripts: { test: "vitest run" }, devDependencies: { vitest: "3.2.7", typescript: "5.9.3" },
  }, null, 2) + "\n",
  "tsconfig.json": JSON.stringify({
    compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler",
      strict: true, noEmit: true, skipLibCheck: true },
    include: ["src"],
  }, null, 2) + "\n",
  "src/calendar/booking.ts": booking,
  [file]: before,
  [test]: `import { expect, it } from "vitest";
import { available, hasConflict } from "../calendar/availability";
import type { Booking } from "../calendar/booking";

const booked: Booking = { room: "Pine", start: 540, end: 600, status: "confirmed" };
const slot = (start: number, end: number): Booking => ({ ...booked, start, end });

it("allows a meeting immediately after another", () => {
  expect(available([booked], slot(600, 630))).toBe(true);
});
it("allows a meeting immediately before another", () => {
  expect(hasConflict(booked, slot(510, 540))).toBe(false);
});
it("rejects partial overlaps on either side", () => {
  expect(hasConflict(booked, slot(599, 615))).toBe(true);
  expect(hasConflict(booked, slot(525, 541))).toBe(true);
  expect(available([slot(450, 510), booked], slot(590, 630))).toBe(false);
});
it("rejects containing and contained intervals", () => {
  expect(hasConflict(booked, slot(510, 630))).toBe(true);
  expect(hasConflict(booked, slot(550, 575))).toBe(true);
});
it("rejects a duplicate time slot", () => {
  expect(hasConflict(booked, { ...booked })).toBe(true);
});
it("allows gaps between meetings", () => {
  expect(available([booked, slot(630, 690)], slot(605, 625))).toBe(true);
});
it("allows simultaneous use of different rooms", () => {
  expect(hasConflict(booked, { ...booked, room: "Oak" })).toBe(false);
});
it("ignores cancellations on either side", () => {
  const cancelled = { ...booked, status: "cancelled" } as const;
  expect(hasConflict(cancelled, booked)).toBe(false);
  expect(hasConflict(booked, cancelled)).toBe(false);
});
`,
};

async function prepare(directory) {
  for (const [name, text] of Object.entries(files)) {
    const path = join(directory, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { flag: "wx" });
  }
  return Object.keys(files);
}

// The live sandbox must pass the unmodified test suite after its last edit.
// Require the same signature and all surrounding code byte-for-byte. Never
// evaluate model-supplied source or invoke its dependencies on the host.
function verifyPatch(bytes) {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const { body } = parsed.statements.find(s => ts.isFunctionDeclaration(s) && s.name.text === "hasConflict") ?? {};
  assert.ok(body && !parsed.parseDiagnostics.length && source !== before);
  const start = before.indexOf("{", before.indexOf("export function hasConflict"));
  const end = before.indexOf("\n}", start) + 2;
  assert.ok(source.slice(0, body.getStart()) === before.slice(0, start) &&
    source.slice(body.end) === before.slice(end), "Changes beyond hasConflict");
}

export const availability = {
  file, test, tests: 8, expectedFailures: 2, order: ["off", "on"], prepare, verifyPatch,
  fixed: Buffer.from(before.replaceAll(" <= ", " < ")),
  prompt: "src/calendar/availability.ts의 hasConflict 함수에서 예약 종료 시각과 다음 예약의 시작 시각이 같을 때도 충돌로 판정하는 문제를 고쳐 줘. " +
    "같은 회의실의 취소되지 않은 예약끼리 실제로 시간이 겹칠 때만 충돌하도록 해 줘.",
};

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 3, "Usage: node scripts/availability-fixture.mjs <new-directory>");
  const directory = resolve(process.argv[2]);
  await mkdir(directory, { mode: 0o700 });
  await prepare(directory);
}
