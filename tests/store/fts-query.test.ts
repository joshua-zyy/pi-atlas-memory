import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeFts5Query,
  buildFallbackFts5Query,
  hasExplicitFts5Operator,
  normalizeNaturalLanguageFts5Query,
  buildNaturalLanguageFallbackQuery,
  isFts5QueryError,
} from '../../src/store/fts-query.js';

describe('fts-query', () => {
  it('filters stop words case-insensitively while preserving intent words and quoted phrases', () => {
    const q = normalizeFts5Query('how to fix The authentication bug');
    assert.ok(q.includes('"authentication"') && q.includes('"bug"') && !q.includes('"how"') && !q.includes('"The"'));
    assert.strictEqual(normalizeFts5Query('the a is was were'), '');
    assert.strictEqual(normalizeFts5Query('can need off like get'), '"can" "need" "off" "like" "get"');
    assert.strictEqual(normalizeNaturalLanguageFts5Query('"the quick brown fox" jumps'), '"the quick brown fox" "jumps"');
  });

  it('builds OR fallbacks only for multi-term natural language queries', () => {
    const fb = buildFallbackFts5Query('authentication bug fix');
    assert.ok(fb && fb.includes('OR') && fb.includes('"authentication"') && fb.includes('"bug"'));
    assert.strictEqual(buildFallbackFts5Query('auth'), null);
    assert.strictEqual(buildFallbackFts5Query('the a'), null);
    assert.strictEqual(buildFallbackFts5Query('auth OR database'), null);
    assert.strictEqual(normalizeNaturalLanguageFts5Query('DO NOT USE FIND'), '"USE" "FIND"');
    assert.ok(buildNaturalLanguageFallbackQuery('DO NOT USE FIND')?.includes('OR'));
  });

  it('handles explicit operators and quotes hyphenated barewords without mangling syntax (#307)', () => {
    assert.ok(hasExplicitFts5Operator('auth OR database') && hasExplicitFts5Operator('"auth bug" AND database'));
    assert.ok(!hasExplicitFts5Operator('auth database'));
    assert.strictEqual(normalizeFts5Query('auth OR database'), 'auth OR database');
    assert.strictEqual(normalizeFts5Query('alpha OR policy-only'), 'alpha OR "policy-only"');
    assert.strictEqual(normalizeFts5Query('PA-14 AND 2-5'), '"PA-14" AND "2-5"');
    for (const raw of ['"policy-only" OR alpha', 'alpha OR content:policy-only', 'NEAR(policy-only alpha, 5)', 'policy-only* OR alpha', 'alpha OR -policy-only', 'content:"alpha policy-only mode" OR beta']) {
      assert.strictEqual(normalizeFts5Query(raw), raw);
    }
  });

  it('classifies FTS5 query errors without swallowing corruption signals (#186)', () => {
    assert.ok(isFts5QueryError(new Error('fts5: syntax error near "AND"')));
    assert.ok(isFts5QueryError(new Error('unterminated string constant in FTS5 query')));
    for (const err of [new Error('database disk image is malformed'), new Error('SQL logic error'), new Error('file is not a database'), new Error('disk full'), 'not an error']) {
      assert.ok(!isFts5QueryError(err));
    }
  });
});
