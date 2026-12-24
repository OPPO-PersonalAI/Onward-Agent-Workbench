/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 *
 * OTS-U-*: Real `web-tree-sitter` WASM tests locking AST symbol extraction
 * across all 7 Phase 1 languages (C++, C, Python, Rust, Go, Java, Bash),
 * including C++ false-positive guards, true scope nesting, and exact ranges.
 *
 * Usage: node --experimental-strip-types test/unittest/outline-tree-sitter.test.mts
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Parser, Language } from 'web-tree-sitter'
import {
  OUTLINE_SYMBOL_KIND,
  extractTreeSitterOutline,
  resolveTreeSitterLanguage,
  type OutlineSymbolNode,
  type SyntaxNodeLike,
  type TreeSitterOutlineLanguage
} from '../../electron/shared/outline-tree-sitter-walker.ts'
import {
  resolveTreeSitterCoreWasmPath,
  resolveTreeSitterGrammarWasmPath
} from '../../electron/main/outline-wasm-resolver.ts'

let initPromise: Promise<void> | null = null
const parsers = new Map<TreeSitterOutlineLanguage, Parser>()

async function parseCode(lang: TreeSitterOutlineLanguage, code: string, maxSymbols?: number) {
  if (!initPromise) {
    initPromise = Parser.init({
      locateFile: () => resolveTreeSitterCoreWasmPath()
    })
  }
  await initPromise

  let parser = parsers.get(lang)
  if (!parser) {
    const grammarPath = resolveTreeSitterGrammarWasmPath(lang)
    const language = await Language.load(grammarPath)
    parser = new Parser()
    parser.setLanguage(language)
    parsers.set(lang, parser)
  }

  const tree = parser.parse(code)
  assert.ok(tree, `tree-sitter failed to parse ${lang}`)
  try {
    return extractTreeSitterOutline(tree.rootNode as unknown as SyntaxNodeLike, lang, { maxSymbols })
  } finally {
    tree.delete()
  }
}

function flatten(items: OutlineSymbolNode[]): OutlineSymbolNode[] {
  const out: OutlineSymbolNode[] = []
  const walk = (list: OutlineSymbolNode[]) => {
    for (const item of list) {
      out.push(item)
      if (item.children.length > 0) walk(item.children)
    }
  }
  walk(items)
  return out
}

function findByName(items: OutlineSymbolNode[], name: string): OutlineSymbolNode | undefined {
  return flatten(items).find((item) => item.name === name)
}

test('OTS-U-01: extension routing maps all Phase 1 extensions accurately', () => {
  for (const ext of ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx', 'h', 'inl', 'tpp', 'ipp']) {
    assert.equal(resolveTreeSitterLanguage(`src/demo.${ext}`), 'cpp', `.${ext} should map to cpp`)
  }
  assert.equal(resolveTreeSitterLanguage('driver/main.c'), 'c')
  assert.equal(resolveTreeSitterLanguage('scripts/app.py'), 'python')
  assert.equal(resolveTreeSitterLanguage('scripts/stubs.pyi'), 'python')
  assert.equal(resolveTreeSitterLanguage('src/lib.rs'), 'rust')
  assert.equal(resolveTreeSitterLanguage('cmd/server.go'), 'go')
  assert.equal(resolveTreeSitterLanguage('com/App.java'), 'java')
  assert.equal(resolveTreeSitterLanguage('scripts/deploy.sh'), 'bash')
  assert.equal(resolveTreeSitterLanguage('scripts/init.zsh'), 'bash')
  assert.equal(resolveTreeSitterLanguage('README.md'), null)
  assert.equal(resolveTreeSitterLanguage('src/index.ts'), null)
})

