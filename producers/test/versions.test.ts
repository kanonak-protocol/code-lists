/**
 * A list's version, and the rule that a new one extends the newest
 * published: later, and keeping every resource name, so a link to a list's
 * entry never stops resolving, and within one major, every vocabulary's major.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertExtends, packageVersionOf } from '../src/contract.js';

const ONE = new Map([['kanonak.org/language-tag', 1], ['kanonak.org/code-lists', 1]]);
const TWO = new Map([['kanonak.org/language-tag', 2], ['kanonak.org/code-lists', 1]]);

test('a version is the list\'s major, the source\'s publication day, and the producer\'s revision', () => {
  assert.equal(packageVersionOf(1, '2026-09-17', 0), '1.20260917.0');
  assert.equal(packageVersionOf(1, '2026-09-17', 2), '1.20260917.2');
  assert.equal(packageVersionOf(2, '2026-11-18', 1), '2.20261118.1');
  assert.throws(() => packageVersionOf(1, '2026-9-17', 0), /YYYY-MM-DD/);
  assert.throws(() => packageVersionOf(1, '2026-09-17', -1), /whole number/);
  assert.throws(() => packageVersionOf(0, '2026-09-17', 0), /major must be a whole number from 1/);
});

test('a new version extends the newest published one', () => {
  const previous = { version: '1.20260917.0', names: new Set(['en', 'iw', 'region-us']), importMajors: ONE };
  assertExtends(previous, '1.20261020.0', new Set(['en', 'iw', 'region-us', 'region-xk']), ONE);
  assertExtends(previous, '1.20260917.1', new Set(['en', 'iw', 'region-us']), ONE);
});

test('a new version that drops a name, or is not later, is refused', () => {
  const previous = { version: '1.20260917.0', names: new Set(['en', 'iw', 'region-us']), importMajors: ONE };
  assert.throws(() => assertExtends(previous, '1.20261020.0', new Set(['en', 'region-us']), ONE), /drops 1 resource name\(s\) 1\.20260917\.0 has: iw/);
  assert.throws(() => assertExtends(previous, '1.20260917.0', new Set(['en', 'iw', 'region-us']), ONE), /not later than 1\.20260917\.0/);
  assert.throws(() => assertExtends(previous, '1.20260901.0', new Set(['en', 'iw', 'region-us']), ONE), /not later than/);
});

test('a vocabulary\'s new major is a new major of the list, which then extends the last of the old one', () => {
  const previous = { version: '1.20261118.1', names: new Set(['en', 'region-us']), importMajors: ONE };
  assert.throws(
    () => assertExtends(previous, '1.20261201.1', new Set(['en', 'region-us']), TWO),
    /imports kanonak\.org\/language-tag at 2\.x where 1\.20261118\.1 imports it at 1\.x, in the same major\. .*raise the list's `major`/,
  );
  assertExtends(previous, '2.20261118.1', new Set(['en', 'region-us']), TWO);
  assert.throws(() => assertExtends(previous, '2.20261118.1', new Set(['en']), TWO), /drops 1 resource name\(s\) 1\.20261118\.1 has: region-us/);
  const second = { version: '2.20261118.1', names: new Set(['en', 'region-us']), importMajors: TWO };
  assert.throws(() => assertExtends(second, '1.20261201.1', new Set(['en', 'region-us']), ONE), /not later than 2\.20261118\.1/);
});
