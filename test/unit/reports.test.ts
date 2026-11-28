import { describe, expect, it } from 'vitest';
import { checkRequiredIds, parseReport } from '../../src/core/reports';

const vitestJson = JSON.stringify({
  numTotalTests: 3,
  testResults: [
    {
      name: 'math.test.ts',
      assertionResults: [
        { ancestorTitles: ['multiply'], title: 'multiplies two numbers', fullName: 'multiply multiplies two numbers', status: 'passed' },
        { ancestorTitles: ['multiply'], title: 'handles zero', fullName: 'multiply handles zero', status: 'failed', failureMessages: ['expected 1 to be 0'] },
        { ancestorTitles: ['add'], title: 'handles zero', fullName: 'add handles zero', status: 'skipped' },
      ],
    },
  ],
});

const playwrightJson = JSON.stringify({
  config: {},
  suites: [
    {
      title: 'todo.spec.ts',
      file: 'todo.spec.ts',
      specs: [],
      suites: [
        {
          title: 'todo list',
          specs: [
            { title: 'shows new item', tests: [{ status: 'expected', projectName: 'chromium' }, { status: 'expected', projectName: 'firefox' }] },
            { title: 'deletes item', tests: [{ status: 'expected' }, { status: 'unexpected', results: [{ status: 'failed', error: { message: 'locator not found' } }] }] },
            { title: 'is skipped', tests: [{ status: 'skipped' }] },
          ],
        },
      ],
    },
  ],
});

const junit = `<?xml version="1.0"?>
<testsuites><testsuite name="s">
  <testcase classname="tests.test_api" name="test_create"/>
  <testcase classname="tests.test_api" name="test_delete"><failure message="boom &amp; bust">trace</failure></testcase>
  <testcase classname="tests.test_api" name="test_skip"><skipped/></testcase>
</testsuite></testsuites>`;

const trx = `<?xml version="1.0" encoding="utf-8"?>
<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010"><Results>
  <UnitTestResult testName="Shop.Tests.CartTests.AddsItem" outcome="Passed" />
  <UnitTestResult testName="Shop.Tests.CartTests.RemovesItem" outcome="Failed"><Output><ErrorInfo><Message>Expected 0</Message></ErrorInfo></Output></UnitTestResult>
  <UnitTestResult testName="Shop.Tests.CartTests.Later" outcome="NotExecuted" />
</Results></TestRun>`;

describe('report parsing', () => {
  it('reads Vitest/Jest JSON (integration tests)', () => {
    const r = parseReport(vitestJson);
    expect(r.format).toBe('jest');
    const checks = checkRequiredIds(r, ['multiply multiplies two numbers', 'multiply handles zero', 'add handles zero', 'nope', 'handles zero']);
    expect(checks.map((c) => c.status)).toEqual(['passed', 'failed', 'skipped', 'missing', 'duplicate']);
    expect(checks[1].message).toContain('expected 1 to be 0');
  });

  it('reads Playwright JSON (UI automation); a spec passes only if every browser passed', () => {
    const r = parseReport(playwrightJson);
    expect(r.format).toBe('playwright');
    const checks = checkRequiredIds(r, ['todo list shows new item', 'todo list › deletes item', 'todo list is skipped', 'shows new item']);
    expect(checks.map((c) => c.status)).toEqual(['passed', 'failed', 'skipped', 'passed']);
    expect(checks[1].message).toContain('locator not found');
  });

  it('reads JUnit XML', () => {
    const r = parseReport(junit);
    expect(r.format).toBe('junit');
    const checks = checkRequiredIds(r, ['tests.test_api.test_create', 'test_delete', 'test_skip']);
    expect(checks.map((c) => c.status)).toEqual(['passed', 'failed', 'skipped']);
    expect(checks[1].message).toBe('boom & bust');
  });

  it('reads TRX', () => {
    const r = parseReport(trx);
    expect(r.format).toBe('trx');
    const checks = checkRequiredIds(r, ['Shop.Tests.CartTests.AddsItem', 'RemovesItem', 'Later']);
    expect(checks.map((c) => c.status)).toEqual(['passed', 'failed', 'skipped']);
  });

  it('reads the minimal format and flags duplicate IDs', () => {
    const r = parseReport(JSON.stringify({ tests: [{ id: 'a', status: 'passed' }, { id: 'b', status: 'passed' }, { id: 'b', status: 'passed' }] }));
    expect(checkRequiredIds(r, ['a', 'b']).map((c) => c.status)).toEqual(['passed', 'duplicate']);
  });

  it('rejects unknown formats', () => {
    expect(() => parseReport('{"foo":1}')).toThrow(/Unknown report format/);
    expect(() => parseReport('not json')).toThrow();
  });
});
