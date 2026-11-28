import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractEndpoints, extractManifest, extractRouteTables, extractSymbols, fileBasedRoutes, languageOf } from '../../src/core/context/languages';
import { buildProjectMap, listFiles } from '../../src/core/context/projectMap';
import { extractStaticTests, isTestFile } from '../../src/core/context/staticTests';
import { fingerprint } from '../../src/core/fingerprint';
import { parseGitignore } from '../../src/core/ignore';
import { checkRequiredIds, parseReport, readReportText } from '../../src/core/reports';
import { discoverSetup, mergeSuggestions } from '../../src/core/setupDiscovery';
import { tempDir, write } from './helpers';

const ids = (file: string, text: string) => extractStaticTests(file, text).map((t) => t.id);

describe('Folder listing: generated, hidden tool and ignored folders are left out', () => {
  it('a folder without Git: dot-folders and .gitignore entries are skipped; source dot-folders stay', async () => {
    const dir = await tempDir();
    await write(path.join(dir, '.gitignore'), '# data\n/data/\n*.log\nout-*/\n!keep.log\n');
    await write(path.join(dir, 'src/app.py'), 'def run():\n    pass\n');
    await write(path.join(dir, '.vscode-test/vscode/huge.js'), 'x');
    await write(path.join(dir, '.data/materialized/a.json'), '{}');
    await write(path.join(dir, 'data/artifacts/a.json'), '{}');
    await write(path.join(dir, 'src/data/model.py'), 'class Model:\n    pass\n');
    await write(path.join(dir, 'run.log'), 'x');
    await write(path.join(dir, 'keep.log'), 'x');
    await write(path.join(dir, 'out-1/x.txt'), 'x');
    await write(path.join(dir, '.github/workflows/ci.yml'), 'x');
    const { files } = await listFiles(dir);
    // "/data/" is anchored: src/data stays.
    expect(files).toEqual(['.gitignore', 'keep.log', 'src/app.py', 'src/data/model.py']);
  });

  it('the fingerprint skips the same folders and files, so tool output never makes a proof stale', async () => {
    const dir = await tempDir();
    await write(path.join(dir, '.gitignore'), 'tmp/\n');
    await write(path.join(dir, 'src/a.py'), 'x = 1');
    const before = await fingerprint(dir);
    await write(path.join(dir, '.venv/lib/site.py'), 'x');
    await write(path.join(dir, 'tmp/cache.bin'), 'x');
    await write(path.join(dir, '.pytest_cache/v'), 'x');
    expect(await fingerprint(dir)).toBe(before);
    await write(path.join(dir, '.github/workflows/ci.yml'), 'on: push');
    expect(await fingerprint(dir)).not.toBe(before);
    await write(path.join(dir, 'src/a.py'), 'x = 2');
    expect(await fingerprint(dir)).not.toBe(await fingerprint(dir, ['src/a.py']));
  });

  it('gitignore rules: globs, **, anchoring, directory-only and negation', () => {
    const ig = parseGitignore('node_modules\n**/gen/**\n/build\n*.py[co]\nlogs/\n!logs/keep\n');
    expect(ig('a/node_modules', true)).toBe(true);
    expect(ig('x/gen/y.ts', false)).toBe(true);
    expect(ig('build', true)).toBe(true);
    expect(ig('src/build', true)).toBe(false);
    expect(ig('m/a.pyc', false)).toBe(true);
    expect(ig('a/logs', true)).toBe(true);
    expect(ig('a/logs', false)).toBe(false);
  });
});