test('OTS-U-02: C++ extracts all symbol categories in a true nested tree with exact ranges', async () => {
  const cpp = [
    '#ifndef AUDIO_PIPELINE_HPP',
    '#define AUDIO_PIPELINE_HPP',
    '#define MAX_FRAMES 1024',
    '#define LOG_ERR(fmt, ...) log_impl(fmt, ##__VA_ARGS__)',
    '',
    'typedef unsigned long ulong_t;',
    'typedef void (*Callback)(int);',
    'typedef struct { int a; int b : 3; } AnonBlock;',
    'using FrameId = uint64_t;',
    '',
    'constexpr int kGlobalRate = 48000;',
    'static int g_counter = 0;',
    'struct stat g_file_stat;',
    '',
    '/* Block comment with fake symbols:',
    'class FakeCommentClass {};',
    'int fakeCommentFunc() { return 0; }',
    '*/',
    'const char* kRaw = R"(class FakeRawClass {}; void fakeRaw() {})";',
    '',
    '#if 0',
    'class DisabledDeadCode {};',
    '#else',
    'constexpr int kEnabledElse = 1;',
    '#endif',
    '',
    'namespace audio::dsp {',
    'inline namespace v1 {',
    'namespace {',
    '  int anon_local = 7;',
    '}',
    'enum class State : uint8_t { Idle = 0, Running, Error };',
    'union Payload { int i; float f; };',
    'struct Point { int x; int y : 4; };',
    '',
    'template <typename T>',
    'class AUDIO_API Pipeline final : public BaseNode {',
    'public:',
    '  Pipeline(int ch);',
    '  ~Pipeline();',
    '  std::vector<T> process(',
    '    const T* in,',
    '    size_t count',
    '  ) const noexcept;',
    '  bool operator==(const Pipeline& rhs) const;',
    '  int channels_, flags_ = 0;',
    '  static constexpr int kMaxChannels = 8;',
    '};',
    '}',
    '}',
    '',
    'extern "C" int c_bridge_entry(int code);',
    'auto trailing_free_fn(int x) -> int {',
    '  struct stat local_st;',
    '  if (x > 0) {',
    '    return 1;',
    '  }',
    'else if (x < 0) {',
    '    return -1;',
    '  }',
    '  return 0;',
    '}',
    '',
    'template <typename T>',
    'void audio::dsp::Pipeline<T>::run() const {',
    '  int inside = 1;',
    '}',
    '#endif'
  ].join('\n')

  const result = await parseCode('cpp', cpp)
  const all = flatten(result.items)

  // Macros (header guard + object macro + function-like macro)
  assert.equal(findByName(result.items, 'MAX_FRAMES')?.kind, OUTLINE_SYMBOL_KIND.Macro)
  assert.equal(findByName(result.items, 'LOG_ERR')?.kind, OUTLINE_SYMBOL_KIND.Macro)

  // Typedefs & using aliases
  assert.equal(findByName(result.items, 'ulong_t')?.kind, OUTLINE_SYMBOL_KIND.TypeAlias)
  assert.equal(findByName(result.items, 'Callback')?.kind, OUTLINE_SYMBOL_KIND.TypeAlias)
  assert.equal(findByName(result.items, 'FrameId')?.kind, OUTLINE_SYMBOL_KIND.TypeAlias)

  // Anonymous typedef struct promoted cleanly with fields
  const anonBlock = findByName(result.items, 'AnonBlock')
  assert.equal(anonBlock?.kind, OUTLINE_SYMBOL_KIND.Struct)
  assert.ok(anonBlock?.children.some((c) => c.name === 'a' && c.kind === OUTLINE_SYMBOL_KIND.Field))
  assert.ok(anonBlock?.children.some((c) => c.name === 'b' && c.kind === OUTLINE_SYMBOL_KIND.Field))

  // Globals & constants + elaborated type variable (NOT a Struct!)
  assert.equal(findByName(result.items, 'kGlobalRate')?.kind, OUTLINE_SYMBOL_KIND.Constant)
  assert.equal(findByName(result.items, 'g_counter')?.kind, OUTLINE_SYMBOL_KIND.Variable)
  assert.equal(findByName(result.items, 'g_file_stat')?.kind, OUTLINE_SYMBOL_KIND.Variable)
  assert.equal(findByName(result.items, 'stat'), undefined, 'struct stat variable must NOT emit Struct stat')

  // #if 0 skipped, #else kept
  assert.equal(findByName(result.items, 'DisabledDeadCode'), undefined, '#if 0 block must be skipped')
  assert.equal(findByName(result.items, 'kEnabledElse')?.kind, OUTLINE_SYMBOL_KIND.Constant)

  // Nested namespaces -> inline namespace -> anonymous namespace / enum / union / struct / class
  const nsOuter = result.items.find((i) => i.name === 'audio::dsp')
  assert.ok(nsOuter, 'nested namespace audio::dsp must be extracted with full name')
  assert.equal(nsOuter.kind, OUTLINE_SYMBOL_KIND.Namespace)
  const nsInline = nsOuter.children.find((i) => i.name === 'v1')
  assert.ok(nsInline && nsInline.kind === OUTLINE_SYMBOL_KIND.Namespace)
  assert.ok(nsInline.children.some((i) => i.name === '(anonymous namespace)' && i.children.some((c) => c.name === 'anon_local')))

  // Enum class + enumerators
  const stateEnum = nsInline.children.find((i) => i.name === 'State')
  assert.equal(stateEnum?.kind, OUTLINE_SYMBOL_KIND.Enum)
  assert.deepEqual(
    stateEnum?.children.map((c) => c.name),
    ['Idle', 'Running', 'Error']
  )
  assert.ok(stateEnum?.children.every((c) => c.kind === OUTLINE_SYMBOL_KIND.EnumMember))

  // Union & struct fields
  const payloadUnion = nsInline.children.find((i) => i.name === 'Payload')
  assert.equal(payloadUnion?.kind, OUTLINE_SYMBOL_KIND.Struct)
  assert.equal(payloadUnion?.children.length, 2)

  const pointStruct = nsInline.children.find((i) => i.name === 'Point')
  assert.equal(pointStruct?.kind, OUTLINE_SYMBOL_KIND.Struct)
  assert.deepEqual(pointStruct?.children.map((c) => c.name), ['x', 'y'])

  // Macro-exported templated class with ctor, dtor, multi-line method, operator, fields, static constexpr
  const pipeline = nsInline.children.find((i) => i.name === 'Pipeline')
  assert.ok(pipeline, 'macro-exported class Pipeline must be extracted by class name, not AUDIO_API')
  assert.equal(pipeline.kind, OUTLINE_SYMBOL_KIND.Class)
  assert.equal(findByName(result.items, 'AUDIO_API'), undefined, 'export macro must not be misclassified as class')
  assert.equal(pipeline.children.find((c) => c.name === 'Pipeline')?.kind, OUTLINE_SYMBOL_KIND.Constructor)
  assert.equal(pipeline.children.find((c) => c.name === '~Pipeline')?.kind, OUTLINE_SYMBOL_KIND.Method)
  assert.equal(pipeline.children.find((c) => c.name === 'process')?.kind, OUTLINE_SYMBOL_KIND.Method)
  assert.equal(pipeline.children.find((c) => c.name === 'operator==')?.kind, OUTLINE_SYMBOL_KIND.Operator)
  const channelsField = pipeline.children.find((c) => c.name === 'channels_')
  const flagsField = pipeline.children.find((c) => c.name === 'flags_')
  assert.equal(channelsField?.kind, OUTLINE_SYMBOL_KIND.Field)
  assert.equal(flagsField?.kind, OUTLINE_SYMBOL_KIND.Field)
  assert.ok(
    channelsField && flagsField && channelsField.startLine === flagsField.startLine && channelsField.startColumn < flagsField.startColumn,
    'multi-declarator fields on the same line must have distinct startColumn values'
  )
  assert.equal(pipeline.children.find((c) => c.name === 'kMaxChannels')?.kind, OUTLINE_SYMBOL_KIND.Constant)

  // extern "C", trailing return free function, out-of-line template method
  assert.equal(findByName(result.items, 'c_bridge_entry')?.kind, OUTLINE_SYMBOL_KIND.Function)
  const trailingFn = findByName(result.items, 'trailing_free_fn')
  assert.equal(trailingFn?.kind, OUTLINE_SYMBOL_KIND.Function)
  assert.ok(
    trailingFn && trailingFn.endLine > trailingFn.startLine + 4,
    `trailing_free_fn must span its full body so cursor tracking works (got ${trailingFn?.startLine}..${trailingFn?.endLine})`
  )

  const outOfLine = findByName(result.items, 'audio::dsp::Pipeline<T>::run')
  assert.equal(outOfLine?.kind, OUTLINE_SYMBOL_KIND.Method)
  assert.ok(outOfLine && outOfLine.endLine > outOfLine.startLine)

  // False-positive guards: comments, raw strings, else-if must NEVER appear
  for (const forbidden of ['FakeCommentClass', 'fakeCommentFunc', 'FakeRawClass', 'fakeRaw', 'if', 'local_st']) {
    assert.equal(
      all.find((item) => item.name === forbidden),
      undefined,
      `false positive symbol "${forbidden}" must not be emitted`
    )
  }
})

