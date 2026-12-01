import assert from 'node:assert/strict';
const { joinParts, triage, LIMITS } = await import('./maps.mjs');
const b = s => Buffer.from(s);
assert.equal(joinParts([{ n: '1', bytes: b('cd') }, { n: '0', bytes: b('ab') }], 2, 4).toString(), 'abcd');
assert.throws(() => joinParts([{ n: '0', bytes: b('ab') }], 2, 4), /parts/);
assert.throws(() => joinParts([{ n: '0', bytes: b('ab') }, { n: '2', bytes: b('cd') }], 2, 4), /missing/);
assert.throws(() => joinParts([{ n: '0', bytes: b('ab') }, { n: '1', bytes: b('c') }], 2, 4), /size/);
const m = (id, o) => ({ id, gid: 'G', status: 'requested', mime: 'image/webp', size: 1000, parts: 1, t: 1, ...o });
const ready = Array.from({ length: LIMITS.perGroup - 1 }, (_, i) => m('r' + i, { status: 'ready' }));
const { ok, reject } = triage([...ready, m('a', { t: 1 }), m('b', { t: 2 }), m('c', { mime: 'image/gif' }), m('d', { size: LIMITS.maxBytes + 1 })]);
assert.deepEqual(ok.map(x => x.id), ['a']);
assert.deepEqual(reject.map(x => [x.map.id, x.reason]).sort(), [['b', 'limit-group'], ['c', 'type'], ['d', 'size']]);
{ // catalogue: tile sources are never published; maps for everyone do not count in the group quota
  const full = Array.from({ length: LIMITS.perGroup }, (_, i) => m('f' + i, { status: 'ready' }));
  const r2 = triage([...full, m('all', { vis: 'all' }), m('t', { kind: 'tiles' }), m('g', {})]);
  assert.deepEqual(r2.ok.map(x => x.id), ['all']);
  assert.deepEqual(r2.reject.map(x => x.map.id), ['g']);
}
console.log('check-maps OK');