describe('Project map for every language', () => {
  it('Python: classes, public functions and methods, FastAPI/Flask/Django routes, pytest IDs', () => {
    const src = `from fastapi import APIRouter
router = APIRouter(prefix="/orders")

class OrderService(BaseService):
    def __init__(self, repo):
        pass
    def place(self, order_id: int,
              qty: int) -> Order:
        pass
    def _secret(self):
        pass

def _helper():
    pass

async def load(path: str) -> bytes:
    pass

@router.get("/{order_id}")
async def get_order(order_id: int):
    pass

@app.route("/login", methods=["GET", "POST"])
def login():
    pass
`;
    expect(languageOf('app/orders.py')).toBe('py');
    expect(extractSymbols('py', src)).toEqual(['class OrderService(BaseService)', '  __init__(repo)', '  place(order_id: int, qty: int) -> Order', 'async load(path: str) -> bytes', 'async get_order(order_id: int)', 'login()']);
    expect(extractEndpoints('py', 'app/orders.py', src).map((e) => `${e.method} ${e.path} ${e.handler}`)).toEqual(['GET /orders/{order_id} get_order', 'GET /login login', 'POST /login login']);
    expect(extractEndpoints('py', 'shop/urls.py', `urlpatterns = [path('cart/', views.cart), path("api/", include("api.urls"))]`).map((e) => `${e.path} ${e.handler}`)).toEqual([
      '/cart/ views.cart',
      '/api/ include("api.urls")',
    ]);
    const tests = `import unittest
def test_adds():
    pass

class TestCart:
    def test_empty(self):
        pass

class CartCase(unittest.TestCase):
    def test_total(self):
        pass

class Helper:
    def test_not_a_test(self):
        pass
`;
    expect(isTestFile('tests/test_cart.py')).toBe(true);
    expect(isTestFile('app/cart_test.py')).toBe(true);
    expect(ids('tests/test_cart.py', tests)).toEqual(['tests.test_cart.test_adds', 'tests.test_cart.TestCart.test_empty', 'tests.test_cart.CartCase.test_total']);
  });

  it('Java and Kotlin: public types and methods, Spring and JAX-RS endpoints, JUnit IDs', () => {
    const java = `package com.shop.web;

@RestController
@RequestMapping("/api/orders")
public class OrderController {
    @GetMapping("/{id}")
    public Order get(@PathVariable long id) { return null; }

    @PostMapping
    public ResponseEntity<Order> create(@RequestBody Order o,
                                        Principal user) { return null; }

    private void hidden() {}
}

public interface OrderRepo {
    Optional<Order> find(long id);
}
`;
    expect(extractSymbols('java', java)).toEqual(['class OrderController', '  Order get(@PathVariable long id)', '  ResponseEntity<Order> create(@RequestBody Order o, Principal user)', 'interface OrderRepo', '  Optional<Order> find(long id)']);
    expect(extractEndpoints('java', 'OrderController.java', java).map((e) => `${e.method} ${e.path} ${e.handler}`)).toEqual(['GET /api/orders/{id} OrderController.get', 'POST /api/orders OrderController.create']);
    const kt = `package com.shop

@RestController
@RequestMapping("/carts")
class CartController(private val svc: CartService) {
    @GetMapping("/{id}")
    fun get(@PathVariable id: Long): Cart = svc.get(id)
    private fun secret() = 1
}
data class Cart(val id: Long)
`;
    expect(extractSymbols('kotlin', kt)).toEqual(['class CartController(private val svc: CartService)', '  fun get(@PathVariable id: Long): Cart', 'class Cart(val id: Long)']);
    expect(extractEndpoints('kotlin', 'CartController.kt', kt).map((e) => `${e.method} ${e.path} ${e.handler}`)).toEqual(['GET /carts/{id} CartController.get']);
    const jt = `package com.shop;
class OrderServiceTest {
    @Test
    void placesAnOrder() {}

    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void rejectsBadQuantities(int q) {}

    @Test void inline() {}
}
`;
    expect(isTestFile('src/test/java/com/shop/OrderServiceTest.java')).toBe(true);
    expect(ids('src/test/java/com/shop/OrderServiceTest.java', jt)).toEqual(['com.shop.OrderServiceTest.placesAnOrder', 'com.shop.OrderServiceTest.rejectsBadQuantities', 'com.shop.OrderServiceTest.inline']);
    expect(ids('CartTest.kt', 'package com.shop\nclass CartTest {\n    @Test\n    fun `adds an item`() {}\n}\n')).toEqual(['com.shop.CartTest.adds an item']);
  });

  it('Go: exported functions and types, net/http, gin and chi routes, test functions', () => {
    const src = `package api

type Server struct {
	db *sql.DB
}

func NewServer(db *sql.DB) *Server {
	return nil
}

func (s *Server) Routes(r *gin.Engine) {
	r.GET("/health", s.health)
	r.POST("/orders", s.createOrder)
	http.HandleFunc("GET /items/{id}", getItem)
}

func helper() {}
`;
    expect(extractSymbols('go', src)).toEqual(['type Server struct', 'NewServer(db *sql.DB) *Server', '(s *Server) Routes(r *gin.Engine)']);
    expect(extractEndpoints('go', 'api/server.go', src).map((e) => `${e.method} ${e.path} ${e.handler}`)).toEqual(['GET /health s.health', 'POST /orders s.createOrder', 'GET /items/{id} getItem']);
    expect(ids('api/server_test.go', 'func TestHealth(t *testing.T) {}\nfunc TestOrders(t *testing.T) {}\nfunc helper(t *testing.T) {}')).toEqual(['TestHealth', 'TestOrders']);
  });

  it('Rust: pub items, axum and actix routes, #[test] functions with their module path (inline tests)', () => {
    const src = `pub struct Cart { items: Vec<Item> }

impl Cart {
    pub fn add(&mut self, item: Item) -> usize {
        0
    }
    fn private(&self) {}
}

pub fn router() -> Router {
    Router::new().route("/carts/:id", get(show_cart).post(update_cart))
}

#[get("/health")]
async fn health() -> impl Responder { "ok" }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_items() {}

    #[tokio::test]
    async fn loads() {}
}
`;
    expect(extractSymbols('rust', src)).toEqual(['struct Cart', 'impl Cart', '  fn add(&mut self, item: Item) -> usize', 'fn router() -> Router']);
    expect(extractEndpoints('rust', 'src/lib.rs', src).map((e) => `${e.method} ${e.path} ${e.handler}`)).toEqual(['GET /health health', 'GET /carts/:id show_cart', 'POST /carts/:id update_cart']);
    expect(ids('src/lib.rs', src)).toEqual(['tests::adds_items', 'tests::loads']);
  });

  it('Ruby: classes and public methods, Rails routes, RSpec and Minitest IDs', () => {
    const src = `class OrdersController < ApplicationController
  def index
  end

  def create(params)
  end

  private

  def load_order
  end
end
`;
    expect(extractSymbols('ruby', src)).toEqual(['class OrdersController < ApplicationController', '  index', '  create(params)']);
    const routes = `Rails.application.routes.draw do
  get '/health', to: 'health#show'
  resources :orders, only: [:index, :create]
end
`;
    expect(extractEndpoints('ruby', 'config/routes.rb', routes).map((e) => `${e.method} ${e.path} ${e.handler}`)).toEqual(['GET /health health#show', 'REST /orders orders#index,create']);
    const spec = `RSpec.describe Cart do
  describe '#add' do
    it 'adds an item' do
    end
    context 'when full' do
      it "raises" do
      end
    end
  end
  it 'starts empty' do
  end
end
`;
    expect(ids('spec/cart_spec.rb', spec)).toEqual(['Cart #add adds an item', 'Cart #add when full raises', 'Cart starts empty']);
    expect(ids('test/cart_test.rb', 'class CartTest < ActiveSupport::TestCase\n  test "adds an item" do\n  end\n  def test_total\n  end\nend\n')).toEqual(['CartTest.test_adds_an_item', 'CartTest.test_total']);
  });

  it('PHP: classes and public functions, Laravel and Symfony routes, PHPUnit IDs', () => {
    const src = `<?php
namespace App\\Http\\Controllers;

final class OrderController extends Controller
{
    public function show(int $id): JsonResponse
    {
    }
    private function hidden() {}
}
`;
    expect(extractSymbols('php', src)).toEqual(['class OrderController extends Controller', '  show(int $id): JsonResponse']);
    expect(extractEndpoints('php', 'routes/api.php', "Route::get('/orders/{id}', [OrderController::class, 'show']);\nRoute::apiResource('carts', CartController::class);").map((e) => `${e.method} ${e.path}`)).toEqual([
      'GET /orders/{id}',
      'REST /carts',
    ]);
    const test = `<?php
namespace Tests\\Feature;
class OrderTest extends TestCase
{
    public function test_shows_an_order(): void {}
    /** @test */
    public function it_rejects_guests(): void {}
    public function helper() {}
}
`;
    expect(ids('tests/Feature/OrderTest.php', test)).toEqual(['Tests.Feature.OrderTest.test_shows_an_order', 'Tests.Feature.OrderTest.it_rejects_guests']);
  });

  it('C/C++, Swift, Dart, Elixir and Scala: signatures and test IDs', () => {
    const h = `#pragma once
namespace shop {
class Cart : public Base {
 public:
  int add(const Item& item);
};
int total(const Cart& cart);
}
`;
    expect(extractSymbols('cpp', h)).toEqual(['class Cart : public Base', 'int total(const Cart& cart)']);
    expect(ids('tests/cart_test.cc', 'TEST(CartTest, AddsItems) {}\nTEST_F(CartFixture, Empty) {}\nTEST_CASE("totals are summed") {}')).toEqual(['CartTest.AddsItems', 'CartFixture.Empty', 'totals are summed']);
    expect(extractSymbols('swift', 'public struct Cart {\n    public func add(_ item: Item) -> Int {}\n    private func hidden() {}\n}\n')).toEqual(['struct Cart', '  func add(_ item: Item) -> Int']);
    expect(ids('Tests/CartTests.swift', 'final class CartTests: XCTestCase {\n    func testAdds() {}\n    func helper() {}\n}\n')).toEqual(['CartTests.testAdds']);
    expect(ids('test/cart_test.dart', "void main() {\n  group('Cart', () {\n    test('adds', () {});\n  });\n}\n")).toEqual(['Cart adds']);
    expect(extractSymbols('elixir', 'defmodule Shop.Cart do\n  def add(cart, item) do\n  end\n  defp hidden, do: 1\nend\n')).toEqual(['defmodule Shop.Cart', '  def add(cart, item)']);
    expect(ids('test/cart_test.exs', 'describe "add/2" do\n  test "adds an item" do\n  end\nend\ntest "starts empty" do\nend\n')).toEqual(['test add/2 adds an item', 'test starts empty']);
    expect(extractSymbols('scala', 'case class Cart(items: List[Item])\nobject Cart {\n  def empty: Cart = Cart(Nil)\n}\n')).toEqual(['class Cart(items: List[Item])', 'object Cart', '  def empty: Cart']);
  });

  it('JavaScript servers and file-based UI routes: Express, NestJS, Next.js, Nuxt, SvelteKit, Vue and Angular', () => {
    expect(extractEndpoints('js', 'src/server.js', "app.get('/api/items', list);\nrouter.post(`/api/items`, create);\nfoo.get('/x');").map((e) => `${e.method} ${e.path}`)).toEqual(['GET /api/items', 'POST /api/items']);
    const nest = "@Controller('cats')\nexport class CatsController {\n  @Get(':id')\n  findOne(@Param('id') id: string) {}\n  @Post()\n  async create() {}\n}";
    expect(extractEndpoints('js', 'src/cats.controller.ts', nest).map((e) => `${e.method} ${e.path} ${e.handler}`)).toEqual(['GET /cats/:id findOne', 'POST /cats create']);
    expect(extractEndpoints('js', 'app/api/orders/[id]/route.ts', 'export async function GET(req) {}\nexport async function DELETE(req) {}').map((e) => `${e.method} ${e.path}`)).toEqual(['GET /api/orders/[id]', 'DELETE /api/orders/[id]']);
    const files = ['app/(shop)/cart/page.tsx', 'app/page.tsx', 'pages/about.tsx', 'pages/_app.tsx', 'pages/api/x.ts', 'src/routes/blog/[slug]/+page.svelte'];
    expect(fileBasedRoutes(files, new Set(['next'])).map((p) => p.path)).toEqual(['/cart', '/', '/about']);
    expect(fileBasedRoutes(files, new Set(['@sveltejs/kit'])).map((p) => p.path)).toEqual(['/blog/[slug]']);
    expect(fileBasedRoutes(['pages/users/index.vue'], new Set(['nuxt'])).map((p) => p.path)).toEqual(['/users']);
    // A React app with src/pages/ but no Next.js: no file-based routes.
    expect(fileBasedRoutes(['src/pages/Login.jsx'], new Set(['react']))).toEqual([]);
    expect(extractRouteTables('router.ts', "const routes = [{ path: '/cart', component: CartView }, { path: 'orders', loadComponent: () => import('./orders.component') }]").map((r) => `${r.path} ${r.component}`)).toEqual([
      '/cart CartView',
      'orders ./orders.component',
    ]);
  });

  it('manifests: pyproject, go.mod, Cargo, Maven, Gradle, Gemfile, composer, CMake, pubspec, mix', () => {
    expect(extractManifest('pyproject.toml', 'python', '[project]\nname = "shop"\ndependencies = ["fastapi>=0.110", "sqlalchemy"]\n')).toMatchObject({ name: 'shop', dependencies: ['fastapi>=0.110', 'sqlalchemy'] });
    expect(extractManifest('go.mod', 'go', 'module example.com/shop\n\ngo 1.22\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.1\n\tgolang.org/x/text v0.14.0 // indirect\n)\n')).toMatchObject({
      name: 'example.com/shop',
      framework: 'go 1.22',
      dependencies: ['github.com/gin-gonic/gin v1.9.1'],
    });
    expect(extractManifest('Cargo.toml', 'cargo', '[package]\nname = "shop"\n\n[dependencies]\naxum = "0.7"\nserde = { version = "1", features = ["derive"] }\n')).toMatchObject({ name: 'shop', dependencies: ['axum 0.7', 'serde 1'] });
    expect(extractManifest('pom.xml', 'maven', '<project><parent><artifactId>boot</artifactId></parent><artifactId>shop</artifactId><modules><module>api</module><module>core</module></modules><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>')).toMatchObject({
      name: 'shop',
      dependencies: ['org.springframework.boot:spring-boot-starter-web'],
      projects: ['api', 'core'],
    });
    expect(extractManifest('settings.gradle.kts', 'gradle', 'rootProject.name = "shop"\ninclude(":app", ":lib")\n')).toMatchObject({ name: 'shop', projects: ['app', 'lib'] });
    expect(extractManifest('Gemfile', 'ruby', "gem 'rails', '~> 7.1'\ngem 'rspec-rails'\n")).toMatchObject({ dependencies: ['rails ~> 7.1', 'rspec-rails'] });
    expect(extractManifest('composer.json', 'php', '{"name":"acme/shop","require":{"laravel/framework":"^11.0"}}')).toMatchObject({ name: 'acme/shop', dependencies: ['laravel/framework ^11.0'] });
    expect(extractManifest('CMakeLists.txt', 'cmake', 'project(shop)\nfind_package(GTest)\nadd_executable(shop main.cpp)\n')).toMatchObject({ name: 'shop', dependencies: ['GTest'], projects: ['shop (executable)'] });
    expect(extractManifest('pubspec.yaml', 'dart', 'name: shop\ndependencies:\n  flutter:\n    sdk: flutter\n  http: ^1.2.0\ndev_dependencies:\n  test: any\n')).toMatchObject({ name: 'shop', framework: 'flutter' });
    expect(extractManifest('mix.exs', 'elixir', 'def project, do: [app: :shop]\ndefp deps, do: [{:phoenix, "~> 1.7"}]')).toMatchObject({ name: 'shop', dependencies: ['phoenix ~> 1.7'] });
  });

  it('a Python project builds a map with endpoints, signatures and pytest IDs', async () => {
    const dir = await tempDir();
    await write(path.join(dir, 'pyproject.toml'), '[project]\nname = "svc"\ndependencies = ["flask"]\n');
    await write(path.join(dir, 'svc/app.py'), '@app.post("/items")\ndef add_item():\n    pass\n');
    await write(path.join(dir, 'tests/test_app.py'), 'def test_add_item():\n    pass\n');
    await write(path.join(dir, '.venv/lib/flask/app.py'), 'def huge():\n    pass\n');
    const map = await buildProjectMap(dir);
    expect(map.files).toEqual(['pyproject.toml', 'svc/app.py', 'tests/test_app.py']);
    expect(map.endpoints.map((e) => `${e.method} ${e.path}`)).toEqual(['POST /items']);
    expect(map.symbols).toEqual([{ file: 'svc/app.py', items: ['add_item()'] }]);
    expect(map.tests.map((t) => t.id)).toEqual(['tests.test_app.test_add_item']);
    expect(map.manifests[0]).toMatchObject({ kind: 'python', name: 'svc' });
  });
});

