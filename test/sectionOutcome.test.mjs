import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/sectionOutcome.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext },
});
const { isSectionFailed, isFileFailed, extractAssertionResults, getResponseError } = await import(`data:text/javascript,${encodeURIComponent(outputText)}`);

function section(status, { total = 0, failed = 0, error = null } = {}) {
  return { status, error, assertions: { total, passed: total - failed, failed, results: [] } };
}

test('passing assertions accept expected HTTP errors', () => {
  assert.equal(isSectionFailed(section(404, { total: 1 })), false);
  assert.equal(isSectionFailed(section(500, { total: 2 })), false);
});

test('failed assertions and request errors still fail', () => {
  assert.equal(isSectionFailed(section(404, { total: 1, failed: 1 })), true);
  assert.equal(isSectionFailed(section(200, { total: 1, failed: 1 })), true);
  assert.equal(isSectionFailed(section(500, { total: 1, error: 'connection reset' })), true);
});

test('HTTP status remains the fallback without assertions', () => {
  assert.equal(isSectionFailed(section(200)), false);
  assert.equal(isSectionFailed(section(404)), true);
  assert.equal(isSectionFailed(section(500)), true);
});

test('file filtering uses the same section outcome', () => {
  assert.equal(isFileFailed({ status: 'passed', sections: [section(404, { total: 1 })] }), false);
  assert.equal(isFileFailed({ status: 'failed', sections: [section(404, { total: 1 })] }), true);
  assert.equal(isFileFailed({ status: 'passed', sections: [section(404)] }), true);
});

// The exact shape voiden-scripting writes to the response metadata.
test('script assertions are read from the scripting plugin', () => {
  const scriptAssertionResults = {
    results: [
      { passed: true, message: 'status is 200' },
      { passed: false, message: 'id matches', actualValue: 2, operator: '==', expectedValue: 1 },
    ],
    totalAssertions: 2, passedAssertions: 1, failedAssertions: 1,
  };
  const out = extractAssertionResults({ metadata: { scriptAssertionResults } });
  assert.deepEqual([out.total, out.passed, out.failed], [2, 1, 1]);
  assert.equal(out.results[1].description, 'id matches');
  assert.equal(out.results[1].actual, '2');
  assert.equal(out.results[1].expected, '1');
});

test('assertion blocks and script assertions are counted together', () => {
  const out = extractAssertionResults({ metadata: {
    assertionResults: { results: [{ assertion: { description: 'ok' }, passed: true, actualValue: 200 }] },
    scriptAssertionResults: { results: [{ passed: false, message: 'no' }] },
  } });
  assert.deepEqual([out.total, out.passed, out.failed], [2, 1, 1]);
  assert.equal(extractAssertionResults({}).total, 0);
});

test('a script that throws fails the section', () => {
  const error = getResponseError({ status: 200, metadata: { postScriptError: 'boom' } });
  assert.equal(error, 'boom');
  assert.equal(isSectionFailed(section(200, { error })), true);
  assert.equal(getResponseError({ status: 200, metadata: {} }), null);
});
