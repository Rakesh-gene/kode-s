import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { FolderSetup, SetupCommand } from './types';
import { isSkippedDir } from './fingerprint';
import { exists } from './util';

/**
 * Suggests folder commands from project files. It only reads files: it never runs
 * project code, package managers or scripts.
 */
export interface SetupSuggestion {
  /** npm, bun, deno, dotnet, python, maven, gradle, go, cargo, ruby, php, cmake, make, swift, dart, flutter, elixir; several joined with +; or none. */
  kind: string;
  setup: FolderSetup;
  notes: string[];
}

export async function discoverSetup(folder: string): Promise<SetupSuggestion> {
  const entries = await safeReaddir(folder);
  const has = (name: string) => entries.some((e) => e.toLowerCase() === name.toLowerCase());
  const found: SetupSuggestion[] = [];
  // Order matters only for which ecosystem keeps the plain command names (build, test).
  if (has('package.json')) found.push(await discoverNode(folder, path.join(folder, 'package.json'), entries));
  else if (has('deno.json') || has('deno.jsonc')) found.push(discoverDeno());
  const sln = entries.find((e) => /\.slnx?$/i.test(e));
  const csproj = entries.find((e) => /\.(cs|fs|vb)proj$/i.test(e));
  if (sln || csproj) found.push(discoverDotnet(sln ?? csproj!));
  if (['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile'].some(has)) found.push(await discoverPython(folder, entries));
  if (has('pom.xml')) found.push(await discoverMaven(folder, entries));
  else if (['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some(has)) found.push(await discoverGradle(folder, entries));
  if (has('go.mod')) found.push(discoverGo());
  if (has('Cargo.toml')) found.push(await discoverCargo(folder));
  if (has('Gemfile')) found.push(await discoverRuby(folder, entries));
  if (has('composer.json')) found.push(await discoverPhp(folder));
  if (has('CMakeLists.txt')) found.push(discoverCmake(folder));
  else if (has('Makefile') || has('makefile') || has('GNUmakefile')) found.push(await discoverMake(folder, entries));
  if (has('Package.swift')) found.push(discoverSwift());
  if (has('pubspec.yaml')) found.push(await discoverDart(folder));
  if (has('mix.exs')) found.push(await discoverElixir(folder));

  if (found.length === 0) {
    const nested = await nestedProjects(folder);
    return {
      kind: 'none',
      setup: { commands: {}, verify: [] },
      notes: nested.length
        ? [`No project file at the top of this folder. These subfolders have one: ${nested.map((n) => `${n.dir} (${n.kind})`).join(', ')}. Add each as its own kodespace folder so Kode-S can suggest its commands, or add commands here by hand (a command runs in this folder, so use paths into the subfolder).`]
        : ['No known project file was found. Add commands by hand: at least one test command that writes a report (JUnit XML works for most languages).'],
    };
  }
  const merged = mergeSuggestions(found);
  if (!Object.values(merged.setup.commands).some((c) => c.report)) {
    merged.notes.push('At least one test command must write a report for Kode-S to prove features here, because proof is read from reports, not console text.');
  }
  return merged;
}

/** Combines the suggestions of a folder that uses several ecosystems (for example Django with an npm frontend). */
export function mergeSuggestions(found: SetupSuggestion[]): SetupSuggestion {
  if (found.length === 1) return found[0];
  const commands: Record<string, SetupCommand> = {};
  const verify: string[] = [];
  const notes: string[] = [];
  let dependencies: FolderSetup['dependencies'];
  for (const s of found) {
    const rename = new Map<string, string>();
    for (const [name, cmd] of Object.entries(s.setup.commands)) {
      let n = name in commands ? `${s.kind}-${name}` : name;
      for (let k = 2; n in commands; k++) n = `${s.kind}-${name}-${k}`;
      rename.set(name, n);
      commands[n] = cmd;
    }
    verify.push(...s.setup.verify.map((v) => rename.get(v) ?? v));
    if (!dependencies && s.setup.dependencies) dependencies = { check: rename.get(s.setup.dependencies.check)!, install: rename.get(s.setup.dependencies.install)! };
    else if (s.setup.dependencies) notes.push(`${s.kind}: run "${rename.get(s.setup.dependencies.install)}" once yourself if its packages are missing (Kode-S checks one dependency pair per folder).`);
    notes.push(...s.notes.map((n) => `${s.kind}: ${n}`));
  }
  return { kind: found.map((s) => s.kind).join('+'), setup: { commands, ...(dependencies ? { dependencies } : {}), verify }, notes };
}

const PROJECT_MARKERS: [RegExp, string][] = [
  [/^package\.json$/i, 'npm'],
  [/\.(slnx?|csproj|fsproj|vbproj)$/i, 'dotnet'],
  [/^(pyproject\.toml|requirements\.txt|setup\.py|pipfile)$/i, 'python'],
  [/^pom\.xml$/i, 'maven'],
  [/^(build|settings)\.gradle(\.kts)?$/i, 'gradle'],
  [/^go\.mod$/i, 'go'],
  [/^cargo\.toml$/i, 'cargo'],
  [/^gemfile$/i, 'ruby'],
  [/^composer\.json$/i, 'php'],
  [/^cmakelists\.txt$/i, 'cmake'],
  [/^package\.swift$/i, 'swift'],
  [/^pubspec\.yaml$/i, 'dart'],
  [/^mix\.exs$/i, 'elixir'],
  [/^deno\.jsonc?$/i, 'deno'],
];

/** Subfolders (two levels deep) with a project file of their own. */
export async function nestedProjects(folder: string): Promise<{ dir: string; kind: string }[]> {
  const out: { dir: string; kind: string }[] = [];
  const visit = async (rel: string, depth: number) => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(path.join(folder, rel), { withFileTypes: true });
    } catch {
      return;
    }
    if (rel) {
      const kinds = [...new Set(entries.filter((e) => e.isFile()).flatMap((e) => PROJECT_MARKERS.filter(([re]) => re.test(e.name)).map(([, k]) => k)))];
      if (kinds.length) {
        out.push({ dir: rel, kind: kinds.join('+') });
        return;
      }
    }
    if (depth >= 2) return;
    for (const e of entries) if (e.isDirectory() && !isSkippedDir(e.name)) await visit(rel ? `${rel}/${e.name}` : e.name, depth + 1);
  };
  await visit('', 0);
  return out.slice(0, 12);
}