describe('Setup discovery for every ecosystem', () => {
  const discover = async (files: Record<string, string>) => {
    const dir = await tempDir();
    for (const [f, t] of Object.entries(files)) await write(path.join(dir, f), t);
    return { dir, s: await discoverSetup(dir) };
  };
  const reports = (s: Awaited<ReturnType<typeof discoverSetup>>) => Object.fromEntries(Object.entries(s.setup.commands).filter(([, c]) => c.report).map(([n, c]) => [n, `${c.report} (${c.report_format})`]));

  it('Python (pip, uv, Pipfile): pytest with a JUnit report', async () => {
    const { s } = await discover({ 'requirements.txt': 'flask\npytest\n' });
    expect(s.kind).toBe('python');
    expect(s.setup.commands.install.run).toEqual(['python', '-m', 'pip', 'install', '-r', 'requirements.txt']);
    expect(s.setup.commands.test.run.slice(0, 3)).toEqual(['python', '-m', 'pytest']);
    expect(reports(s)).toEqual({ test: 'reports/tests.xml (junit)' });
    expect(s.notes.join(' ')).not.toMatch(/pytest is not listed/);
    expect((await discover({ 'pyproject.toml': '[project]\nname="x"', 'uv.lock': '' })).s.setup.commands.test.run.slice(0, 3)).toEqual(['uv', 'run', 'pytest']);
  });

  it('Maven and Gradle: report folders, one command per module or project', async () => {
    expect(reports((await discover({ 'pom.xml': '<project><artifactId>a</artifactId></project>', mvnw: '' })).s)).toEqual({ test: 'target/surefire-reports (junit)' });
    const multi = (await discover({ 'pom.xml': '<project><modules><module>api</module><module>core</module></modules></project>' })).s;
    expect(reports(multi)).toEqual({ 'test-api': 'api/target/surefire-reports (junit)', 'test-core': 'core/target/surefire-reports (junit)' });
    expect(multi.setup.commands['test-api'].run.slice(0, 5)).toEqual(['mvn', '-B', 'test', '-pl', 'api']);
    const g = (await discover({ 'build.gradle.kts': 'plugins { java }', gradlew: '', 'settings.gradle.kts': 'include(":app")' })).s;
    expect(reports(g)).toEqual({ 'test-app': 'app/build/test-results/test (junit)' });
    expect(g.setup.commands['test-app'].run[0]).toBe('./gradlew');
  });

  it('Go, Rust, Ruby, PHP, CMake, Swift, Dart, Elixir and Deno', async () => {
    expect(reports((await discover({ 'go.mod': 'module x' })).s)).toEqual({ test: 'reports/tests.xml (junit)' });
    const rust = (await discover({ 'Cargo.toml': '[package]\nname="x"' })).s;
    expect(reports(rust)).toEqual({});
    expect(rust.notes.join(' ')).toMatch(/nextest/);
    expect(reports((await discover({ 'Cargo.toml': '[package]', '.config/nextest.toml': '[profile.ci.junit]\npath = "junit.xml"\n' })).s)).toEqual({ test: 'target/nextest/ci/junit.xml (junit)' });
    expect(reports((await discover({ Gemfile: "gem 'rspec'" })).s)).toEqual({ test: 'reports/rspec.json (rspec)' });
    expect(reports((await discover({ 'composer.json': '{"require-dev":{"phpunit/phpunit":"^11"}}' })).s)).toEqual({ test: 'reports/tests.xml (junit)' });
    const cmake = await discover({ 'CMakeLists.txt': 'project(x)' });
    expect(reports(cmake.s)).toEqual({ test: 'reports/tests.xml (junit)' });
    expect(cmake.s.setup.commands.test.run).toContain(path.join(path.resolve(cmake.dir), 'reports', 'tests.xml'));
    expect(reports((await discover({ 'Package.swift': '// swift-tools-version:5.9' })).s)).toEqual({ test: 'reports/tests.xml (junit)' });
    const flutter = (await discover({ 'pubspec.yaml': 'name: x\ndependencies:\n  flutter:\n    sdk: flutter\n' })).s;
    expect(flutter.kind).toBe('flutter');
    expect(reports(flutter)).toEqual({ test: 'reports/tests.json (dart)' });
    expect((await discover({ 'mix.exs': 'defmodule X.MixProject do end' })).s.kind).toBe('elixir');
    expect(reports((await discover({ 'deno.json': '{}' })).s)).toEqual({ test: 'reports/tests.xml (junit)' });
  });

  it('Node runners: Mocha, node:test, Bun and Cypress get reports too', async () => {
    expect(reports((await discover({ 'package.json': JSON.stringify({ scripts: { test: 'mocha' }, devDependencies: { mocha: '10' } }) })).s)).toEqual({ test: 'reports/tests.json (mocha)' });
    const nodeTest = (await discover({ 'package.json': JSON.stringify({ scripts: { test: 'node --test test/' } }) })).s;
    expect(nodeTest.setup.commands.test.run).toEqual(['node', '--test', '--test-reporter=junit', '--test-reporter-destination=reports/tests.xml', 'test/']);
    expect(reports((await discover({ 'package.json': JSON.stringify({ scripts: { test: 'bun test' } }), 'bun.lock': '' })).s)).toEqual({ test: 'reports/tests.xml (junit)' });
    expect(reports((await discover({ 'package.json': JSON.stringify({ devDependencies: { cypress: '13' } }) })).s)).toEqual({ e2e: 'reports/cypress (junit)' });
  });

  it('a folder with two ecosystems gets both; a folder with none lists the subfolders that have one', async () => {
    const both = (await discover({ 'package.json': JSON.stringify({ scripts: { build: 'vite build', test: 'vitest' } }), 'requirements.txt': 'django\npytest\n' })).s;
    expect(both.kind).toBe('npm+python');
    expect(Object.keys(both.setup.commands)).toEqual(['install', 'deps-ok', 'build', 'test', 'python-install', 'python-deps-ok', 'python-test']);
    expect(both.setup.verify).toEqual(['build', 'test', 'python-test']);
    expect(both.setup.dependencies).toEqual({ check: 'deps-ok', install: 'install' });
    const none = (await discover({ 'frontend/package.json': '{}', 'src/backend/requirements.txt': 'x', 'docs/readme.md': '' })).s;
    expect(none.kind).toBe('none');
    expect(none.notes[0]).toMatch(/frontend \(npm\), src\/backend \(python\)/);
    expect(mergeSuggestions([both]).kind).toBe('npm+python');
  });
});