test('OTS-U-03: C extracts macros, typedef struct, enum, union, prototypes, pointer funcs, and globals', async () => {
  const cCode = [
    '#define BUF_SZ 64',
    '#define SQR(x) ((x) * (x))',
    'typedef struct _Node { int val; struct _Node* next; } Node;',
    'enum Color { RED, GREEN };',
    'union Register { int raw; char bytes[4]; };',
    'static const int kMax = 10;',
    'int g_state = 0;',
    'int init_driver(int port);',
    'int *alloc_buf(int size) {',
    '  return 0;',
    '}'
  ].join('\n')

  const result = await parseCode('c', cCode)
  assert.equal(findByName(result.items, 'BUF_SZ')?.kind, OUTLINE_SYMBOL_KIND.Macro)
  assert.equal(findByName(result.items, 'SQR')?.kind, OUTLINE_SYMBOL_KIND.Macro)
  const rawNode = findByName(result.items, '_Node')
  assert.equal(rawNode?.kind, OUTLINE_SYMBOL_KIND.Struct)
  assert.deepEqual(rawNode?.children.map((c) => c.name), ['val', 'next'])
  assert.equal(findByName(result.items, 'Node')?.kind, OUTLINE_SYMBOL_KIND.TypeAlias)
  const color = findByName(result.items, 'Color')
  assert.equal(color?.kind, OUTLINE_SYMBOL_KIND.Enum)
  assert.deepEqual(color?.children.map((c) => c.name), ['RED', 'GREEN'])
  assert.equal(findByName(result.items, 'Register')?.kind, OUTLINE_SYMBOL_KIND.Struct)
  assert.equal(findByName(result.items, 'kMax')?.kind, OUTLINE_SYMBOL_KIND.Constant)
  assert.equal(findByName(result.items, 'g_state')?.kind, OUTLINE_SYMBOL_KIND.Variable)
  assert.equal(findByName(result.items, 'init_driver')?.kind, OUTLINE_SYMBOL_KIND.Function)
  const alloc = findByName(result.items, 'alloc_buf')
  assert.equal(alloc?.kind, OUTLINE_SYMBOL_KIND.Function)
  assert.ok(alloc && alloc.endLine > alloc.startLine)
})