async function readText(file: string): Promise<string> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return '';
  }
}

/** node:test's own command line, rebuilt with the JUnit reporter when the script is a plain `node --test …`. */
function nodeTestCommand(script: string): string[] | undefined {
  if (/[&|;<>]/.test(script)) return undefined;
  const parts = script.trim().split(/\s+/);
  if (parts[0] !== 'node' || !parts.includes('--test')) return undefined;
  const rest = parts.slice(1).filter((p) => !/^--test-reporter/.test(p));
  const opts = rest.filter((p) => p.startsWith('-'));
  const files = rest.filter((p) => !p.startsWith('-'));
  return ['node', ...opts, '--test-reporter=junit', '--test-reporter-destination=reports/tests.xml', ...files];
}

async function discoverNode(folder: string, pkgPath: string, entries: string[]): Promise<SetupSuggestion> {
  const notes: string[] = [];
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  try {
    pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
  } catch {
    notes.push('package.json could not be parsed.');
  }
  const scripts = pkg.scripts ?? {};
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };

  let pm: 'npm' | 'pnpm' | 'yarn' | 'bun' = 'npm';
  if (entries.includes('pnpm-lock.yaml')) pm = 'pnpm';
  else if (entries.includes('yarn.lock')) pm = 'yarn';
  else if (entries.includes('bun.lockb') || entries.includes('bun.lock')) pm = 'bun';
  const hasLock = pm !== 'npm' || entries.includes('package-lock.json');

  const commands: Record<string, SetupCommand> = {};
  commands.install = { run: pm === 'npm' ? ['npm', hasLock ? 'ci' : 'install'] : [pm, 'install'], timeout_seconds: 600 };
  commands['deps-ok'] = { run: pm === 'yarn' ? ['yarn', 'check', '--verify-tree'] : pm === 'bun' ? ['bun', 'pm', 'ls'] : [pm, 'ls', '--depth=0'], timeout_seconds: 120 };

  const verify: string[] = [];
  const runScript = (name: string, extra: string[] = []): string[] =>
    pm === 'npm' ? ['npm', 'run', name, ...(extra.length ? ['--', ...extra] : [])] : [pm, 'run', name, ...extra];

  if (scripts.build) {
    commands.build = { run: runScript('build'), timeout_seconds: 600 };
    verify.push('build');
  }
  if (scripts.typecheck) {
    commands.typecheck = { run: runScript('typecheck'), timeout_seconds: 600 };
    verify.push('typecheck');
  }

  // Integration / unit tests with a machine-readable report.
  const testScript = scripts.test && !/no test specified/.test(scripts.test) ? scripts.test : undefined;
  if (testScript) {
    const isVitest = 'vitest' in deps || /\bvitest\b/.test(testScript);
    const isJest = 'jest' in deps || /\bjest\b/.test(testScript);
    const isMocha = 'mocha' in deps || /\bmocha\b/.test(testScript);
    const nodeTest = nodeTestCommand(testScript);
    if (isVitest) {
      commands.test = { run: runScript('test', ['--reporter=json', '--outputFile=reports/tests.json']), report: 'reports/tests.json', report_format: 'jest', timeout_seconds: 900 };
    } else if (isJest) {
      commands.test = { run: runScript('test', ['--json', '--outputFile=reports/tests.json']), report: 'reports/tests.json', report_format: 'jest', timeout_seconds: 900 };
    } else if (isMocha) {
      commands.test = { run: runScript('test', ['--reporter', 'json', '--reporter-option', 'output=reports/tests.json']), report: 'reports/tests.json', report_format: 'mocha', timeout_seconds: 900 };
      notes.push("Mocha writes its JSON report to a file from version 9.2; with an older Mocha, change the test command's reporter.");
    } else if (/^\s*bun\s+test\b/.test(testScript)) {
      commands.test = { run: ['bun', 'test', '--reporter=junit', '--reporter-outfile=reports/tests.xml'], report: 'reports/tests.xml', report_format: 'junit', timeout_seconds: 900 };
    } else if (nodeTest) {
      commands.test = { run: nodeTest, report: 'reports/tests.xml', report_format: 'junit', timeout_seconds: 900 };
      notes.push('The node:test runner writes a JUnit report (Node 20 or later).');
    } else {
      commands.test = { run: runScript('test'), timeout_seconds: 900 };
      notes.push('The test script uses a runner Kode-S does not know, so no report is configured. Add the runner\'s JUnit or JSON reporter to the test command so tests can count as proof.');
    }
    verify.push('test');
  }

  // UI automation: Playwright's JSON reporter, or Cypress through its JUnit reporter.
  if ('@playwright/test' in deps || 'playwright' in deps) {
    const script = ['test:e2e', 'e2e', 'test:ui', 'playwright'].find((s) => scripts[s]);
    commands.e2e = {
      run: script ? runScript(script, ['--reporter=json']) : ['npx', 'playwright', 'test', '--reporter=json'],
      report: 'reports/e2e.json',
      report_format: 'playwright',
      env: { PLAYWRIGHT_JSON_OUTPUT_NAME: 'reports/e2e.json' },
      timeout_seconds: 1800,
    };
    notes.push('Playwright was found: the e2e command can prove criteria with UI automation.');
  } else if ('cypress' in deps) {
    commands.e2e = {
      run: ['npx', 'cypress', 'run', '--reporter', 'junit', '--reporter-options', 'mochaFile=reports/cypress/results-[hash].xml'],
      report: 'reports/cypress',
      report_format: 'junit',
      timeout_seconds: 1800,
    };
    notes.push('Cypress was found: the e2e command can prove criteria with UI automation (one JUnit file per spec, read as a folder).');
  }

  return { kind: pm === 'bun' ? 'bun' : 'npm', setup: { commands, dependencies: { check: 'deps-ok', install: 'install' }, verify }, notes };
}

