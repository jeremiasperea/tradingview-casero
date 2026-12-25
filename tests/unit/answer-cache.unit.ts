// Unit tests for the bounded in-memory answer cache (server/answer-cache.ts).
// Run: npm run test:unit
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnswerCache } from '../../server/answer-cache.ts';

test('the oldest answers go first once the total size passes the limit', () => {
    const c = new AnswerCache<string>(300, 100);
    c.set('a', 'A', 40);
    c.set('b', 'B', 40);
    c.set('c', 'C', 20);
    assert.deepEqual([...c.keys()], ['a', 'b', 'c']); // exactly at the limit: all kept
    c.set('d', 'D', 1);
    assert.deepEqual([...c.keys()], ['b', 'c', 'd']);
    assert.equal(c.get('a'), undefined);
    assert.equal(c.get('d'), 'D');
    assert.equal(c.size, 61);
});

test('at most the given number of answers is kept, as before', () => {
    const c = new AnswerCache<number>(3, 100);
    for (let i = 0; i < 5; i++) c.set(`k${i}`, i, 0);
    assert.deepEqual([...c.keys()], ['k2', 'k3', 'k4']);
});

test('replacing or deleting an answer gives its size back; a replaced one becomes the newest', () => {
    const c = new AnswerCache<string>(300, 100);
    c.set('a', 'A', 60);
    c.set('b', 'B', 30);
    c.set('a', 'A2', 50);
    assert.equal(c.size, 80);
    assert.deepEqual([...c.keys()], ['b', 'a']);
    assert.equal(c.get('a'), 'A2');
    c.delete('a');
    c.delete('missing');
    assert.equal(c.size, 30);
    c.set('c', 'C', 70);
    assert.deepEqual([...c.keys()], ['b', 'c']);
});

test('an answer larger than the whole limit is not kept and does not evict the others', () => {
    const c = new AnswerCache<string>(300, 100);
    c.set('a', 'A', 10);
    c.set('big', 'X', 101);
    assert.deepEqual([...c.keys()], ['a']);
    c.set('a', 'A2', 101); // the outdated answer goes too
    assert.equal(c.get('a'), undefined);
    assert.equal(c.size, 0);
});