test('OTS-U-04: Python extracts module vars/consts, decorated classes, fields, ctor, async methods, and nested funcs', async () => {
  const py = [
    'MAX_ITEMS = 100',
    'counter: int = 0',
    '@dataclass',
    'class Service:',
    '    timeout: float = 1.5',
    '    def __init__(self, name: str):',
    '        self.name = name',
    '    async def fetch(self):',
    '        def inner():',
    '            pass',
    '        return inner',
    'def helper():',
    '    """',
    '    def fake_docstring_fn():',
    '        pass',
    '    """',
    '    return 1'
  ].join('\n')

  const result = await parseCode('python', py)
  assert.equal(findByName(result.items, 'MAX_ITEMS')?.kind, OUTLINE_SYMBOL_KIND.Constant)
  assert.equal(findByName(result.items, 'counter')?.kind, OUTLINE_SYMBOL_KIND.Variable)
  const svc = result.items.find((i) => i.name === 'Service')
  assert.equal(svc?.kind, OUTLINE_SYMBOL_KIND.Class)
  assert.equal(svc?.children.find((c) => c.name === 'timeout')?.kind, OUTLINE_SYMBOL_KIND.Field)
  assert.equal(svc?.children.find((c) => c.name === '__init__')?.kind, OUTLINE_SYMBOL_KIND.Constructor)
  const fetch = svc?.children.find((c) => c.name === 'fetch')
  assert.equal(fetch?.kind, OUTLINE_SYMBOL_KIND.Method)
  assert.equal(fetch?.children.find((c) => c.name === 'inner')?.kind, OUTLINE_SYMBOL_KIND.Function)
  assert.equal(findByName(result.items, 'helper')?.kind, OUTLINE_SYMBOL_KIND.Function)
  assert.equal(findByName(result.items, 'fake_docstring_fn'), undefined)
})