function discoverDeno(): SetupSuggestion {
  return {
    kind: 'deno',
    setup: {
      commands: {
        check: { run: ['deno', 'check', '.'], timeout_seconds: 600 },
        test: { run: ['deno', 'test', '-A', '--junit-path=reports/tests.xml'], report: 'reports/tests.xml', report_format: 'junit', timeout_seconds: 900 },
      },
      verify: ['check', 'test'],
    },
    notes: ['deno test runs with all permissions (-A); narrow them in the command if the project defines its own.'],
  };
}

function discoverDotnet(projectFile: string): SetupSuggestion {
  return {
    kind: 'dotnet',
    setup: {
      commands: {
        restore: { run: ['dotnet', 'restore', projectFile], timeout_seconds: 600 },
        build: { run: ['dotnet', 'build', projectFile, '--no-restore'], timeout_seconds: 900 },
        test: {
          run: ['dotnet', 'test', projectFile, '--no-build', '--logger', 'trx;LogFileName=tests.trx', '--results-directory', 'reports'],
          report: 'reports/tests.trx',
          report_format: 'trx',
          timeout_seconds: 1800,
        },
      },
      dependencies: { check: 'restore', install: 'restore' },
      verify: ['build', 'test'],
    },
    notes: ['UI automation for .NET apps can use Playwright for .NET; its TRX results count as proof too.'],
  };
}

