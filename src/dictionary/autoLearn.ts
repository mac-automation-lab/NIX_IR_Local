import { BE_OPERATIONS, IRFailure, assertSafe } from '../converter/validate.js';
import { ABBR_MAP, DIR_MAP, KEY_MAP, TERM_MAP } from './core.dict.js';

export const THRESHOLD = 3;

export interface LearnState {
  learned: Record<string, string>;
  misses: Record<string, number>;
  requestIds: string[];
}

export interface LearnOptions {
  state: LearnState;
  /** An opaque id assigned once by the host, reused for retries. */
  requestId: string;
  allowed: readonly string[];
  countTokens: (serialized: string) => number;
}

export function emptyState(): LearnState {
  return { learned: {}, misses: {}, requestIds: [] };
}

const reserved = new Set<string>([
  ...[ABBR_MAP, DIR_MAP, KEY_MAP, TERM_MAP].flatMap(map => [
    ...Object.keys(map), ...Object.values(map),
  ]),
  '__proto__', 'constructor', 'prototype', '으로부터', '에게서', '에서부터',
]);

function eligible(term: string): boolean {
  return term.length >= 3 && term.length <= 128
    && !reserved.has(term)
    && /\p{L}/u.test(term)
    && /^[\p{L}\d_][\p{L}\d_-]*(?: [\p{L}\d_-]+)*$/u.test(term);
}

function invalidDictionary(): never {
  throw new IRFailure('INVALID_DICTIONARY', 'dictionary');
}

function checkState(state: LearnState): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const [key, term] of Object.entries(state.learned)) {
    if (!/^@d[1-9]\d*$/.test(key) || typeof term !== 'string' || !eligible(term)
      || reserved.has(key) || aliases.has(term)) invalidDictionary();
    assertSafe(term);
    aliases.set(term, key);
  }
  for (const [term, count] of Object.entries(state.misses)) {
    if (!eligible(term) || aliases.has(term) || !Number.isSafeInteger(count) || count < 1) {
      invalidDictionary();
    }
    assertSafe(term);
  }
  return aliases;
}

type Replace = (replacement: string) => void;

/** Only API table references and host-provided root phrases[] are symbols.
 * Quoted user text, field values, UI labels and arbitrary substrings stay literal. */
function occurrences(payload: object, allowed: readonly string[]) {
  const whitelist = new Set(allowed);
  const found = new Map<string, Replace[]>();
  function add(term: unknown, replace: Replace) {
    if (typeof term !== 'string' || !whitelist.has(term) || !eligible(term)) return;
    const positions = found.get(term) ?? [];
    positions.push(replace);
    found.set(term, positions);
  }
  function visit(node: unknown) {
    if (!node || typeof node !== 'object') return;
    if ('tbl' in node && 'op' in node && BE_OPERATIONS.some(op => node.op === op)) {
      if (typeof node.tbl === 'string' && node.tbl.startsWith('@')) invalidDictionary();
      if (typeof node.tbl === 'string' && !node.tbl.includes(' ')) {
        add(node.tbl, value => { node.tbl = value; });
      }
    }
    for (const [field, value] of Object.entries(node)) {
      if (field !== 'w' && field !== 'ord' && field !== 'ui') visit(value);
    }
  }
  visit(payload);
  if ('phrases' in payload && Array.isArray(payload.phrases)) {
    const phrases = payload.phrases;
    phrases.forEach((term, index) => add(term, value => { phrases[index] = value; }));
  }
  return found;
}

/** Pure, opt-in request compression. The returned dict is the response's snapshot. */
export function compress<T extends object>(payload: T, options: LearnOptions) {
  const { allowed, countTokens, requestId } = options;
  assertSafe(payload);
  assertSafe(requestId);
  if (typeof payload !== 'object' || payload === null || 'dict' in payload || Array.isArray(payload)
    || typeof requestId !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(requestId)) {
    throw new IRFailure('INVALID_LEARN_REQUEST', 'dictionary');
  }
  const aliases = checkState(options.state);
  const state = structuredClone(options.state);
  const wire: T & { dict?: Record<string, string> } = structuredClone(payload);
  const groups = occurrences(wire, allowed);
  const retry = state.requestIds.includes(requestId);

  const dict: Record<string, string> = {};
  let next = 1;
  let counted = false;
  let best: number | undefined;
  for (const [term, positions] of groups) {
    let alias = aliases.get(term);
    if (!alias) {
      const count = (Object.hasOwn(state.misses, term) ? state.misses[term] : 0)
        + (retry ? 0 : positions.length);
      if (!Number.isSafeInteger(count)) invalidDictionary();
      if (!retry) counted = true;
      if (count) state.misses[term] = count;
      if (count < THRESHOLD) continue;
      while (Object.hasOwn(state.learned, `@d${next}`) || reserved.has(`@d${next}`)) next++;
      alias = `@d${next}`;
    }
    // Measure the entire request including earlier choices and the new definition.
    best ??= countTokens(JSON.stringify(payload));
    for (const set of positions) set(alias);
    dict[alias] = term;
    wire.dict = dict;
    const size = countTokens(JSON.stringify(wire));
    if (size < best) {
      best = size;
      state.learned[alias] = term;
      delete state.misses[term];
    } else {
      for (const set of positions) set(term);
      delete dict[alias];
    }
  }
  if (counted) state.requestIds.push(requestId);
  if (!Object.keys(dict).length) delete wire.dict;
  return { payload: wire, state };
}