test('OTS-U-05: Rust extracts mod, struct+fields, enum+variants, trait, impl Trait for Type, async fn, type, const, static, macro_rules!', async () => {
  const rs = [
    'mod engine {',
    '    pub struct Point { pub x: i32, y: i32 }',
    '    pub enum State { Idle, Active(u32) }',
    '    pub trait Runner { fn start(&self); }',
    '    impl Runner for Point { fn start(&self) {} }',
    '    impl Point {',
    '        pub const ZERO: i32 = 0;',
    '        pub(crate) async fn move_to(&mut self) {}',
    '    }',
    '    pub type Coord = i32;',
    '    pub static GLOBAL: i32 = 1;',
    '    macro_rules! log_it { () => {}; }',
    '}'
  ].join('\n')

  const result = await parseCode('rust', rs)
  const mod = result.items.find((i) => i.name === 'engine')
  assert.equal(mod?.kind, OUTLINE_SYMBOL_KIND.Module)
  const point = mod?.children.find((c) => c.name === 'Point')
  assert.equal(point?.kind, OUTLINE_SYMBOL_KIND.Struct)
  assert.deepEqual(point?.children.map((c) => c.name), ['x', 'y'])
  const state = mod?.children.find((c) => c.name === 'State')
  assert.equal(state?.kind, OUTLINE_SYMBOL_KIND.Enum)
  assert.deepEqual(state?.children.map((c) => c.name), ['Idle', 'Active'])
  assert.equal(mod?.children.find((c) => c.name === 'Runner')?.kind, OUTLINE_SYMBOL_KIND.Interface)
  const implTrait = mod?.children.find((c) => c.name === 'impl Runner for Point')
  assert.equal(implTrait?.kind, OUTLINE_SYMBOL_KIND.Class)
  assert.equal(implTrait?.children.find((c) => c.name === 'start')?.kind, OUTLINE_SYMBOL_KIND.Method)
  const implType = mod?.children.find((c) => c.name === 'impl Point')
  assert.equal(implType?.children.find((c) => c.name === 'ZERO')?.kind, OUTLINE_SYMBOL_KIND.Constant)
  assert.equal(implType?.children.find((c) => c.name === 'move_to')?.kind, OUTLINE_SYMBOL_KIND.Method)
  assert.equal(mod?.children.find((c) => c.name === 'Coord')?.kind, OUTLINE_SYMBOL_KIND.TypeAlias)
  assert.equal(mod?.children.find((c) => c.name === 'GLOBAL')?.kind, OUTLINE_SYMBOL_KIND.Variable)
  assert.equal(mod?.children.find((c) => c.name === 'log_it!')?.kind, OUTLINE_SYMBOL_KIND.Macro)
})

test('OTS-U-06: Go extracts package, const/var blocks, struct fields, interface methods, aliases, receiver methods, and generic funcs', async () => {
  const go = [
    'package server',
    'const ( A = 1; B = 2 )',
    'var Global = "hi"',
    'type Config struct { Host string; Port int }',
    'type Runner interface { Run(ctx int) error }',
    'type Alias = string',
    'func (c *Config) Start() {}',
    'func Helper[T any](v T) T { return v }'
  ].join('\n')

  const result = await parseCode('go', go)
  assert.equal(findByName(result.items, 'server')?.kind, OUTLINE_SYMBOL_KIND.Package)
  assert.equal(findByName(result.items, 'A')?.kind, OUTLINE_SYMBOL_KIND.Constant)
  assert.equal(findByName(result.items, 'B')?.kind, OUTLINE_SYMBOL_KIND.Constant)
  assert.equal(findByName(result.items, 'Global')?.kind, OUTLINE_SYMBOL_KIND.Variable)
  const cfg = findByName(result.items, 'Config')
  assert.equal(cfg?.kind, OUTLINE_SYMBOL_KIND.Struct)
  assert.deepEqual(cfg?.children.map((c) => c.name), ['Host', 'Port'])
  const runner = findByName(result.items, 'Runner')
  assert.equal(runner?.kind, OUTLINE_SYMBOL_KIND.Interface)
  assert.deepEqual(runner?.children.map((c) => c.name), ['Run'])
  assert.equal(findByName(result.items, 'Alias')?.kind, OUTLINE_SYMBOL_KIND.TypeAlias)
  assert.equal(findByName(result.items, 'Start')?.kind, OUTLINE_SYMBOL_KIND.Method)
  assert.equal(findByName(result.items, 'Helper')?.kind, OUTLINE_SYMBOL_KIND.Function)
})