async function discoverPython(folder: string, entries: string[]): Promise<SetupSuggestion> {
  const pyproject = await readText(path.join(folder, 'pyproject.toml'));
  const reqs = await readText(path.join(folder, 'requirements.txt'));
  const all = `${pyproject}\n${reqs}\n${await readText(path.join(folder, 'requirements-dev.txt'))}\n${await readText(path.join(folder, 'Pipfile'))}`;
  const uv = entries.includes('uv.lock');
  const poetry = /\[tool\.poetry\]/.test(pyproject);
  const pipenv = entries.includes('Pipfile');
  const prefix = uv ? ['uv', 'run'] : poetry ? ['poetry', 'run'] : pipenv ? ['pipenv', 'run'] : ['python', '-m'];
  const install = uv
    ? ['uv', 'sync']
    : poetry
      ? ['poetry', 'install']
      : pipenv
        ? ['pipenv', 'install', '--dev']
        : pyproject || entries.includes('setup.py')
          ? ['python', '-m', 'pip', 'install', '-e', '.']
          : ['python', '-m', 'pip', 'install', '-r', 'requirements.txt'];
  const commands: Record<string, SetupCommand> = {
    install: { run: install, timeout_seconds: 900 },
    'deps-ok': { run: uv ? ['uv', 'sync', '--check'] : poetry ? ['poetry', 'check', '--lock'] : ['python', '-m', 'pip', 'check'], timeout_seconds: 120 },
    test: { run: [...prefix, 'pytest', '--junitxml=reports/tests.xml', '-o', 'junit_family=xunit2'], report: 'reports/tests.xml', report_format: 'junit', timeout_seconds: 1800 },
  };
  const notes: string[] = [];
  if (!/\bpytest\b/i.test(all)) notes.push('pytest is not listed in the project files; install it (it also runs unittest tests) or the test command fails.');
  if (/playwright/i.test(all)) notes.push('pytest-playwright was found: UI automation tests report through the same JUnit file.');
  if (entries.includes('manage.py') && !/pytest-django/i.test(all)) notes.push('Django was found: pytest needs pytest-django to run Django tests.');
  return { kind: 'python', setup: { commands, dependencies: { check: 'deps-ok', install: 'install' }, verify: ['test'] }, notes };
}

async function discoverMaven(folder: string, entries: string[]): Promise<SetupSuggestion> {
  const pom = await readText(path.join(folder, 'pom.xml'));
  const mvn = entries.includes('mvnw') || entries.includes('mvnw.cmd') ? './mvnw' : 'mvn';
  const modules = [...pom.matchAll(/<module>([^<]+)<\/module>/g)].map((m) => m[1].trim());
  const commands: Record<string, SetupCommand> = {
    resolve: { run: [mvn, '-B', '-q', 'dependency:resolve'], timeout_seconds: 900 },
    build: { run: [mvn, '-B', '-q', 'test-compile'], timeout_seconds: 1200 },
  };
  const verify = ['build'];
  const notes: string[] = [];
  if (modules.length === 0) {
    commands.test = { run: [mvn, '-B', 'test'], report: 'target/surefire-reports', report_format: 'junit', timeout_seconds: 1800 };
    verify.push('test');
  } else {
    // Each module writes its own reports, so each module gets its own proof command.
    for (const m of modules) {
      const name = `test-${m.replace(/[^\w-]+/g, '-')}`;
      commands[name] = { run: [mvn, '-B', 'test', '-pl', m, '-am', '-Dsurefire.failIfNoSpecifiedTests=false'], report: `${m}/target/surefire-reports`, report_format: 'junit', timeout_seconds: 1800 };
      verify.push(name);
    }
    notes.push(`Multi-module build: one test command per module (${modules.join(', ')}). Remove the ones a feature never needs.`);
  }
  notes.push('Integration tests run by the failsafe plugin (mvn verify) report to target/failsafe-reports; add that as another command if criteria need them.');
  return { kind: 'maven', setup: { commands, dependencies: { check: 'resolve', install: 'resolve' }, verify }, notes };
}

