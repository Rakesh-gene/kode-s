import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { inventoryFromReport, knownTest, type FolderInventory } from '../../src/core/context/inventory';
import {
  buildProjectMap,
  extractAspNetEndpoints,
  extractCsSymbols,
  extractJsExports,
  extractPageRoutes,
  globToRegExp,
  listFiles,
} from '../../src/core/context/projectMap';
import { renderFolderContext } from '../../src/core/context/render';
import { extractDotnetTests, extractJsTests, extractRunnerIds, isTestFile } from '../../src/core/context/staticTests';
import { addFolder, createKodespace } from '../../src/core/kodespace';
import { claudeContextSizes } from '../../src/core/setupDiscovery';
import { inventoryProblems, parseSpec, taskFileProblems, validateSpec } from '../../src/core/spec';
import type { FolderSetup, Spec } from '../../src/core/types';
import { CHANGE, crit, tempDir, write } from './helpers';

const CONTROLLER = `
namespace src.Controllers;

[ApiController]
[Authorize]
[Route("api/auth")]
public sealed class AuthController(IUserRepository users) : ControllerBase
{
    [HttpGet("csrf")]
    [AllowAnonymous]
    public ActionResult<CsrfTokenResponse> Csrf() => Ok();

    [HttpPost("login")]
    [AllowAnonymous]
    public async Task<ActionResult<LoginResponse>> Login(LoginRequest request, CancellationToken ct)
    {
    }

    [HttpGet("session")]
    public ActionResult<SessionResponse> Session() => Ok();
}

[Route("api/[controller]")]
public class TodoController : ControllerBase
{
    [HttpDelete("{id:int}")]
    public async Task<IActionResult> Delete(int id) { }
}
`;

describe('project map extractors', () => {
  it('reads ASP.NET endpoints with class routes, [controller] tokens, auth and minimal APIs', () => {
    const eps = extractAspNetEndpoints('src/Controllers/AuthController.cs', CONTROLLER + '\napp.MapGet("/health", () => "ok");\n');
    expect(eps.map((e) => `${e.method} ${e.path} ${e.handler} ${e.auth ?? '-'}`)).toEqual([
      'GET /api/auth/csrf AuthController.Csrf anonymous',
      'POST /api/auth/login AuthController.Login anonymous',
      'GET /api/auth/session AuthController.Session required',
      'DELETE /api/todo/{id:int} TodoController.Delete -',
      'GET /health (minimal API) -',
    ]);
    expect(eps[1].line).toBe(15);
  });

  it('reads React Router routes and JS/TS exports with their parameters', () => {
    const app = `import { Route, Routes } from 'react-router-dom'\nexport default function App() {\n  return (<Routes>\n    <Route path="/" element={<RegistrationPage />} />\n    <Route path="/users" element={<UserManagementPage />} />\n    <Route path="*" element={<Navigate to="/" replace />} />\n  </Routes>)\n}\nconst routes = [{ path: '/login', element: <LoginPage /> }]\n`;
    expect(extractPageRoutes('src/App.jsx', app).map((r) => `${r.path} ${r.component} ${r.line}`)).toEqual(['/ RegistrationPage 4', '/users UserManagementPage 5', '* Navigate 6', '/login LoginPage 9']);
    const api = `export async function getUsers({ page, pageSize, search = '' }) {}\nexport const login = async ({ email, password }) => {}\nexport const API_BASE = '/api'\nexport { default as FormCard } from './FormCard.jsx'\nexport interface User { id: number }\nfunction App() {}\nexport default App\n`;
    expect(extractJsExports(api)).toEqual(["getUsers({ page, pageSize, search = '' })", 'login({ email, password })', 'API_BASE', 'type User', 'FormCard (from ./FormCard.jsx)', 'default App']);
  });

  it('reads public C# types, including records and interface members that span lines', () => {
    const cs = `public sealed record PaginationMetadata(\n    int Page,\n    int PageSize);\n\npublic interface ITodoRepository\n{\n    Task<TodoItem?> UpdateAsync(int ownerId, int id, string title,\n        bool isCompleted, CancellationToken cancellationToken);\n    Task<bool> DeleteAsync(int ownerId, int id, CancellationToken ct);\n}\ninternal class Hidden { }\npublic sealed class AppDbContext(DbContextOptions<AppDbContext> options) : DbContext(options) {}\n`;
    expect(extractCsSymbols(cs)).toEqual([
      'record PaginationMetadata ( int Page, int PageSize)',
      'interface ITodoRepository',
      '  Task<TodoItem?> UpdateAsync(int ownerId, int id, string title, bool isCompleted, CancellationToken cancellationToken)',
      '  Task<bool> DeleteAsync(int ownerId, int id, CancellationToken ct)',
      'class Hidden',
      'class AppDbContext : DbContext(options)',
    ]);
  });
});

