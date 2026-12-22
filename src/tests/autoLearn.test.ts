import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEncoding } from 'js-tiktoken';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, IRFailure, validate } from '../converter/validate.js';
import { compress, emptyState } from '../dictionary/autoLearn.js';
import { compressForProject } from '../dictionary/store.js';

const term = 'customer_identity_and_subscription_audit_history_view';
const second = 'org_customer_subscription_entitlement_history_projection_version';
const short = 'customer_subscription_history';
const encoding = getEncoding('o200k_base');
const countTokens = (text: string) => encoding.encode(text, [], []).length;
const tokens = (data: unknown) => countTokens(JSON.stringify(data));
const options = { requestId: 'run1', allowed: [term, second, short], countTokens };
function request(length: number, tbl = term) {
  return { be: Array.from({ length }, () => ({ op: 'get', tbl })) };
}

describe('automatic dictionary', () => {
  it('requires three occurrences and counts a retried request once', () => {
    const start = emptyState();
    const first = compress(request(2), { ...options, state: start });
    expect(start).toEqual(emptyState());
    expect(first.state.misses).toEqual({ [term]: 2 });
    expect(first.payload.dict).toBeUndefined();
    const retry = compress(request(2), { ...options, state: first.state });
    expect(retry).toEqual(first);
    const third = compress(request(1), { ...options, requestId: 'run2', state: retry.state });
    expect(third.state.misses[term]).toBe(3);
    expect(third.state.learned).toEqual({});
  });

  it('includes definitions in the decision and rechecks savings on later requests', () => {
    const noGain = compress(request(8, short), { ...options, state: emptyState() });
    expect(noGain.payload.dict).toBeUndefined();
    expect(noGain.state.learned).toEqual({});
    const input = request(6);
    const gained = compress(input, { ...options, state: emptyState() });
    expect(gained.state.learned).toEqual({ '@d1': term });
    expect(gained.state.misses).toEqual({});
    expect(gained.payload.be[0].tbl).toBe('@d1');
    expect(input.be[0].tbl).toBe(term);
    expect(tokens(gained.payload)).toBeLessThan(tokens(input));
    const once = compress(request(1), { ...options, requestId: 'run2', state: gained.state });
    expect(once.payload).toEqual(request(1));
    expect(once.state.learned).toEqual(gained.state.learned);
  });

  it('checks combined savings, avoids collisions and preserves the per-request snapshot', () => {
    const old = compress(request(6), { ...options, state: emptyState() });
    const input = { be: [...request(6, second).be, ...request(6).be, ...request(6, short).be] };
    const both = compress(input, { ...options, state: old.state, requestId: 'run2' });
    expect(both.payload.dict).toEqual({ '@d1': term, '@d2': second });
    expect(tokens(both.payload)).toBeLessThan(tokens(input));
    expect(old.payload.dict).toEqual({ '@d1': term });
    const policy = { ...DEFAULT_POLICY, tables: { [term]: DEFAULT_POLICY.tables.todos } };
    expect(validate({ be: old.payload.be }, policy, old.payload.dict).be?.[0].tbl).toBe(term);
    expect(() => validate({ be: old.payload.be }, DEFAULT_POLICY, old.payload.dict)).toThrow(IRFailure);
  });

  it('does not treat text, filters, core words or unregistered identifiers as dictionary data', () => {
    const ignored = ['abcde', 'id', 'na', '321', '버튼', '에게서', 'action', 'btn'];
    const input = {
      prompt: term, ui: { t: 'btn', l: term },
      be: ignored.map(tbl => ({ op: 'get', tbl, w: { tbl: term, op: 'get' } })),
    };
    const result = compress(input, {
      ...options, state: emptyState(), allowed: [term, ...ignored.slice(1)],
    });
    expect(result.payload).toEqual(input);
    expect(result.state.misses).toEqual({});
  });

  it('only substitutes allowlisted complete phrases in the host phrases array', () => {
    const phrase = '상위 조직의 고객 구독 변경 기록 조회';
    const input = { phrases: Array(6).fill(phrase), prompt: phrase, title: phrase };
    const result = compress(input, { ...options, state: emptyState(), allowed: [phrase] });
    expect(result.payload.phrases).toEqual(Array(6).fill('@d1'));
    expect(result.payload.dict).toEqual({ '@d1': phrase });
    expect(result.payload.prompt).toBe(phrase);
    expect(result.payload.title).toBe(phrase);
  });

  it('rejects untrusted dictionaries and unsafe payloads without changing prior state', () => {
    const state = emptyState();
    for (const payload of [{ dict: { '@d1': term } }, request(1, '@d1'), request(6, 'sample@example.test')]) {
      expect(() => compress(payload, { ...options, state })).toThrow(IRFailure);
    }
    expect(state).toEqual(emptyState());
    state.learned.btn = term;
    expect(() => compress(request(5), { ...options, state })).toThrow(IRFailure);
  });
});

describe('project dictionary storage', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nix-ir-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('serializes competing updates, deduplicates retries and isolates projects', async () => {
    await Promise.all(['run1', 'run1', 'run2', 'run3'].map(requestId =>
      compressForProject(root, 'alpha', request(1), { ...options, requestId })));
    const retry = await compressForProject(root, 'alpha', request(1), options);
    expect(retry.state.misses[term]).toBe(3);
    const independent = await compressForProject(root, 'beta', request(1), options);
    expect(independent.state.misses[term]).toBe(1);
    await Promise.all([term, second].map((name, i) =>
      compressForProject(root, 'alpha', request(6, name), { ...options, requestId: 'batch' + i })));
    const learned = JSON.parse(await readFile(join(root, 'alpha', 'learned.dict.json'), 'utf8'));
    expect(new Set(Object.values(learned))).toEqual(new Set([term, second]));
    expect(JSON.parse(await readFile(join(root, 'alpha', 'miss-log.json'), 'utf8'))).toEqual({});
  });

  it('recovers an interrupted commit from the pending snapshot', async () => {
    const first = await compressForProject(root, 'alpha', request(6), options);
    const dir = join(root, 'alpha');
    await writeFile(join(dir, '.pending.json'), JSON.stringify(first.state));
    await writeFile(join(dir, 'learned.dict.json'), '{}');
    const retry = await compressForProject(root, 'alpha', request(6), options);
    expect(retry).toEqual(first);
    expect(await readdir(dir)).not.toContain('.pending.json');
    expect(JSON.parse(await readFile(join(dir, 'learned.dict.json'), 'utf8'))).toEqual(first.state.learned);
  });

  it('blocks unsafe input and directory traversal before writing data', async () => {
    await expect(compressForProject(root, '../bad', request(6), options)).rejects.toThrow(IRFailure);
    await expect(compressForProject(root, 'alpha', request(6, 'sample@example.test'), options))
      .rejects.toThrow(IRFailure);
    expect(await readdir(join(root, 'alpha'))).toEqual([]);
  });
});