test('OTS-U-07: Java extracts package, class, constants/fields, ctors, methods, enum constants, interfaces, and records', async () => {
  const java = [
    'package com.example;',
    'public class App {',
    '    private static final int MAX = 10;',
    '    private String name;',
    '    public App(String name) {}',
    '    public void run() {}',
    '    public enum Mode { FAST, SAFE }',
    '    public interface Listener { void onEvent(); }',
    '    public record Pair(int a, int b) {}',
    '}'
  ].join('\n')

  const result = await parseCode('java', java)
  assert.equal(findByName(result.items, 'com.example')?.kind, OUTLINE_SYMBOL_KIND.Package)
  const app = result.items.find((i) => i.name === 'App')
  assert.equal(app?.kind, OUTLINE_SYMBOL_KIND.Class)
  assert.equal(app?.children.find((c) => c.name === 'MAX')?.kind, OUTLINE_SYMBOL_KIND.Constant)
  assert.equal(app?.children.find((c) => c.name === 'name')?.kind, OUTLINE_SYMBOL_KIND.Field)
  assert.equal(app?.children.find((c) => c.name === 'App')?.kind, OUTLINE_SYMBOL_KIND.Constructor)
  assert.equal(app?.children.find((c) => c.name === 'run')?.kind, OUTLINE_SYMBOL_KIND.Method)
  const mode = app?.children.find((c) => c.name === 'Mode')
  assert.equal(mode?.kind, OUTLINE_SYMBOL_KIND.Enum)
  assert.deepEqual(mode?.children.map((c) => c.name), ['FAST', 'SAFE'])
  assert.equal(app?.children.find((c) => c.name === 'Listener')?.kind, OUTLINE_SYMBOL_KIND.Interface)
  assert.equal(app?.children.find((c) => c.name === 'Pair')?.kind, OUTLINE_SYMBOL_KIND.Class)
})

test('OTS-U-08: Bash extracts functions and top-level export/readonly/plain variables', async () => {
  const sh = [
    'export API_URL="http://localhost"',
    'readonly MAX_RETRY=3',
    'count=0',
    'deploy_app() {',
    '  local tmp=1',
    '  echo "$tmp"',
    '}',
    'function cleanup_all {',
    '  echo done',
    '}'
  ].join('\n')

  const result = await parseCode('bash', sh)
  assert.equal(findByName(result.items, 'API_URL')?.kind, OUTLINE_SYMBOL_KIND.Constant)
  assert.equal(findByName(result.items, 'MAX_RETRY')?.kind, OUTLINE_SYMBOL_KIND.Constant)
  assert.equal(findByName(result.items, 'count')?.kind, OUTLINE_SYMBOL_KIND.Variable)
  assert.equal(findByName(result.items, 'deploy_app')?.kind, OUTLINE_SYMBOL_KIND.Function)
  assert.equal(findByName(result.items, 'cleanup_all')?.kind, OUTLINE_SYMBOL_KIND.Function)
  assert.equal(findByName(result.items, 'tmp'), undefined, 'function-local variable must not leak to top-level')
})

test('OTS-U-09: maxSymbols cap truncates breadth-first while preserving totalCount', async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `void fn_${i}() {}`)
  const result = await parseCode('cpp', lines.join('\n'), 10)
  assert.equal(result.truncated, true)
  assert.equal(result.totalCount, 30)
  assert.equal(result.keptCount, 10)
  assert.equal(result.items.length, 10)
})