describe('test IDs read from source', () => {
  it('xUnit uses the DisplayName, otherwise Namespace.Class.Method; NUnit and MSTest too', () => {
    const cs = `namespace src.Tests;\npublic sealed class AuthenticationTests\n{\n    [Fact(DisplayName = "auth-session-lifecycle")]\n    public async Task SessionLifecycle() { }\n\n    [Fact]\n    public async Task Register_rejects_short_password() { }\n\n    [Theory]\n    [InlineData(1)]\n    public void Pages(int n) { }\n}\npublic class Other { [TestMethod] public void Works() {} }\n`;
    expect(extractDotnetTests('tests/AuthenticationTests.cs', cs).map((t) => t.id)).toEqual([
      'auth-session-lifecycle',
      'src.Tests.AuthenticationTests.Register_rejects_short_password',
      'src.Tests.AuthenticationTests.Pages',
    ]);
  });

  it('Vitest/Jest/Playwright: describe titles and the test title joined with spaces; strings and comments are skipped', () => {
    const js = `import { test, expect } from '@playwright/test'\n// describe('commented', () => {})\ntest.describe('users page', () => {\n  test('filters by search text', async () => { const s = '{'; })\n  test.describe('editing', () => {\n    test('saves a user', async () => {})\n  })\n})\ntest('top level', () => {})\n`;
    const tests = extractJsTests('tests/users.spec.ts', js);
    expect(tests.map((t) => t.id)).toEqual(['users page filters by search text', 'users page editing saves a user', 'top level']);
    expect(tests[0].framework).toBe('playwright');
  });

  it("a custom runner's declared ids", () => {
    const runner = `const ids = [\n  'registration prevents invalid submissions',\n  "registration displays duplicate-email conflict",\n]\n`;
    expect(extractRunnerIds('tests/kode-registration.mjs', runner).map((t) => [t.id, t.line])).toEqual([
      ['registration prevents invalid submissions', 2],
      ['registration displays duplicate-email conflict', 3],
    ]);
    expect(isTestFile('tests/kode-registration.mjs')).toBe(true);
    expect(isTestFile('src/features/users/UserManagementPage.jsx')).toBe(false);
    expect(isTestFile('src/utils/math.test.ts')).toBe(true);
  });
});