describe('Reports from every ecosystem', () => {
  it('a report folder (Maven, Gradle, Cypress) is read as all its XML files', async () => {
    const dir = await tempDir();
    await write(path.join(dir, 'r/TEST-a.xml'), '<?xml version="1.0"?><testsuite><testcase classname="com.shop.ATest" name="adds"/></testsuite>');
    await write(path.join(dir, 'r/TEST-b.xml'), '<?xml version="1.0"?><testsuite><testcase classname="com.shop.BTest" name="removes()"><failure message="boom"/></testcase></testsuite>');
    await write(path.join(dir, 'r/notes.txt'), 'x');
    const parsed = parseReport(await readReportText(path.join(dir, 'r')), 'junit');
    expect(checkRequiredIds(parsed, ['com.shop.ATest.adds', 'com.shop.BTest.removes'])).toMatchObject([
      { id: 'com.shop.ATest.adds', status: 'passed' },
      { id: 'com.shop.BTest.removes', status: 'failed', message: 'boom' },
    ]);
    await fs.mkdir(path.join(dir, 'empty'));
    await expect(readReportText(path.join(dir, 'empty'))).rejects.toThrow(/no XML files/);
  });

  it('Mocha JSON, RSpec JSON and Dart JSON lines are detected and parsed', () => {
    const mocha = parseReport(JSON.stringify({ stats: {}, tests: [{ title: 'adds', fullTitle: 'Cart adds', err: {} }, { title: 'fails', fullTitle: 'Cart fails', err: { message: 'no' } }], passes: [], pending: [] }));
    expect(mocha.format).toBe('mocha');
    expect(mocha.tests.map((t) => `${t.ids[0]}:${t.status}`)).toEqual(['Cart adds:passed', 'Cart fails:failed']);
    const rspec = parseReport(JSON.stringify({ version: '3.13', examples: [{ id: './spec/a_spec.rb[1:1]', full_description: 'Cart adds an item', description: 'adds an item', status: 'passed' }, { full_description: 'Cart x', status: 'pending' }] }));
    expect(rspec.format).toBe('rspec');
    expect(rspec.tests.map((t) => `${t.ids[0]}:${t.status}`)).toEqual(['Cart adds an item:passed', 'Cart x:skipped']);
    const dart = [
      '{"protocolVersion":"0.1.1","runnerVersion":"1.25.0","type":"start","time":0}',
      '{"test":{"id":1,"name":"loading test/a_test.dart"},"type":"testStart","time":1}',
      '{"testID":1,"result":"success","skipped":false,"hidden":true,"type":"testDone","time":2}',
      '{"test":{"id":2,"name":"Cart adds"},"type":"testStart","time":3}',
      '{"testID":2,"result":"success","skipped":false,"hidden":false,"type":"testDone","time":4}',
      '{"test":{"id":3,"name":"Cart fails"},"type":"testStart","time":5}',
      '{"testID":3,"error":"Expected: 2","stackTrace":"","isFailure":true,"type":"error","time":6}',
      '{"testID":3,"result":"failure","skipped":false,"hidden":false,"type":"testDone","time":7}',
    ].join('\n');
    const d = parseReport(dart);
    expect(d.format).toBe('dart');
    expect(d.tests).toEqual([
      { ids: ['Cart adds'], status: 'passed', message: undefined },
      { ids: ['Cart fails'], status: 'failed', message: 'Expected: 2' },
    ]);
  });

  it('pytest, gotestsum, nextest, PHPUnit and GoogleTest JUnit IDs match what the map reads from source', () => {
    const xml = `<testsuites>
<testsuite name="pytest"><testcase classname="tests.test_cart.TestCart" name="test_empty"/></testsuite>
<testsuite name="shop/api"><testcase classname="shop/api" name="TestHealth"/></testsuite>
<testsuite name="shop"><testcase classname="shop" name="tests::adds_items"/></testsuite>
<testsuite name="Tests\\Feature\\OrderTest"><testcase name="test_shows_an_order" class="Tests\\Feature\\OrderTest" classname="Tests.Feature.OrderTest"/></testsuite>
<testsuite name="CartTest"><testcase classname="CartTest" name="AddsItems"/></testsuite>
</testsuites>`;
    const checks = checkRequiredIds(parseReport(xml), ['tests.test_cart.TestCart.test_empty', 'TestHealth', 'tests::adds_items', 'Tests.Feature.OrderTest.test_shows_an_order', 'CartTest.AddsItems']);
    expect(checks.map((c) => c.status)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed']);
  });
});
