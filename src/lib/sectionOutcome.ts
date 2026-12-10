import type { AssertionResult, StitchFileResult, StitchSectionResult } from './types';

/**
 * Decide whether a request section failed. Assertions determine the outcome
 * when present; HTTP status is the fallback when there are none.
 * @param section The completed request section.
 * @returns Whether the section failed.
 */
export function isSectionFailed(section: StitchSectionResult): boolean {
  if (section.error || section.assertions.failed > 0) return true;
  if (section.assertions.total > 0) return false;
  return section.status !== null && section.status >= 400;
}

/**
 * Check a file's stored outcome and its individual request sections.
 * @param file The completed file result.
 * @returns Whether the file should appear in failure reports and filters.
 */
export function isFileFailed(file: StitchFileResult): boolean {
  if (file.status === 'failed' || file.status === 'error') return true;
  return file.sections.some(isSectionFailed);
}

/** Plugins report results either as a bare array or as `{ results: [...] }`. */
function resultList(data: any): any[] {
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.results) ? data.results : [];
}

function asText(...values: any[]): string | undefined {
  const value = values.find((v) => v != null);
  if (value === undefined) return undefined;
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/**
 * Collect the assertion-block and script (`voiden.assert`) results of a response.
 * @param response The response returned by the request pipeline.
 * @returns The results with their totals.
 */
export function extractAssertionResults(response: any): StitchSectionResult['assertions'] {
  const results: AssertionResult[] = [];

  for (const r of resultList(response?.metadata?.assertionResults)) {
    // Results have nested assertion object: { assertion: { description, field, operator, expectedValue }, passed, actualValue, error }
    const assertion = r.assertion || {};
    results.push({
      description: assertion.description || r.description || '',
      passed: r.passed ?? false,
      operator: assertion.operator || r.operator,
      actual: asText(r.actualValue, r.actual),
      expected: asText(assertion.expectedValue, r.expected),
      error: r.error,
    });
  }

  for (const r of resultList(response?.metadata?.scriptAssertionResults)) {
    results.push({
      description: r.message || r.description || r.condition || '',
      passed: r.passed ?? r.status === 'passed',
      operator: r.operator,
      actual: asText(r.actualValue, r.actual),
      expected: asText(r.expectedValue, r.expected),
      error: r.error || (r.passed ? undefined : r.reason),
    });
  }

  const passed = results.filter((r) => r.passed).length;
  return { total: results.length, passed, failed: results.length - passed, results };
}

/**
 * The error that makes a request fail whatever its HTTP status: a transport
 * error, or a script that threw.
 * @param response The response returned by the request pipeline.
 * @returns The error text, or null when there is none.
 */
export function getResponseError(response: any): string | null {
  return response?.error || response?.metadata?.postScriptError || response?.metadata?.preScriptError || null;
}