describe('building and rendering a map', () => {
  async function sampleFolder(): Promise<string> {
    const dir = await tempDir('kodes-map-');
    await write(path.join(dir, 'package.json'), JSON.stringify({ name: 'web', scripts: { build: 'vite build', 'test:ui': 'node tests/run-ui.mjs' }, dependencies: { react: '^19.0.0' } }));
    await write(path.join(dir, 'src', 'App.jsx'), `export default function App() { return <Routes><Route path="/login" element={<LoginPage />} /></Routes> }\n`);
    await write(path.join(dir, 'src', 'api', 'authApi.js'), 'export async function login({ email, password }) {}\n');
    await write(path.join(dir, 'tests', 'kode-login.mjs'), "const ids = ['login signs in']\n");
    await write(path.join(dir, '.env'), 'API_KEY=secret');
    await write(path.join(dir, 'config', 'private.json'), '{}');
    await write(path.join(dir, 'node_modules', 'x', 'index.js'), 'export const x = 1');
    await write(path.join(dir, '.kode', 'validation', 'ui-proof.json'), '{}');
    await write(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(./config/private.json)', 'Bash(npm install:*)'] } }));
    return dir;
  }

  it('lists source files only: secrets, denied, dependency and tool folders are left out and counted', async () => {
    const dir = await sampleFolder();
    const { files, hidden } = await listFiles(dir);
    expect(files).toEqual(['package.json', 'src/App.jsx', 'src/api/authApi.js', 'tests/kode-login.mjs']);
    expect(hidden).toBeGreaterThanOrEqual(2); // .env and the denied file (node_modules/.kode are skipped while walking)
    expect(globToRegExp('src/appsettings.*.local.json').test('src/appsettings.Development.local.json')).toBe(true);
    expect(globToRegExp('secrets/**').test('secrets/a/b.txt')).toBe(true);
  });

  it('builds the map and renders it within a budget, cutting sections with a note', async () => {
    const dir = await sampleFolder();
    const map = await buildProjectMap(dir);
    expect(map.pages).toEqual([{ path: '/login', component: 'LoginPage', file: 'src/App.jsx', line: 1 }]);
    expect(map.symbols.find((s) => s.file === 'src/api/authApi.js')?.items).toEqual(['login({ email, password })']);
    expect(map.tests.map((t) => t.id)).toEqual(['login signs in']);
    expect(map.manifests[0]).toMatchObject({ kind: 'npm', name: 'web', scripts: { 'test:ui': 'node tests/run-ui.mjs' } });
    const inv: FolderInventory = { commands: {}, fromSource: map.tests };
    const full = renderFolderContext('web', map, inv, 8000);
    expect(full).toMatch(/UI routes:\n- \/login → LoginPage \(src\/App\.jsx:1\)/);
    expect(full).toMatch(/Read from test source \(approximate[^\n]*\n {2}login signs in \(tests\/kode-login\.mjs:1\)/);
    expect(full).toMatch(/src\/api\/: authApi\.js/);
    expect(full).not.toMatch(/API_KEY|\.env|private\.json|node_modules|ui-proof\.json/);
    const small = renderFolderContext('web', map, inv, 420);
    expect(small.length).toBeLessThanOrEqual(520);
    expect(small).toMatch(/Left out for size: Tests that exist today/);
  });
});

describe('test inventory and the spec check', () => {
  const ks = addFolder(addFolder(createKodespace('k', [], { model: 'm', effort: 'high' }), process.cwd(), 'api').kodespace, path.join(process.cwd(), 'test'), 'web').kodespace;
  const setups: Record<string, FolderSetup> = {
    api: { commands: { test: { run: ['dotnet', 'test'], report: 'reports/tests.trx', report_format: 'trx' } }, verify: [] },
    web: { commands: { ui: { run: ['npm', 'run', 'test:ui'], report: 'r.json', report_format: 'minimal' } }, verify: [] },
  };
  const trx = `<TestRun><Results><UnitTestResult testName="auth-session-lifecycle" outcome="Passed" /><UnitTestResult testName="src.Tests.UserTests.List_filters" outcome="Failed" /></Results></TestRun>`;
  const inv: FolderInventory = { commands: { test: inventoryFromReport('test', trx, 'trx', '2026-11-11T10:00:00Z', 'report') }, fromSource: [] };

  it('reads every test and its alternative names from a report', () => {
    expect(inv.commands.test).toMatchObject({ ids: ['auth-session-lifecycle', 'src.Tests.UserTests.List_filters'], passed: 1, failed: 1, source: 'report' });
    expect(knownTest(inv, 'test', 'List_filters')).toBe(true);
    expect(knownTest(inv, 'test', 'login-works')).toBe(false);
  });

  it('a proof in a folder no task changes must name a test that exists there today', () => {
    const spec: Spec = {
      ...CHANGE,
      title: 'Login page',
      criteria: [crit('C1', 'login works'), crit('C2', 'page shows')],
      tasks: [{ id: 'T1', folder: 'web', agent: 'coder', title: 'page', instructions: 'build it' }],
      proofs: [
        { criterion: 'C1', folder: 'api', command: 'test', kind: 'integration', tests: ['auth-session-lifecycle', 'login-works'] },
        { criterion: 'C2', folder: 'web', command: 'ui', kind: 'ui', tests: ['login page signs in'] },
      ],
    };
    const problems = inventoryProblems(spec, { api: inv, web: { commands: {}, fromSource: [] } });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/names the test "login-works", which folder "api" doesn't have today, and no task in "api" writes it/);
    // With a task in the folder, new tests are expected.
    expect(inventoryProblems({ ...spec, tasks: [...spec.tasks, { id: 'T2', folder: 'api', agent: 'coder', title: 't', instructions: 'tests' }] }, { api: inv })).toEqual([]);
    expect(validateSpec(spec, ks, setups)).toEqual([]);
  });

  it('task files: parsed from strings or objects, inside the folder, existing unless new', async () => {
    const parsed = parseSpec(
      JSON.stringify({
        title: 't',
        criteria: [{ id: 'C1', text: 'x' }],
        tasks: [{ id: 'T1', folder: 'api', agent: 'coder', title: 't', instructions: 'i', size: 'small', files: ['package.json', { path: 'src/new.ts', new: true, why: 'the page' }, { path: 'src\\missing.ts', lines: '1-20' }] }],
        proofs: [{ criterion: 'C1', folder: 'api', command: 'test', kind: 'integration', tests: ['a'] }],
      }),
    );
    expect(parsed.tasks[0]).toMatchObject({ size: 'small', files: [{ path: 'package.json' }, { path: 'src/new.ts', new: true, why: 'the page' }, { path: 'src/missing.ts', lines: '1-20' }] });
    const problems = await taskFileProblems(parsed, ks);
    expect(problems).toEqual([expect.stringMatching(/lists "src\/missing\.ts", which doesn't exist in folder "api"/)]);
    const outside = validateSpec({ ...parsed, tasks: [{ ...parsed.tasks[0], files: [{ path: '../other/x.ts' }] }] }, ks, setups).join('\n');
    expect(outside).toMatch(/not a path inside its folder/);
  });

  it("task files: CLAUDE.md, .claude/ and other folders' files are dropped instead of sent back to the planner", () => {
    const parsed = parseSpec(
      JSON.stringify({
        title: 't',
        criteria: [{ id: 'C1', text: 'x' }],
        tasks: [{ id: 'T1', folder: 'api', agent: 'coder', title: 't', instructions: 'i', files: ['CLAUDE.md', '.claude/skills/x/SKILL.md', '../web/src/api.js', '..\\web\\x.js', 'src/keep.ts'] }],
        proofs: [{ criterion: 'C1', folder: 'api', command: 'test', kind: 'integration', tests: ['a'] }],
      }),
    );
    expect(parsed.tasks[0].files).toEqual([{ path: 'src/keep.ts' }]);
    expect(validateSpec(parsed, ks, setups).join(' ')).not.toMatch(/not a path inside/);
  });
});

describe('context sizes of the folder configuration', () => {
  it('estimates CLAUDE.md and skills, and warns when they are large', async () => {
    const dir = await tempDir('kodes-size-');
    await write(path.join(dir, 'CLAUDE.md'), 'x'.repeat(8000));
    await write(path.join(dir, '.claude', 'skills', 'ui-proof', 'SKILL.md'), `---\nname: ui-proof\ndescription: How to prove the UI.\n---\n${'y'.repeat(400)}`);
    const sizes = await claudeContextSizes(dir);
    expect(sizes[0]).toMatchObject({ name: 'CLAUDE.md', alwaysTokens: 2000 });
    expect(sizes[0].warning).toMatch(/move details into skills/);
    expect(sizes[1]).toMatchObject({ name: 'skill: ui-proof', onUseTokens: 100 });
    expect(sizes[1].warning).toBeUndefined();
  });
});