async function discoverGradle(folder: string, entries: string[]): Promise<SetupSuggestion> {
  const settings = (await readText(path.join(folder, 'settings.gradle'))) || (await readText(path.join(folder, 'settings.gradle.kts')));
  const gradle = entries.includes('gradlew') || entries.includes('gradlew.bat') ? './gradlew' : 'gradle';
  const projects = [...settings.matchAll(/include\s*\(?([^)\n]+)\)?/g)].flatMap((m) => [...m[1].matchAll(/["']:?([^"']+)["']/g)].map((x) => x[1]));
  const android = /com\.android\.(application|library)/.test(`${await readText(path.join(folder, 'build.gradle'))}${await readText(path.join(folder, 'build.gradle.kts'))}${settings}`);
  const commands: Record<string, SetupCommand> = { build: { run: [gradle, 'assemble', '--console=plain'], timeout_seconds: 1800 } };
  const verify = ['build'];
  const notes: string[] = [];
  const task = android ? 'testDebugUnitTest' : 'test';
  const reportDir = android ? 'build/test-results/testDebugUnitTest' : 'build/test-results/test';
  if (projects.length === 0) {
    commands.test = { run: [gradle, task, '--console=plain'], report: reportDir, report_format: 'junit', timeout_seconds: 1800 };
    verify.push('test');
  } else {
    for (const p of projects) {
      const name = `test-${p.replace(/[:/]+/g, '-').replace(/^-/, '')}`;
      commands[name] = { run: [gradle, `:${p.replace(/\//g, ':')}:${task}`, '--console=plain'], report: `${p.replace(/:/g, '/')}/${reportDir}`, report_format: 'junit', timeout_seconds: 1800 };
      verify.push(name);
    }
    notes.push(`Multi-project build: one test command per project (${projects.join(', ')}). Remove the ones a feature never needs.`);
  }
  if (android) notes.push('Android: unit tests run on the JVM (testDebugUnitTest). Instrumented UI tests need a device or emulator and report under build/outputs/androidTest-results; add them as a command if criteria need them.');
  return { kind: 'gradle', setup: { commands, verify }, notes };
}

function discoverGo(): SetupSuggestion {
  return {
    kind: 'go',
    setup: {
      commands: {
        download: { run: ['go', 'mod', 'download'], timeout_seconds: 600 },
        'deps-ok': { run: ['go', 'mod', 'verify'], timeout_seconds: 120 },
        build: { run: ['go', 'build', './...'], timeout_seconds: 600 },
        vet: { run: ['go', 'vet', './...'], timeout_seconds: 600 },
        test: { run: ['go', 'run', 'gotest.tools/gotestsum@v1.12.3', '--junitfile', 'reports/tests.xml', '--', './...'], report: 'reports/tests.xml', report_format: 'junit', timeout_seconds: 1800 },
      },
      dependencies: { check: 'deps-ok', install: 'download' },
      verify: ['build', 'test'],
    },
    notes: ['go test writes no report file, so the test command runs it through gotestsum (downloaded by go run on first use) to write JUnit XML.'],
  };
}

async function discoverCargo(folder: string): Promise<SetupSuggestion> {
  const commands: Record<string, SetupCommand> = {
    fetch: { run: ['cargo', 'fetch'], timeout_seconds: 600 },
    build: { run: ['cargo', 'build', '--all-targets'], timeout_seconds: 1800 },
  };
  const notes: string[] = [];
  const nextest = await readText(path.join(folder, '.config', 'nextest.toml'));
  const junit = /\[profile\.([\w-]+)\.junit\][^[]*?path\s*=\s*"([^"]+)"/.exec(nextest);
  if (junit) {
    commands.test = { run: ['cargo', 'nextest', 'run', '--profile', junit[1]], report: `target/nextest/${junit[1]}/${junit[2]}`, report_format: 'junit', timeout_seconds: 1800 };
  } else {
    commands.test = { run: ['cargo', 'test'], timeout_seconds: 1800 };
    notes.push('cargo test writes no report file. Install cargo-nextest and add to .config/nextest.toml:\n[profile.default.junit]\npath = "junit.xml"\nthen use the command cargo nextest run with the report target/nextest/default/junit.xml.');
  }
  return { kind: 'cargo', setup: { commands, dependencies: { check: 'fetch', install: 'fetch' }, verify: ['build', 'test'] }, notes };
}

