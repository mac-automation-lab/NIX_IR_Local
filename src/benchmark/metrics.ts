import type { Usage } from "../host/codex.js";
export type { Usage };
export type Task = { attempts: Usage[]; success: boolean };

export function saved(base: number | null, next: number | null) {
  if (!base || next === null) return null;
  return Number(((base - next) * 100 / base).toFixed(2));
}

export function metrics(tasks: Task[]) {
  const attempts = tasks.flatMap(task => task.attempts);
  const input = attempts.reduce((sum, attempt) => sum + attempt.input, 0);
  const output = attempts.reduce((sum, attempt) => sum + attempt.output, 0);
  const cached = attempts.reduce((sum, attempt) => sum + (attempt.cached ?? 0), 0);
  const total = input + output;
  const completed = tasks.filter(task => task.success).length;
  const local = tasks.filter(task => task.success && !task.attempts.length).length;
  return {
    input, output, total, cached, calls: attempts.length, completed, tasks: tasks.length,
    successPct: tasks.length ? 100 * completed / tasks.length : null,
    localPct: tasks.length ? 100 * local / tasks.length : null,
    perSuccess: completed ? total / completed : null,
  };
}