async function discoverRuby(folder: string, entries: string[]): Promise<SetupSuggestion> {
  const gemfile = `${await readText(path.join(folder, 'Gemfile'))}\n${await readText(path.join(folder, 'Gemfile.lock'))}`;
  const commands: Record<string, SetupCommand> = {
    install: { run: ['bundle', 'install'], timeout_seconds: 900 },
    'deps-ok': { run: ['bundle', 'check'], timeout_seconds: 120 },
  };
  const verify: string[] = [];
  const notes: string[] = [];
  const rails = /^\s*gem\s+['"]rails['"]/m.test(gemfile);
  if (/\brspec\b/.test(gemfile) || entries.includes('spec')) {
    commands.test = { run: ['bundle', 'exec', 'rspec', '--format', 'progress', '--format', 'json', '--out', 'reports/rspec.json'], report: 'reports/rspec.json', report_format: 'rspec', timeout_seconds: 1800 };
    verify.push('test');
    if (/capybara/.test(gemfile)) notes.push('Capybara was found: system and feature specs prove UI criteria through the same RSpec report.');
  } else if (entries.includes('test')) {
    if (/minitest-reporters/.test(gemfile)) {
      commands.test = { run: rails ? ['bin/rails', 'test'] : ['bundle', 'exec', 'rake', 'test'], report: 'test/reports', report_format: 'junit', timeout_seconds: 1800 };
      notes.push('Minitest writes JUnit files to test/reports when minitest-reporters uses Minitest::Reporters::JUnitReporter.');
    } else {
      commands.test = { run: rails ? ['bin/rails', 'test'] : ['bundle', 'exec', 'rake', 'test'], timeout_seconds: 1800 };
      notes.push('Minitest writes no report by default. Add minitest-reporters with Minitest::Reporters::JUnitReporter (writes test/reports) so tests count as proof.');
    }
    verify.push('test');
  }
  return { kind: 'ruby', setup: { commands, dependencies: { check: 'deps-ok', install: 'install' }, verify }, notes };
}

async function discoverPhp(folder: string): Promise<SetupSuggestion> {
  const composer = await readText(path.join(folder, 'composer.json'));
  const commands: Record<string, SetupCommand> = {
    install: { run: ['composer', 'install', '--no-interaction'], timeout_seconds: 900 },
    'deps-ok': { run: ['composer', 'check-platform-reqs'], timeout_seconds: 120 },
  };
  const verify: string[] = [];
  const notes: string[] = [];
  if (/pestphp\/pest/.test(composer)) {
    commands.test = { run: ['vendor/bin/pest', '--log-junit', 'reports/tests.xml'], report: 'reports/tests.xml', report_format: 'junit', timeout_seconds: 1800 };
    verify.push('test');
  } else if (/phpunit\/phpunit/.test(composer)) {
    commands.test = { run: ['vendor/bin/phpunit', '--log-junit', 'reports/tests.xml'], report: 'reports/tests.xml', report_format: 'junit', timeout_seconds: 1800 };
    verify.push('test');
  } else notes.push('No PHPUnit or Pest was found in composer.json. Add one so tests can write a JUnit report.');
  if (/laravel\/dusk/.test(composer)) notes.push('Laravel Dusk was found: php artisan dusk --log-junit reports/dusk.xml proves UI criteria.');
  return { kind: 'php', setup: { commands, dependencies: { check: 'deps-ok', install: 'install' }, verify }, notes };
}

function discoverCmake(folder: string): SetupSuggestion {
  // CTest's documentation does not say what a relative --output-junit path is relative to,
  // so the report path is absolute.
  const junit = path.join(path.resolve(folder), 'reports', 'tests.xml');
  return {
    kind: 'cmake',
    setup: {
      commands: {
        configure: { run: ['cmake', '-S', '.', '-B', 'build'], timeout_seconds: 900 },
        build: { run: ['cmake', '--build', 'build'], timeout_seconds: 1800 },
        test: { run: ['ctest', '--test-dir', 'build', '--output-on-failure', '--output-junit', junit], report: 'reports/tests.xml', report_format: 'junit', timeout_seconds: 1800 },
      },
      dependencies: { check: 'configure', install: 'configure' },
      verify: ['build', 'test'],
    },
    notes: ['CTest 3.21 or later writes the JUnit report. Each CTest test (often a whole test executable) is one test ID; GoogleTest suites registered with gtest_discover_tests appear per test.'],
  };
}

async function discoverMake(folder: string, entries: string[]): Promise<SetupSuggestion> {
  const name = ['Makefile', 'makefile', 'GNUmakefile'].find((n) => entries.includes(n))!;
  const text = await readText(path.join(folder, name));
  const commands: Record<string, SetupCommand> = { build: { run: ['make'], timeout_seconds: 1800 } };
  const verify = ['build'];
  if (/^test\s*:/m.test(text)) {
    commands.test = { run: ['make', 'test'], timeout_seconds: 1800 };
    verify.push('test');
  }
  return { kind: 'make', setup: { commands, verify }, notes: ['make has no standard test report. Point the test command at a runner that writes JUnit XML and set its report path.'] };
}

function discoverSwift(): SetupSuggestion {
  return {
    kind: 'swift',
    setup: {
      commands: {
        resolve: { run: ['swift', 'package', 'resolve'], timeout_seconds: 900 },
        build: { run: ['swift', 'build', '--build-tests'], timeout_seconds: 1800 },
        test: { run: ['swift', 'test', '--xunit-output', 'reports/tests.xml'], report: 'reports/tests.xml', report_format: 'junit', timeout_seconds: 1800 },
      },
      dependencies: { check: 'resolve', install: 'resolve' },
      verify: ['build', 'test'],
    },
    notes: [],
  };
}

async function discoverDart(folder: string): Promise<SetupSuggestion> {
  const pubspec = await readText(path.join(folder, 'pubspec.yaml'));
  const flutter = /sdk:\s*flutter/.test(pubspec);
  const tool = flutter ? 'flutter' : 'dart';
  return {
    kind: flutter ? 'flutter' : 'dart',
    setup: {
      commands: {
        'pub-get': { run: [tool, 'pub', 'get'], timeout_seconds: 900 },
        analyze: { run: [tool, 'analyze'], timeout_seconds: 900 },
        test: { run: [tool, 'test', '--file-reporter', 'json:reports/tests.json'], report: 'reports/tests.json', report_format: 'dart', timeout_seconds: 1800 },
      },
      dependencies: { check: 'pub-get', install: 'pub-get' },
      verify: ['analyze', 'test'],
    },
    notes: flutter ? ['Flutter widget tests prove UI criteria through the same report; integration_test on a device needs its own command.'] : [],
  };
}

async function discoverElixir(folder: string): Promise<SetupSuggestion> {
  const mix = await readText(path.join(folder, 'mix.exs'));
  const notes: string[] = [];
  const test: SetupCommand = /junit_formatter/.test(mix)
    ? { run: ['mix', 'test'], report: '_build/test/lib', report_format: 'junit', timeout_seconds: 1800 }
    : { run: ['mix', 'test'], timeout_seconds: 1800 };
  if (!test.report) notes.push('mix test writes no report by default. Add junit_formatter (ExUnit.configure formatters: [JUnitFormatter]) so tests count as proof.');
  else notes.push('junit_formatter writes its report under _build/test/lib/<app>/; set the exact path if the project configures another one.');
  return {
    kind: 'elixir',
    setup: {
      commands: {
        'deps-get': { run: ['mix', 'deps.get'], timeout_seconds: 900 },
        compile: { run: ['mix', 'compile', '--warnings-as-errors'], timeout_seconds: 1200 },
        test,
      },
      dependencies: { check: 'deps-get', install: 'deps-get' },
      verify: ['compile', 'test'],
    },
    notes,
  };
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

// ---- The folder's own Claude configuration ----

/** A skill or subagent the folder defines: the name Claude knows it by and what it is for. */
export interface ClaudeHelper {
  name: string;
  description: string;
}

export interface ClaudeConfig {
  hasConfig: boolean;
  claudeMd: boolean;
  settings: boolean;
  skills: string[];
  commands: string[];
  subagents: string[];
  /** The skills with their descriptions (from SKILL.md front matter). */
  skillInfo: ClaudeHelper[];
  /** The subagents by the name Claude uses (front matter `name`, else the file name), with their descriptions. */
  subagentInfo: ClaudeHelper[];
}

/** `name` and `description` from a Markdown file's YAML front matter (single-line values). */
async function frontMatter(file: string): Promise<{ name?: string; description?: string }> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return {};
  }
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const field = (k: string) => {
    const v = new RegExp(`^${k}:[ \\t]*(.*)$`, 'm').exec(front)?.[1]?.trim();
    return v ? v.replace(/^(['"])(.*)\1$/, '$2').trim() || undefined : undefined;
  };
  return { name: field('name'), description: field('description') };
}

/** Reads (never runs) what Claude would load from this folder: CLAUDE.md, .claude settings, skills, commands, subagents. */
export async function discoverClaudeConfig(folder: string): Promise<ClaudeConfig> {
  const claudeDir = path.join(folder, '.claude');
  const claudeMd =
    (await exists(path.join(folder, 'CLAUDE.md'))) || (await exists(path.join(folder, 'CLAUDE.local.md'))) || (await exists(path.join(claudeDir, 'CLAUDE.md')));
  const settings = (await exists(path.join(claudeDir, 'settings.json'))) || (await exists(path.join(claudeDir, 'settings.local.json')));

  const skills: string[] = [];
  for (const entry of await safeReaddir(path.join(claudeDir, 'skills'))) {
    if (await exists(path.join(claudeDir, 'skills', entry, 'SKILL.md'))) skills.push(entry);
  }
  skills.sort();
  const skillInfo: ClaudeHelper[] = [];
  for (const s of skills) {
    const fm = await frontMatter(path.join(claudeDir, 'skills', s, 'SKILL.md'));
    skillInfo.push({ name: fm.name ?? s, description: fm.description ?? '' });
  }
  const commands = (await listMarkdown(path.join(claudeDir, 'commands'))).map((c) => `/${c}`);
  const subagents = await listMarkdown(path.join(claudeDir, 'agents'));
  const subagentInfo: ClaudeHelper[] = [];
  for (const a of subagents) {
    const fm = await frontMatter(path.join(claudeDir, 'agents', ...a.split(':')) + '.md');
    subagentInfo.push({ name: fm.name ?? a.split(':').pop()!, description: fm.description ?? '' });
  }
  const hasConfig = claudeMd || settings || (await exists(claudeDir));
  return { hasConfig, claudeMd, settings, skills, commands, subagents, skillInfo, subagentInfo };
}

export interface ContextSizeItem {
  name: string;
  /** Estimated tokens loaded every time (CLAUDE.md; a skill's name and description). */
  alwaysTokens: number;
  /** Estimated tokens loaded when used (a skill's body). */
  onUseTokens: number;
  warning?: string;
}

/** Above these, the setup panel suggests trimming. */
export const CONTEXT_LIMITS = { claudeMdTokens: 1500, skillDescriptionTokens: 80, skillBodyTokens: 1500 };

const estTokens = (s: string) => Math.ceil(s.length / 4);

/** How much of the context window the folder's CLAUDE.md and skills take (an estimate of ~4 characters per token). */
export async function claudeContextSizes(folder: string): Promise<ContextSizeItem[]> {
  const out: ContextSizeItem[] = [];
  for (const name of ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md']) {
    try {
      const t = await fs.readFile(path.join(folder, name), 'utf8');
      const tokens = estTokens(t);
      out.push({ name, alwaysTokens: tokens, onUseTokens: 0, ...(tokens > CONTEXT_LIMITS.claudeMdTokens ? { warning: `Loaded into every run. Above ~${CONTEXT_LIMITS.claudeMdTokens} tokens: move details into skills, which load only when used.` } : {}) });
    } catch {
      /* not present */
    }
  }
  const skillsDir = path.join(folder, '.claude', 'skills');
  for (const entry of (await safeReaddir(skillsDir)).sort()) {
    let text: string;
    try {
      text = await fs.readFile(path.join(skillsDir, entry, 'SKILL.md'), 'utf8');
    } catch {
      continue;
    }
    const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
    const front = fm?.[1] ?? '';
    const body = fm ? text.slice(fm[0].length) : text;
    const description = /^description:\s*(.*)$/m.exec(front)?.[1] ?? '';
    const always = estTokens(`${entry} ${description}`);
    const onUse = estTokens(body);
    const warnings = [
      always > CONTEXT_LIMITS.skillDescriptionTokens ? 'its description is loaded into every run; keep it to one or two sentences' : '',
      onUse > CONTEXT_LIMITS.skillBodyTokens ? `its body is ~${onUse} tokens when used; split reference material into separate files the skill links to` : '',
    ].filter(Boolean);
    out.push({ name: `skill: ${entry}`, alwaysTokens: always, onUseTokens: onUse, ...(warnings.length ? { warning: warnings.join('; ') } : {}) });
  }
  return out;
}

async function listMarkdown(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory()) out.push(...(await listMarkdown(path.join(dir, e.name), `${prefix}${e.name}:`)));
    else if (e.name.endsWith('.md')) out.push(prefix + e.name.slice(0, -3));
  }
  return out.sort();
}

/** ✓ ready / ⚠ no test report / ✗ not set up */
export function setupState(setup: FolderSetup | undefined): 'ready' | 'no-report' | 'not-set-up' {
  if (!setup || Object.keys(setup.commands).length === 0) return 'not-set-up';
  return Object.values(setup.commands).some((c) => c.report) ? 'ready' : 'no-report';
}

/** Problems that block saving a setup. */
export function validateSetup(setup: FolderSetup): string[] {
  const errors: string[] = [];
  for (const [name, cmd] of Object.entries(setup.commands)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_:-]*$/.test(name)) errors.push(`Command name "${name}" may use letters, digits, "-", "_" and ":".`);
    if (!Array.isArray(cmd.run) || cmd.run.length === 0 || cmd.run.some((a) => typeof a !== 'string')) {
      errors.push(`Command "${name}" needs a program and arguments.`);
    }
    if (cmd.report && (path.isAbsolute(cmd.report) || cmd.report.split(/[\\/]/).includes('..'))) {
      errors.push(`The report of "${name}" must be a path inside the folder.`);
    }
    if (cmd.timeout_seconds !== undefined && !(cmd.timeout_seconds > 0)) errors.push(`The timeout of "${name}" must be positive.`);
  }
  for (const v of setup.verify) if (!setup.commands[v]) errors.push(`verify refers to the unknown command "${v}".`);
  if (setup.dependencies) {
    for (const k of ['check', 'install'] as const) {
      if (!setup.commands[setup.dependencies[k]]) errors.push(`dependencies.${k} refers to the unknown command "${setup.dependencies[k]}".`);
    }
  }
  return errors;
}
