/*
 * SPDX-FileCopyrightText: 2026 OPPO
 * SPDX-License-Identifier: Apache-2.0
 */

// Pure Tree-sitter CST/AST symbol walker for Phase 1 languages
// (C++, C, Python, Rust, Go, Java, Bash/Shell).
//
// Deliberately avoids runtime TypeScript `enum` imports and Electron imports
// so `node --experimental-strip-types` unit tests can exercise it directly
// against real `web-tree-sitter` WASM grammars.

export const OUTLINE_SYMBOL_KIND = {
  File: 0,
  Module: 1,
  Namespace: 2,
  Package: 3,
  Class: 4,
  Method: 5,
  Property: 6,
  Field: 7,
  Constructor: 8,
  Enum: 9,
  Interface: 10,
  Function: 11,
  Variable: 12,
  Constant: 13,
  String: 14,
  Number: 15,
  Boolean: 16,
  Array: 17,
  Object: 18,
  Key: 19,
  Null: 20,
  EnumMember: 21,
  Struct: 22,
  Event: 23,
  Operator: 24,
  TypeParameter: 25,
  Macro: 26,
  TypeAlias: 27
} as const

export type OutlineSymbolKindValue = (typeof OUTLINE_SYMBOL_KIND)[keyof typeof OUTLINE_SYMBOL_KIND]

export type TreeSitterOutlineLanguage =
  | 'cpp'
  | 'c'
  | 'python'
  | 'rust'
  | 'go'
  | 'java'
  | 'bash'

export const TREE_SITTER_LANGUAGES: readonly TreeSitterOutlineLanguage[] = [
  'cpp',
  'c',
  'python',
  'rust',
  'go',
  'java',
  'bash'
]

export const TREE_SITTER_EXTENSION_TO_LANG: Record<string, TreeSitterOutlineLanguage> = {
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  h: 'cpp',
  inl: 'cpp',
  tpp: 'cpp',
  ipp: 'cpp',
  c: 'c',
  py: 'python',
  pyw: 'python',
  pyi: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash'
}

export const TREE_SITTER_OUTLINE_MAX_LINES = 100_000
export const TREE_SITTER_OUTLINE_SYMBOL_CAP = 5000

export interface OutlineSymbolNode {
  name: string
  detail?: string
  kind: number
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
  children: OutlineSymbolNode[]
  depth: number
}

export interface TreeSitterOutlineResult {
  items: OutlineSymbolNode[]
  totalCount: number
  keptCount: number
  truncated: boolean
}

/** Structural subset of `web-tree-sitter`'s `Node` interface needed by the walker. */
export interface SyntaxNodeLike {
  readonly type: string
  readonly text: string
  readonly isNamed: boolean
  readonly startPosition: { row: number; column: number }
  readonly endPosition: { row: number; column: number }
  readonly namedChildCount: number
  readonly childCount: number
  namedChild(index: number): SyntaxNodeLike | null
  child(index: number): SyntaxNodeLike | null
  childForFieldName(fieldName: string): SyntaxNodeLike | null
  childrenForFieldName(fieldName: string): Array<SyntaxNodeLike | null>
  descendantsOfType?(types: string | string[]): Array<SyntaxNodeLike | null>
}

export function getOutlineExtension(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

export function resolveTreeSitterLanguage(filePath: string): TreeSitterOutlineLanguage | null {
  const ext = getOutlineExtension(filePath)
  return ext ? (TREE_SITTER_EXTENSION_TO_LANG[ext] ?? null) : null
}

function compactText(text: string | null | undefined, maxLen = 64): string | undefined {
  if (!text) return undefined
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return undefined
  if (normalized.length <= maxLen) return normalized
  return `${normalized.slice(0, maxLen - 1)}…`
}

function namedChildren(node: SyntaxNodeLike): SyntaxNodeLike[] {
  const out: SyntaxNodeLike[] = []
  for (let i = 0; i < node.namedChildCount; i += 1) {
    const child = node.namedChild(i)
    if (child) out.push(child)
  }
  return out
}

function allChildren(node: SyntaxNodeLike): SyntaxNodeLike[] {
  const out: SyntaxNodeLike[] = []
  for (let i = 0; i < node.childCount; i += 1) {
    const child = node.child(i)
    if (child) out.push(child)
  }
  return out
}

function makeItem(
  name: string,
  kind: number,
  rangeNode: SyntaxNodeLike,
  depth: number,
  options?: {
    detail?: string
    children?: OutlineSymbolNode[]
    selectionNode?: SyntaxNodeLike | null
  }
): OutlineSymbolNode {
  const anchor = options?.selectionNode ?? rangeNode
  return {
    name,
    ...(options?.detail ? { detail: options.detail } : {}),
    kind,
    startLine: anchor.startPosition.row + 1,
    startColumn: anchor.startPosition.column + 1,
    endLine: Math.max(anchor.startPosition.row + 1, rangeNode.endPosition.row + 1),
    endColumn: rangeNode.endPosition.column + 1,
    children: options?.children ?? [],
    depth
  }
}

function countAllSymbols(items: OutlineSymbolNode[]): number {
  let count = 0
  for (const item of items) {
    count += 1 + countAllSymbols(item.children)
  }
  return count
}

function countPerDepth(items: OutlineSymbolNode[], counts: number[]): void {
  for (const item of items) {
    counts[item.depth] = (counts[item.depth] ?? 0) + 1
    countPerDepth(item.children, counts)
  }
}

function truncateOutlineTree(
  items: OutlineSymbolNode[],
  cap: number
): TreeSitterOutlineResult {
  const totalCount = countAllSymbols(items)
  if (totalCount <= cap || cap <= 0) {
    return { items, totalCount, keptCount: totalCount, truncated: false }
  }

  const perDepth: number[] = []
  countPerDepth(items, perDepth)

  let cumulative = 0
  let fullDepth = -1
  for (let d = 0; d < perDepth.length; d += 1) {
    const levelCount = perDepth[d] ?? 0
    if (cumulative + levelCount > cap) break
    cumulative += levelCount
    fullDepth = d
  }
  let partialBudget = cap - cumulative
  const partialDepth = fullDepth + 1

  const rebuild = (list: OutlineSymbolNode[]): OutlineSymbolNode[] => {
    const kept: OutlineSymbolNode[] = []
    for (const item of list) {
      if (item.depth > partialDepth) continue
      if (item.depth === partialDepth) {
        if (partialBudget <= 0) continue
        partialBudget -= 1
        kept.push(item.children.length > 0 ? { ...item, children: [] } : item)
        continue
      }
      const children = rebuild(item.children)
      kept.push(children === item.children ? item : { ...item, children })
    }
    return kept
  }

  const truncatedItems = rebuild(items)
  return {
    items: truncatedItems,
    totalCount,
    keptCount: countAllSymbols(truncatedItems),
    truncated: true
  }
}

// ---------------------------------------------------------------------------
// C / C++ Walker
// ---------------------------------------------------------------------------

interface CppContext {
  isCpp: boolean
  enclosingTypeName?: string
  inClassBody: boolean
}

function hasTypeQualifier(node: SyntaxNodeLike, target: string): boolean {
  for (const child of namedChildren(node)) {
    if (child.type === 'type_qualifier' && child.text.trim() === target) {
      return true
    }
  }
  return false
}

function isConstOrConstexprDecl(node: SyntaxNodeLike): boolean {
  for (const child of namedChildren(node)) {
    if (child.type === 'type_qualifier') {
      const t = child.text.trim()
      if (t === 'const' || t === 'constexpr' || t === 'constinit') return true
    }
  }
  return false
}

function findFunctionDeclarator(node: SyntaxNodeLike | null): SyntaxNodeLike | null {
  if (!node) return null
  if (node.type === 'function_declarator') return node
  const wrapperTypes = new Set([
    'pointer_declarator',
    'reference_declarator',
    'abstract_pointer_declarator',
    'parenthesized_declarator',
    'attributed_declarator',
    'init_declarator'
  ])
  if (wrapperTypes.has(node.type)) {
    const inner = node.childForFieldName('declarator')
    if (inner) return findFunctionDeclarator(inner)
    for (const child of namedChildren(node)) {
      const found = findFunctionDeclarator(child)
      if (found) return found
    }
  }
  return null
}

function extractDeclaratorIdentifier(node: SyntaxNodeLike | null): {
  name: string
  selectionNode: SyntaxNodeLike
  isDestructor: boolean
  isOperator: boolean
  isQualified: boolean
  simpleName: string
  scopeName?: string
} | null {
  if (!node) return null

  switch (node.type) {
    case 'identifier':
    case 'field_identifier':
    case 'type_identifier':
      return {
        name: node.text.trim(),
        selectionNode: node,
        isDestructor: false,
        isOperator: false,
        isQualified: false,
        simpleName: node.text.trim()
      }
    case 'destructor_name': {
      const text = node.text.trim()
      return {
        name: text,
        selectionNode: node,
        isDestructor: true,
        isOperator: false,
        isQualified: false,
        simpleName: text
      }
    }
    case 'operator_name':
    case 'operator_cast': {
      const text = node.text.replace(/\s+/g, ' ').trim()
      return {
        name: text,
        selectionNode: node,
        isDestructor: false,
        isOperator: true,
        isQualified: false,
        simpleName: text
      }
    }
    case 'qualified_identifier': {
      const fullName = node.text.replace(/\s+/g, '').trim()
      const nameNode = node.childForFieldName('name')
      const scopeNode = node.childForFieldName('scope')
      const leaf = nameNode ? extractDeclaratorIdentifier(nameNode) : null
      const simpleName = leaf?.simpleName ?? fullName.slice(fullName.lastIndexOf('::') + 2)
      const scopeBase = scopeNode ? scopeNode.text.replace(/<[^>]*>/g, '').trim() : undefined
      // For nested qualified names like a::b::Widget<T>::Widget, derive immediate scope
      const parts = fullName.split('::')
      const immediateScope = parts.length >= 2 ? parts[parts.length - 2].replace(/<.*$/, '') : scopeBase
      return {
        name: fullName,
        selectionNode: node,
        isDestructor: Boolean(leaf?.isDestructor || simpleName.startsWith('~')),
        isOperator: Boolean(leaf?.isOperator || simpleName.startsWith('operator')),
        isQualified: true,
        simpleName,
        scopeName: immediateScope
      }
    }
    case 'template_function': {
      const nameNode = node.childForFieldName('name')
      const inner = extractDeclaratorIdentifier(nameNode)
      if (!inner) return null
      return { ...inner, selectionNode: node }
    }
    case 'init_declarator':
    case 'pointer_declarator':
    case 'reference_declarator':
    case 'array_declarator':
    case 'parenthesized_declarator':
    case 'attributed_declarator':
    case 'function_declarator': {
      const inner = node.childForFieldName('declarator')
      if (inner) return extractDeclaratorIdentifier(inner)
      for (const child of namedChildren(node)) {
        if (child.type === 'parameter_list' || child.type === 'type_qualifier') continue
        const found = extractDeclaratorIdentifier(child)
        if (found) return found
      }
      return null
    }
    case 'structured_binding_declarator': {
      const text = compactText(node.text, 48)
      if (!text) return null
      return {
        name: text,
        selectionNode: node,
        isDestructor: false,
        isOperator: false,
        isQualified: false,
        simpleName: text
      }
    }
    default:
      return null
  }
}

function extractTrailingReturnType(fnDecl: SyntaxNodeLike): string | undefined {
  for (const child of namedChildren(fnDecl)) {
    if (child.type === 'trailing_return_type') {
      return compactText(child.text, 48)
    }
  }
  return undefined
}

function buildCppFunctionDetail(
  typeNode: SyntaxNodeLike | null,
  fnDecl: SyntaxNodeLike,
  templatePrefix?: string
): string | undefined {
  const paramsNode = fnDecl.childForFieldName('parameters')
  const params = paramsNode ? compactText(paramsNode.text, 42) : undefined
  const trailing = extractTrailingReturnType(fnDecl)
  const retType = trailing ?? (typeNode ? compactText(typeNode.text, 32) : undefined)
  const parts: string[] = []
  if (templatePrefix) parts.push(templatePrefix)
  if (retType) parts.push(retType)
  if (params) parts.push(params)
  return compactText(parts.join(' '), 72)
}

function classifyCppFunctionKind(
  info: NonNullable<ReturnType<typeof extractDeclaratorIdentifier>>,
  ctx: CppContext
): number {
  if (info.isOperator) return OUTLINE_SYMBOL_KIND.Operator
  if (info.isDestructor) return OUTLINE_SYMBOL_KIND.Method
  if (ctx.inClassBody && ctx.enclosingTypeName && info.simpleName === ctx.enclosingTypeName) {
    return OUTLINE_SYMBOL_KIND.Constructor
  }
  if (info.isQualified && info.scopeName && info.simpleName === info.scopeName) {
    return OUTLINE_SYMBOL_KIND.Constructor
  }
  if (ctx.inClassBody || (ctx.isCpp && info.isQualified)) {
    return OUTLINE_SYMBOL_KIND.Method
  }
  return OUTLINE_SYMBOL_KIND.Function
}

function extractCppEnumItems(
  enumNode: SyntaxNodeLike,
  depth: number,
  overrideName?: string,
  rangeNode?: SyntaxNodeLike
): OutlineSymbolNode | null {
  const body = enumNode.childForFieldName('body')
  const nameNode = enumNode.childForFieldName('name')
  const rawName = overrideName ?? nameNode?.text.trim()
  if (!body && !overrideName) {
    // Forward enum declaration without body
    return null
  }
  const name = rawName || '(anonymous enum)'
  const isEnumClass = allChildren(enumNode).some((c) => !c.isNamed && (c.text === 'class' || c.text === 'struct'))
  const baseNode = enumNode.childForFieldName('base')
  const detailParts: string[] = []
  if (isEnumClass) detailParts.push('enum class')
  if (baseNode) detailParts.push(`: ${baseNode.text.trim()}`)
  const detail = compactText(detailParts.join(' '), 48)

  const children: OutlineSymbolNode[] = []
  if (body) {
    for (const child of namedChildren(body)) {
      if (child.type === 'enumerator') {
        const enumName = child.childForFieldName('name')
        const enumVal = child.childForFieldName('value')
        if (enumName?.text.trim()) {
          children.push(
            makeItem(enumName.text.trim(), OUTLINE_SYMBOL_KIND.EnumMember, child, depth + 1, {
              selectionNode: enumName,
              detail: enumVal ? compactText(`= ${enumVal.text}`, 40) : undefined
            })
          )
        }
      }
    }
  }

  return makeItem(name, OUTLINE_SYMBOL_KIND.Enum, rangeNode ?? enumNode, depth, {
    selectionNode: nameNode ?? enumNode,
    detail,
    children
  })
}

function extractCppAggregateDetail(node: SyntaxNodeLike, templatePrefix?: string): string | undefined {
  const parts: string[] = []
  if (templatePrefix) parts.push(templatePrefix)
  for (const child of namedChildren(node)) {
    if (child.type === 'base_class_clause') {
      const baseText = compactText(child.text, 48)
      if (baseText) parts.push(baseText)
    }
  }
  return compactText(parts.join(' '), 64)
}

function extractCppAggregateItem(
  specNode: SyntaxNodeLike,
  depth: number,
  ctx: CppContext,
  options?: {
    overrideName?: string
    rangeNode?: SyntaxNodeLike
    templatePrefix?: string
  }
): OutlineSymbolNode | null {
  const body = specNode.childForFieldName('body')
  if (!body) {
    // Elaborated type specifier or forward declaration without body
    return null
  }
  const nameNode = specNode.childForFieldName('name')
  const isClass = specNode.type === 'class_specifier'
  const isUnion = specNode.type === 'union_specifier'
  const fallbackAnon = isClass ? '(anonymous class)' : isUnion ? '(anonymous union)' : '(anonymous struct)'
  const name = options?.overrideName ?? (nameNode?.text.trim() || fallbackAnon)
  const kind = isClass ? OUTLINE_SYMBOL_KIND.Class : OUTLINE_SYMBOL_KIND.Struct
  const detailPrefix = isUnion ? 'union' : undefined
  const baseDetail = extractCppAggregateDetail(specNode, options?.templatePrefix)
  const detail = compactText([detailPrefix, baseDetail].filter(Boolean).join(' '), 64)

  const childCtx: CppContext = {
    isCpp: ctx.isCpp,
    enclosingTypeName: nameNode?.text.trim() || options?.overrideName,
    inClassBody: true
  }
  const children = walkCppNodeList(body, depth + 1, childCtx)

  return makeItem(name, kind, options?.rangeNode ?? specNode, depth, {
    selectionNode: nameNode ?? specNode,
    detail,
    children
  })
}

function handleCppMacroExportedClass(
  fnDefNode: SyntaxNodeLike,
  depth: number,
  ctx: CppContext,
  rangeNode: SyntaxNodeLike,
  templatePrefix?: string
): OutlineSymbolNode | null {
  // Tree-sitter-cpp parses `class EXPORT_MACRO Foo final : public Base { ... }`
  // as a `function_definition` whose `type` is a bodyless `class_specifier` /
  // `struct_specifier` / `union_specifier`, `declarator` is a plain `identifier`
  // (NOT a `function_declarator`), and `body` is a `compound_statement`.
  const typeNode = fnDefNode.childForFieldName('type')
  const declNode = fnDefNode.childForFieldName('declarator')
  const bodyNode = fnDefNode.childForFieldName('body')
  if (!typeNode || !declNode || !bodyNode) return null
  if (
    typeNode.type !== 'class_specifier' &&
    typeNode.type !== 'struct_specifier' &&
    typeNode.type !== 'union_specifier'
  ) {
    return null
  }
  if (typeNode.childForFieldName('body')) return null
  if (findFunctionDeclarator(declNode)) return null
  if (declNode.type !== 'identifier' && declNode.type !== 'type_identifier') return null
  if (bodyNode.type !== 'compound_statement') return null

  const className = declNode.text.trim()
  if (!className) return null
  const isClass = typeNode.type === 'class_specifier'
  const isUnion = typeNode.type === 'union_specifier'
  const kind = isClass ? OUTLINE_SYMBOL_KIND.Class : OUTLINE_SYMBOL_KIND.Struct

  const childCtx: CppContext = {
    isCpp: ctx.isCpp,
    enclosingTypeName: className,
    inClassBody: true
  }
  const children = walkCppNodeList(bodyNode, depth + 1, childCtx)
  const detail = compactText([isUnion ? 'union' : undefined, templatePrefix].filter(Boolean).join(' '), 48)

  return makeItem(className, kind, rangeNode, depth, {
    selectionNode: declNode,
    detail,
    children
  })
}

function extractCppDeclarationItems(
  node: SyntaxNodeLike,
  depth: number,
  ctx: CppContext,
  rangeNode: SyntaxNodeLike,
  templatePrefix?: string
): OutlineSymbolNode[] {
  const results: OutlineSymbolNode[] = []
  const typeNode = node.childForFieldName('type')
  const declarators = node
    .childrenForFieldName('declarator')
    .filter((d): d is SyntaxNodeLike => d !== null)

  // Nested aggregate/enum definition inside a declaration or field_declaration
  // e.g. `struct Inner { int z; };` or `enum Mode { A, B } mode_;`
  if (typeNode) {
    if (
      typeNode.type === 'class_specifier' ||
      typeNode.type === 'struct_specifier' ||
      typeNode.type === 'union_specifier'
    ) {
      const agg = extractCppAggregateItem(typeNode, depth, ctx, {
        rangeNode: declarators.length === 0 ? rangeNode : typeNode,
        templatePrefix
      })
      if (agg) results.push(agg)
    } else if (typeNode.type === 'enum_specifier') {
      const en = extractCppEnumItems(typeNode, depth, undefined, declarators.length === 0 ? rangeNode : typeNode)
      if (en) results.push(en)
    }
  }

  if (declarators.length === 0) return results

  const isConst = isConstOrConstexprDecl(node)
  const typeDetail = typeNode ? compactText(typeNode.text, 40) : undefined

  for (const decl of declarators) {
    const fnDecl = findFunctionDeclarator(decl)
    if (fnDecl) {
      const info = extractDeclaratorIdentifier(fnDecl)
      if (!info || !info.name) continue
      const kind = classifyCppFunctionKind(info, ctx)
      const detail = buildCppFunctionDetail(typeNode, fnDecl, templatePrefix)
      results.push(
        makeItem(info.name, kind, rangeNode, depth, {
          selectionNode: info.selectionNode,
          detail
        })
      )
      continue
    }

    const info = extractDeclaratorIdentifier(decl)
    if (!info || !info.name) continue
    const kind = isConst
      ? OUTLINE_SYMBOL_KIND.Constant
      : ctx.inClassBody
        ? OUTLINE_SYMBOL_KIND.Field
        : OUTLINE_SYMBOL_KIND.Variable

    let detail = typeDetail
    const bitfield = namedChildren(node).find((c) => c.type === 'bitfield_clause')
    if (bitfield && declarators.length === 1) {
      detail = compactText([typeDetail, bitfield.text.trim()].filter(Boolean).join(' '), 48)
    }
    if (templatePrefix) {
      detail = compactText([templatePrefix, detail].filter(Boolean).join(' '), 56)
    }

    results.push(
      makeItem(info.name, kind, rangeNode, depth, {
        selectionNode: info.selectionNode,
        detail
      })
    )
  }

  return results
}

function extractCppTypeDefinition(
  node: SyntaxNodeLike,
  depth: number,
  ctx: CppContext
): OutlineSymbolNode[] {
  const results: OutlineSymbolNode[] = []
  const typeNode = node.childForFieldName('type')
  const declarators = node
    .childrenForFieldName('declarator')
    .filter((d): d is SyntaxNodeLike => d !== null)

  const aliasNames = declarators
    .map((d) => extractDeclaratorIdentifier(d))
    .filter((x): x is NonNullable<typeof x> => x !== null && Boolean(x.name))

  if (typeNode && (typeNode.type === 'struct_specifier' || typeNode.type === 'union_specifier' || typeNode.type === 'class_specifier')) {
    const hasBody = Boolean(typeNode.childForFieldName('body'))
    const tagName = typeNode.childForFieldName('name')?.text.trim()
    if (hasBody) {
      if (!tagName && aliasNames.length === 1) {
        // `typedef struct { ... } Foo_t;` -> emit Struct `Foo_t` directly with its fields
        const agg = extractCppAggregateItem(typeNode, depth, ctx, {
          overrideName: aliasNames[0].name,
          rangeNode: node
        })
        if (agg) results.push(agg)
        return results
      }
      // Named tag + typedef alias -> emit both the Struct/Union and the TypeAlias(es)
      const agg = extractCppAggregateItem(typeNode, depth, ctx)
      if (agg) results.push(agg)
      const targetLabel = tagName
        ? `${typeNode.type.replace('_specifier', '')} ${tagName}`
        : typeNode.type.replace('_specifier', '')
      for (const alias of aliasNames) {
        if (alias.name === tagName) continue
        results.push(
          makeItem(alias.name, OUTLINE_SYMBOL_KIND.TypeAlias, node, depth, {
            selectionNode: alias.selectionNode,
            detail: targetLabel
          })
        )
      }
      return results
    }
  }

  if (typeNode && typeNode.type === 'enum_specifier') {
    const hasBody = Boolean(typeNode.childForFieldName('body'))
    const tagName = typeNode.childForFieldName('name')?.text.trim()
    if (hasBody) {
      if (!tagName && aliasNames.length === 1) {
        const en = extractCppEnumItems(typeNode, depth, aliasNames[0].name, node)
        if (en) results.push(en)
        return results
      }
      const en = extractCppEnumItems(typeNode, depth)
      if (en) results.push(en)
      const targetLabel = tagName ? `enum ${tagName}` : 'enum'
      for (const alias of aliasNames) {
        if (alias.name === tagName) continue
        results.push(
          makeItem(alias.name, OUTLINE_SYMBOL_KIND.TypeAlias, node, depth, {
            selectionNode: alias.selectionNode,
            detail: targetLabel
          })
        )
      }
      return results
    }
  }

  const targetText = typeNode ? compactText(typeNode.text, 48) : undefined
  for (const alias of aliasNames) {
    results.push(
      makeItem(alias.name, OUTLINE_SYMBOL_KIND.TypeAlias, node, depth, {
        selectionNode: alias.selectionNode,
        detail: targetText
      })
    )
  }
  return results
}

function walkCppNode(
  node: SyntaxNodeLike,
  depth: number,
  ctx: CppContext,
  overrideRange?: SyntaxNodeLike,
  templatePrefix?: string
): OutlineSymbolNode[] {
  const rangeNode = overrideRange ?? node

  switch (node.type) {
    case 'preproc_def': {
      const nameNode = node.childForFieldName('name')
      const valNode = node.childForFieldName('value')
      const name = nameNode?.text.trim()
      if (!name) return []
      return [
        makeItem(name, OUTLINE_SYMBOL_KIND.Macro, node, depth, {
          selectionNode: nameNode,
          detail: compactText(valNode?.text, 48)
        })
      ]
    }
    case 'preproc_function_def': {
      const nameNode = node.childForFieldName('name')
      const paramsNode = node.childForFieldName('parameters')
      const valNode = node.childForFieldName('value')
      const name = nameNode?.text.trim()
      if (!name) return []
      const params = paramsNode ? compactText(paramsNode.text, 36) : '()'
      const val = compactText(valNode?.text, 36)
      const detail = compactText(val ? `${params} ${val}` : params, 64)
      return [
        makeItem(name, OUTLINE_SYMBOL_KIND.Macro, node, depth, {
          selectionNode: nameNode,
          detail
        })
      ]
    }
    case 'preproc_ifdef':
    case 'preproc_else':
    case 'preproc_elif': {
      return walkCppNodeList(node, depth, ctx)
    }
    case 'preproc_if': {
      const cond = node.childForFieldName('condition')?.text.trim()
      if (cond === '0') {
        // Skip disabled `#if 0` branch, but still traverse `#else` / `#elif`.
        const out: OutlineSymbolNode[] = []
        for (const child of namedChildren(node)) {
          if (child.type === 'preproc_else' || child.type === 'preproc_elif') {
            out.push(...walkCppNode(child, depth, ctx))
          }
        }
        return out
      }
      return walkCppNodeList(node, depth, ctx)
    }
    case 'linkage_specification': {
      const body = node.childForFieldName('body')
      if (!body) return []
      if (body.type === 'declaration_list') {
        return walkCppNodeList(body, depth, ctx)
      }
      return walkCppNode(body, depth, ctx)
    }
    case 'namespace_definition': {
      const nameNode = node.childForFieldName('name')
      const body = node.childForFieldName('body')
      const name = nameNode?.text.replace(/\s+/g, '').trim() || '(anonymous namespace)'
      const isInline = allChildren(node).some((c) => !c.isNamed && c.text === 'inline')
      const children = body ? walkCppNodeList(body, depth + 1, { isCpp: ctx.isCpp, inClassBody: false }) : []
      return [
        makeItem(name, OUTLINE_SYMBOL_KIND.Namespace, rangeNode, depth, {
          selectionNode: nameNode ?? node,
          detail: isInline ? 'inline' : undefined,
          children
        })
      ]
    }
    case 'namespace_alias_definition': {
      const nameNode = node.childForFieldName('name')
      const name = nameNode?.text.trim()
      if (!name) return []
      const childrenNodes = namedChildren(node)
      const targetNode = childrenNodes[childrenNodes.length - 1]
      const targetText = targetNode && targetNode !== nameNode ? compactText(targetNode.text, 48) : undefined
      return [
        makeItem(name, OUTLINE_SYMBOL_KIND.Namespace, rangeNode, depth, {
          selectionNode: nameNode,
          detail: targetText ? `= ${targetText}` : 'alias'
        })
      ]
    }
    case 'template_declaration': {
      const paramsNode = node.childForFieldName('parameters')
      const nextTemplatePrefix = compactText(paramsNode?.text, 40) ?? 'template'
      const out: OutlineSymbolNode[] = []
      for (const child of namedChildren(node)) {
        if (child === paramsNode || child.type === 'requires_clause') continue
        out.push(...walkCppNode(child, depth, ctx, rangeNode, nextTemplatePrefix))
      }
      return out
    }
    case 'concept_definition': {
      const nameNode = node.childForFieldName('name')
      const name = nameNode?.text.trim()
      if (!name) return []
      return [
        makeItem(name, OUTLINE_SYMBOL_KIND.Interface, rangeNode, depth, {
          selectionNode: nameNode,
          detail: compactText(['concept', templatePrefix].filter(Boolean).join(' '), 48)
        })
      ]
    }
    case 'class_specifier':
    case 'struct_specifier':
    case 'union_specifier': {
      const item = extractCppAggregateItem(node, depth, ctx, { rangeNode, templatePrefix })
      return item ? [item] : []
    }
    case 'enum_specifier': {
      const item = extractCppEnumItems(node, depth, undefined, rangeNode)
      return item ? [item] : []
    }
    case 'type_definition': {
      return extractCppTypeDefinition(node, depth, ctx)
    }
    case 'alias_declaration': {
      const nameNode = node.childForFieldName('name')
      const typeNode = node.childForFieldName('type')
      const name = nameNode?.text.trim()
      if (!name) return []
      const detail = compactText(
        [templatePrefix, typeNode ? typeNode.text : undefined].filter(Boolean).join(' = '),
        64
      )
      return [
        makeItem(name, OUTLINE_SYMBOL_KIND.TypeAlias, rangeNode, depth, {
          selectionNode: nameNode,
          detail
        })
      ]
    }
    case 'function_definition': {
      // Recover macro-exported classes (`class EXPORT_API Foo { ... }`)
      const macroClass = handleCppMacroExportedClass(node, depth, ctx, rangeNode, templatePrefix)
      if (macroClass) return [macroClass]

      const typeNode = node.childForFieldName('type')
      const declNode = node.childForFieldName('declarator')
      const fnDecl = findFunctionDeclarator(declNode)
      if (!fnDecl) return []
      const info = extractDeclaratorIdentifier(fnDecl)
      if (!info || !info.name) return []
      const kind = classifyCppFunctionKind(info, ctx)
      const detail = buildCppFunctionDetail(typeNode, fnDecl, templatePrefix)
      return [
        makeItem(info.name, kind, rangeNode, depth, {
          selectionNode: info.selectionNode,
          detail
        })
      ]
    }
    case 'declaration':
    case 'field_declaration': {
      return extractCppDeclarationItems(node, depth, ctx, rangeNode, templatePrefix)
    }
    case 'labeled_statement': {
      // Inside a macro-exported class recovered via `compound_statement`,
      // `public: Widget(int id);` parses as `labeled_statement` whose statement
      // is an `expression_statement` (constructor call syntax) or declaration.
      if (!ctx.inClassBody) return []
      const out: OutlineSymbolNode[] = []
      for (const child of namedChildren(node)) {
        if (child.type === 'statement_identifier') continue
        out.push(...walkCppNode(child, depth, ctx))
      }
      return out
    }
    case 'expression_statement': {
      // Inside a macro-exported class body, a constructor declaration like
      // `Widget(int id);` can parse as `expression_statement > call_expression`.
      if (!ctx.inClassBody || !ctx.enclosingTypeName) return []
      const expr = node.namedChild(0)
      if (expr && expr.type === 'call_expression') {
        const fn = expr.childForFieldName('function')
        const args = expr.childForFieldName('arguments')
        const fnName = fn?.text.trim()
        if (fnName === ctx.enclosingTypeName || fnName === `~${ctx.enclosingTypeName}`) {
          const kind = fnName.startsWith('~') ? OUTLINE_SYMBOL_KIND.Method : OUTLINE_SYMBOL_KIND.Constructor
          return [
            makeItem(fnName, kind, node, depth, {
              selectionNode: fn,
              detail: compactText(args?.text, 48)
            })
          ]
        }
      }
      return []
    }
    case 'ERROR': {
      // Inside a macro-exported class body recovered via `compound_statement`,
      // a declaration-only destructor (`~Widget();`) or ctor (`Widget();`) can
      // wrap its `function_declarator` inside a local `ERROR` node.
      if (!ctx.inClassBody) return []
      const out: OutlineSymbolNode[] = []
      for (const child of namedChildren(node)) {
        if (child.type === 'function_declarator') {
          const info = extractDeclaratorIdentifier(child)
          if (!info || !info.name) continue
          const kind = classifyCppFunctionKind(info, ctx)
          out.push(
            makeItem(info.name, kind, node, depth, {
              selectionNode: info.selectionNode,
              detail: buildCppFunctionDetail(null, child)
            })
          )
        }
      }
      return out
    }
    case 'friend_declaration': {
      return []
    }
    default:
      return []
  }
}

function walkCppNodeList(container: SyntaxNodeLike, depth: number, ctx: CppContext): OutlineSymbolNode[] {
  const items: OutlineSymbolNode[] = []
  for (const child of namedChildren(container)) {
    items.push(...walkCppNode(child, depth, ctx))
  }
  return items
}

// ---------------------------------------------------------------------------
// Python Walker
// ---------------------------------------------------------------------------

function isUpperSnakeCase(name: string): boolean {
  return /^[A-Z][A-Z0-9_]*$/.test(name) && /[A-Z]/.test(name)
}

function extractPythonAssignmentNames(left: SyntaxNodeLike): Array<{ name: string; node: SyntaxNodeLike }> {
  if (left.type === 'identifier') {
    return [{ name: left.text.trim(), node: left }]
  }
  if (left.type === 'pattern_list' || left.type === 'tuple_pattern') {
    const out: Array<{ name: string; node: SyntaxNodeLike }> = []
    for (const child of namedChildren(left)) {
      if (child.type === 'identifier') {
        out.push({ name: child.text.trim(), node: child })
      }
    }
    return out
  }
  return []
}

function walkPythonBlock(
  container: SyntaxNodeLike,
  depth: number,
  inClass: boolean,
  inFunction: boolean
): OutlineSymbolNode[] {
  const items: OutlineSymbolNode[] = []

  for (const child of namedChildren(container)) {
    let target = child
    let rangeNode = child
    if (child.type === 'decorated_definition') {
      const def = child.childForFieldName('definition')
      if (!def) continue
      target = def
      rangeNode = child
    }

    if (target.type === 'class_definition') {
      const nameNode = target.childForFieldName('name')
      const body = target.childForFieldName('body')
      const supers = target.childForFieldName('superclasses')
      const name = nameNode?.text.trim()
      if (!name) continue
      const children = body ? walkPythonBlock(body, depth + 1, true, false) : []
      items.push(
        makeItem(name, OUTLINE_SYMBOL_KIND.Class, rangeNode, depth, {
          selectionNode: nameNode,
          detail: compactText(supers?.text, 48),
          children
        })
      )
      continue
    }

    if (target.type === 'function_definition') {
      const nameNode = target.childForFieldName('name')
      const params = target.childForFieldName('parameters')
      const retType = target.childForFieldName('return_type')
      const body = target.childForFieldName('body')
      const name = nameNode?.text.trim()
      if (!name) continue
      const isAsync = allChildren(target).some((c) => !c.isNamed && c.text === 'async')
      const kind = inClass
        ? (name === '__init__' || name === '__new__' ? OUTLINE_SYMBOL_KIND.Constructor : OUTLINE_SYMBOL_KIND.Method)
        : OUTLINE_SYMBOL_KIND.Function
      const detailParts: string[] = []
      if (isAsync) detailParts.push('async')
      if (params) detailParts.push(params.text)
      if (retType) detailParts.push(`-> ${retType.text}`)
      const children = body ? walkPythonBlock(body, depth + 1, false, true) : []
      items.push(
        makeItem(name, kind, rangeNode, depth, {
          selectionNode: nameNode,
          detail: compactText(detailParts.join(' '), 64),
          children
        })
      )
      continue
    }

    // Module-level or class-level variable / attribute / type-annotated assignment
    if (!inFunction && target.type === 'expression_statement') {
      const expr = target.namedChild(0)
      if (expr && expr.type === 'assignment') {
        const left = expr.childForFieldName('left')
        const typeNode = expr.childForFieldName('type')
        if (!left) continue
        const entries = extractPythonAssignmentNames(left)
        for (const entry of entries) {
          if (!entry.name || entry.name === '_') continue
          const kind = isUpperSnakeCase(entry.name)
            ? OUTLINE_SYMBOL_KIND.Constant
            : inClass
              ? OUTLINE_SYMBOL_KIND.Field
              : OUTLINE_SYMBOL_KIND.Variable
          items.push(
            makeItem(entry.name, kind, target, depth, {
              selectionNode: entry.node,
              detail: typeNode ? compactText(typeNode.text, 40) : undefined
            })
          )
        }
      }
    }
  }

  return items
}

// ---------------------------------------------------------------------------
// Rust Walker
// ---------------------------------------------------------------------------

function walkRustItems(container: SyntaxNodeLike, depth: number, inImplOrTrait: boolean): OutlineSymbolNode[] {
  const items: OutlineSymbolNode[] = []

  for (const child of namedChildren(container)) {
    switch (child.type) {
      case 'mod_item': {
        const nameNode = child.childForFieldName('name')
        const body = child.childForFieldName('body')
        const name = nameNode?.text.trim()
        if (!name) continue
        const children = body ? walkRustItems(body, depth + 1, false) : []
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Module, child, depth, {
            selectionNode: nameNode,
            children
          })
        )
        break
      }
      case 'struct_item': {
        const nameNode = child.childForFieldName('name')
        const body = child.childForFieldName('body')
        const name = nameNode?.text.trim()
        if (!name) continue
        const children: OutlineSymbolNode[] = []
        if (body && body.type === 'field_declaration_list') {
          for (const field of namedChildren(body)) {
            if (field.type !== 'field_declaration') continue
            const fName = field.childForFieldName('name')
            const fType = field.childForFieldName('type')
            if (!fName?.text.trim()) continue
            children.push(
              makeItem(fName.text.trim(), OUTLINE_SYMBOL_KIND.Field, field, depth + 1, {
                selectionNode: fName,
                detail: compactText(fType?.text, 40)
              })
            )
          }
        }
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Struct, child, depth, {
            selectionNode: nameNode,
            children
          })
        )
        break
      }
      case 'enum_item': {
        const nameNode = child.childForFieldName('name')
        const body = child.childForFieldName('body')
        const name = nameNode?.text.trim()
        if (!name) continue
        const children: OutlineSymbolNode[] = []
        if (body) {
          for (const variant of namedChildren(body)) {
            if (variant.type !== 'enum_variant') continue
            const vName = variant.childForFieldName('name')
            const vBody = variant.childForFieldName('body')
            if (!vName?.text.trim()) continue
            children.push(
              makeItem(vName.text.trim(), OUTLINE_SYMBOL_KIND.EnumMember, variant, depth + 1, {
                selectionNode: vName,
                detail: compactText(vBody?.text, 40)
              })
            )
          }
        }
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Enum, child, depth, {
            selectionNode: nameNode,
            children
          })
        )
        break
      }
      case 'trait_item': {
        const nameNode = child.childForFieldName('name')
        const body = child.childForFieldName('body')
        const name = nameNode?.text.trim()
        if (!name) continue
        const children = body ? walkRustItems(body, depth + 1, true) : []
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Interface, child, depth, {
            selectionNode: nameNode,
            children
          })
        )
        break
      }
      case 'impl_item': {
        const traitNode = child.childForFieldName('trait')
        const typeNode = child.childForFieldName('type')
        const body = child.childForFieldName('body')
        const typeText = compactText(typeNode?.text, 48)
        if (!typeText) continue
        const traitText = compactText(traitNode?.text, 40)
        const name = traitText ? `impl ${traitText} for ${typeText}` : `impl ${typeText}`
        const children = body ? walkRustItems(body, depth + 1, true) : []
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Class, child, depth, {
            selectionNode: typeNode ?? child,
            children
          })
        )
        break
      }
      case 'function_item':
      case 'function_signature_item': {
        const nameNode = child.childForFieldName('name')
        const params = child.childForFieldName('parameters')
        const retType = child.childForFieldName('return_type')
        const name = nameNode?.text.trim()
        if (!name) continue
        const detail = compactText(
          [params?.text, retType ? `-> ${retType.text}` : undefined].filter(Boolean).join(' '),
          64
        )
        items.push(
          makeItem(
            name,
            inImplOrTrait ? OUTLINE_SYMBOL_KIND.Method : OUTLINE_SYMBOL_KIND.Function,
            child,
            depth,
            { selectionNode: nameNode, detail }
          )
        )
        break
      }
      case 'type_item':
      case 'associated_type': {
        const nameNode = child.childForFieldName('name')
        const typeNode = child.childForFieldName('type')
        const name = nameNode?.text.trim()
        if (!name) continue
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.TypeAlias, child, depth, {
            selectionNode: nameNode,
            detail: compactText(typeNode?.text, 48)
          })
        )
        break
      }
      case 'const_item': {
        const nameNode = child.childForFieldName('name')
        const typeNode = child.childForFieldName('type')
        const name = nameNode?.text.trim()
        if (!name) continue
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Constant, child, depth, {
            selectionNode: nameNode,
            detail: compactText(typeNode?.text, 40)
          })
        )
        break
      }
      case 'static_item': {
        const nameNode = child.childForFieldName('name')
        const typeNode = child.childForFieldName('type')
        const name = nameNode?.text.trim()
        if (!name) continue
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Variable, child, depth, {
            selectionNode: nameNode,
            detail: compactText(typeNode?.text, 40)
          })
        )
        break
      }
      case 'macro_definition': {
        const nameNode = child.childForFieldName('name')
        const name = nameNode?.text.trim()
        if (!name) continue
        items.push(
          makeItem(`${name}!`, OUTLINE_SYMBOL_KIND.Macro, child, depth, {
            selectionNode: nameNode,
            detail: 'macro_rules!'
          })
        )
        break
      }
      default:
        break
    }
  }

  return items
}

// ---------------------------------------------------------------------------
// Go Walker
// ---------------------------------------------------------------------------

function walkGoFile(root: SyntaxNodeLike): OutlineSymbolNode[] {
  const items: OutlineSymbolNode[] = []

  for (const child of namedChildren(root)) {
    switch (child.type) {
      case 'package_clause': {
        const pkgNode = namedChildren(child).find((c) => c.type === 'package_identifier')
        if (pkgNode?.text.trim()) {
          items.push(
            makeItem(pkgNode.text.trim(), OUTLINE_SYMBOL_KIND.Package, child, 0, {
              selectionNode: pkgNode
            })
          )
        }
        break
      }
      case 'const_declaration':
      case 'var_declaration': {
        const kind = child.type === 'const_declaration' ? OUTLINE_SYMBOL_KIND.Constant : OUTLINE_SYMBOL_KIND.Variable
        for (const spec of namedChildren(child)) {
          if (spec.type !== 'const_spec' && spec.type !== 'var_spec') continue
          const names = spec.childrenForFieldName('name').filter((n): n is SyntaxNodeLike => n !== null)
          const typeNode = spec.childForFieldName('type')
          for (const n of names) {
            const name = n.text.trim()
            if (!name || name === '_') continue
            items.push(
              makeItem(name, kind, spec, 0, {
                selectionNode: n,
                detail: compactText(typeNode?.text, 40)
              })
            )
          }
        }
        break
      }
      case 'type_declaration': {
        for (const spec of namedChildren(child)) {
          if (spec.type === 'type_alias') {
            const nameNode = spec.childForFieldName('name')
            const typeNode = spec.childForFieldName('type')
            if (nameNode?.text.trim()) {
              items.push(
                makeItem(nameNode.text.trim(), OUTLINE_SYMBOL_KIND.TypeAlias, spec, 0, {
                  selectionNode: nameNode,
                  detail: compactText(typeNode?.text, 48)
                })
              )
            }
            continue
          }
          if (spec.type !== 'type_spec') continue
          const nameNode = spec.childForFieldName('name')
          const typeNode = spec.childForFieldName('type')
          const name = nameNode?.text.trim()
          if (!name) continue

          if (typeNode?.type === 'struct_type') {
            const fieldList = namedChildren(typeNode).find((c) => c.type === 'field_declaration_list')
            const fields: OutlineSymbolNode[] = []
            if (fieldList) {
              for (const field of namedChildren(fieldList)) {
                if (field.type !== 'field_declaration') continue
                const fNames = field.childrenForFieldName('name').filter((n): n is SyntaxNodeLike => n !== null)
                const fType = field.childForFieldName('type')
                if (fNames.length === 0 && fType?.text.trim()) {
                  // Embedded struct field
                  fields.push(
                    makeItem(fType.text.trim(), OUTLINE_SYMBOL_KIND.Field, field, 1, {
                      selectionNode: fType,
                      detail: 'embedded'
                    })
                  )
                } else {
                  for (const fn of fNames) {
                    if (!fn.text.trim()) continue
                    fields.push(
                      makeItem(fn.text.trim(), OUTLINE_SYMBOL_KIND.Field, field, 1, {
                        selectionNode: fn,
                        detail: compactText(fType?.text, 40)
                      })
                    )
                  }
                }
              }
            }
            items.push(
              makeItem(name, OUTLINE_SYMBOL_KIND.Struct, spec, 0, {
                selectionNode: nameNode,
                children: fields
              })
            )
          } else if (typeNode?.type === 'interface_type') {
            const methods: OutlineSymbolNode[] = []
            for (const elem of namedChildren(typeNode)) {
              if (elem.type === 'method_spec' || elem.type === 'method_elem') {
                const mName = elem.childForFieldName('name')
                const mParams = elem.childForFieldName('parameters')
                const mResult = elem.childForFieldName('result')
                if (mName?.text.trim()) {
                  methods.push(
                    makeItem(mName.text.trim(), OUTLINE_SYMBOL_KIND.Method, elem, 1, {
                      selectionNode: mName,
                      detail: compactText([mParams?.text, mResult?.text].filter(Boolean).join(' '), 56)
                    })
                  )
                }
              }
            }
            items.push(
              makeItem(name, OUTLINE_SYMBOL_KIND.Interface, spec, 0, {
                selectionNode: nameNode,
                children: methods
              })
            )
          } else {
            items.push(
              makeItem(name, OUTLINE_SYMBOL_KIND.TypeAlias, spec, 0, {
                selectionNode: nameNode,
                detail: compactText(typeNode?.text, 48)
              })
            )
          }
        }
        break
      }
      case 'function_declaration': {
        const nameNode = child.childForFieldName('name')
        const typeParams = child.childForFieldName('type_parameters')
        const params = child.childForFieldName('parameters')
        const result = child.childForFieldName('result')
        if (!nameNode?.text.trim()) continue
        const detail = compactText(
          [typeParams?.text, params?.text, result?.text].filter(Boolean).join(' '),
          64
        )
        items.push(
          makeItem(nameNode.text.trim(), OUTLINE_SYMBOL_KIND.Function, child, 0, {
            selectionNode: nameNode,
            detail
          })
        )
        break
      }
      case 'method_declaration': {
        const receiver = child.childForFieldName('receiver')
        const nameNode = child.childForFieldName('name')
        const params = child.childForFieldName('parameters')
        const result = child.childForFieldName('result')
        if (!nameNode?.text.trim()) continue
        const recvText = compactText(receiver?.text, 28)
        const detail = compactText([recvText, params?.text, result?.text].filter(Boolean).join(' '), 64)
        items.push(
          makeItem(nameNode.text.trim(), OUTLINE_SYMBOL_KIND.Method, child, 0, {
            selectionNode: nameNode,
            detail
          })
        )
        break
      }
      default:
        break
    }
  }

  return items
}

// ---------------------------------------------------------------------------
// Java Walker
// ---------------------------------------------------------------------------

function hasJavaModifier(node: SyntaxNodeLike, token: string): boolean {
  for (const child of namedChildren(node)) {
    if (child.type === 'modifiers' && new RegExp(`\\b${token}\\b`).test(child.text)) {
      return true
    }
  }
  return false
}

function walkJavaContainer(container: SyntaxNodeLike, depth: number): OutlineSymbolNode[] {
  const items: OutlineSymbolNode[] = []

  for (const child of namedChildren(container)) {
    switch (child.type) {
      case 'package_declaration': {
        const pkgNode = namedChildren(child).find(
          (c) => c.type === 'scoped_identifier' || c.type === 'identifier'
        )
        if (pkgNode?.text.trim()) {
          items.push(
            makeItem(pkgNode.text.trim(), OUTLINE_SYMBOL_KIND.Package, child, depth, {
              selectionNode: pkgNode
            })
          )
        }
        break
      }
      case 'class_declaration':
      case 'record_declaration': {
        const nameNode = child.childForFieldName('name')
        const body = child.childForFieldName('body')
        const name = nameNode?.text.trim()
        if (!name) continue
        const children = body ? walkJavaContainer(body, depth + 1) : []
        const params = child.type === 'record_declaration' ? child.childForFieldName('parameters') : null
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Class, child, depth, {
            selectionNode: nameNode,
            detail: params ? compactText(`record${params.text}`, 56) : undefined,
            children
          })
        )
        break
      }
      case 'interface_declaration':
      case 'annotation_type_declaration': {
        const nameNode = child.childForFieldName('name')
        const body = child.childForFieldName('body')
        const name = nameNode?.text.trim()
        if (!name) continue
        const children = body ? walkJavaContainer(body, depth + 1) : []
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Interface, child, depth, {
            selectionNode: nameNode,
            detail: child.type === 'annotation_type_declaration' ? '@interface' : undefined,
            children
          })
        )
        break
      }
      case 'enum_declaration': {
        const nameNode = child.childForFieldName('name')
        const body = child.childForFieldName('body')
        const name = nameNode?.text.trim()
        if (!name) continue
        const children: OutlineSymbolNode[] = []
        if (body) {
          for (const member of namedChildren(body)) {
            if (member.type === 'enum_constant') {
              const cName = member.childForFieldName('name')
              if (cName?.text.trim()) {
                children.push(
                  makeItem(cName.text.trim(), OUTLINE_SYMBOL_KIND.EnumMember, member, depth + 1, {
                    selectionNode: cName
                  })
                )
              }
            } else if (member.type === 'enum_body_declarations') {
              children.push(...walkJavaContainer(member, depth + 1))
            }
          }
        }
        items.push(
          makeItem(name, OUTLINE_SYMBOL_KIND.Enum, child, depth, {
            selectionNode: nameNode,
            children
          })
        )
        break
      }
      case 'constructor_declaration': {
        const nameNode = child.childForFieldName('name')
        const params = child.childForFieldName('parameters')
        if (!nameNode?.text.trim()) continue
        items.push(
          makeItem(nameNode.text.trim(), OUTLINE_SYMBOL_KIND.Constructor, child, depth, {
            selectionNode: nameNode,
            detail: compactText(params?.text, 56)
          })
        )
        break
      }
      case 'method_declaration':
      case 'annotation_type_element_declaration': {
        const nameNode = child.childForFieldName('name')
        const typeNode = child.childForFieldName('type')
        const params = child.childForFieldName('parameters')
        if (!nameNode?.text.trim()) continue
        items.push(
          makeItem(nameNode.text.trim(), OUTLINE_SYMBOL_KIND.Method, child, depth, {
            selectionNode: nameNode,
            detail: compactText([typeNode?.text, params?.text].filter(Boolean).join(' '), 64)
          })
        )
        break
      }
      case 'field_declaration':
      case 'constant_declaration': {
        const typeNode = child.childForFieldName('type')
        const isConst =
          child.type === 'constant_declaration' ||
          (hasJavaModifier(child, 'static') && hasJavaModifier(child, 'final'))
        const kind = isConst ? OUTLINE_SYMBOL_KIND.Constant : OUTLINE_SYMBOL_KIND.Field
        const declarators = child
          .childrenForFieldName('declarator')
          .filter((d): d is SyntaxNodeLike => d !== null)
        for (const decl of declarators) {
          const vName = decl.childForFieldName('name')
          if (!vName?.text.trim()) continue
          items.push(
            makeItem(vName.text.trim(), kind, child, depth, {
              selectionNode: vName,
              detail: compactText(typeNode?.text, 40)
            })
          )
        }
        break
      }
      default:
        break
    }
  }

  return items
}

// ---------------------------------------------------------------------------
// Bash / Shell Walker
// ---------------------------------------------------------------------------

function walkBashProgram(root: SyntaxNodeLike): OutlineSymbolNode[] {
  const items: OutlineSymbolNode[] = []

  for (const child of namedChildren(root)) {
    if (child.type === 'function_definition') {
      const nameNode = child.childForFieldName('name')
      const name = nameNode?.text.trim()
      if (!name) continue
      items.push(
        makeItem(name, OUTLINE_SYMBOL_KIND.Function, child, 0, {
          selectionNode: nameNode
        })
      )
      continue
    }

    if (child.type === 'variable_assignment') {
      const nameNode = child.childForFieldName('name')
      const name = nameNode?.text.trim()
      if (!name) continue
      const kind = isUpperSnakeCase(name) ? OUTLINE_SYMBOL_KIND.Constant : OUTLINE_SYMBOL_KIND.Variable
      items.push(
        makeItem(name, kind, child, 0, {
          selectionNode: nameNode
        })
      )
      continue
    }

    if (child.type === 'declaration_command') {
      const textStart = child.text.trim()
      const isReadonly = /^readonly\b/.test(textStart) || /^declare\b[^\n]*-[a-zA-Z]*r/.test(textStart)
      const isExport = /^export\b/.test(textStart)
      const keyword = isReadonly ? 'readonly' : isExport ? 'export' : undefined
      for (const sub of namedChildren(child)) {
        if (sub.type === 'variable_assignment') {
          const nameNode = sub.childForFieldName('name')
          const name = nameNode?.text.trim()
          if (!name) continue
          const kind =
            isReadonly || isUpperSnakeCase(name)
              ? OUTLINE_SYMBOL_KIND.Constant
              : OUTLINE_SYMBOL_KIND.Variable
          items.push(
            makeItem(name, kind, child, 0, {
              selectionNode: nameNode,
              detail: keyword
            })
          )
        } else if (sub.type === 'variable_name') {
          const name = sub.text.trim()
          if (!name) continue
          items.push(
            makeItem(name, isReadonly ? OUTLINE_SYMBOL_KIND.Constant : OUTLINE_SYMBOL_KIND.Variable, child, 0, {
              selectionNode: sub,
              detail: keyword
            })
          )
        }
      }
    }
  }

  return items
}

// ---------------------------------------------------------------------------
// Public Entry Point
// ---------------------------------------------------------------------------

export function extractTreeSitterOutline(
  rootNode: SyntaxNodeLike,
  language: TreeSitterOutlineLanguage,
  options?: { maxSymbols?: number }
): TreeSitterOutlineResult {
  let rawItems: OutlineSymbolNode[]
  switch (language) {
    case 'cpp':
      rawItems = walkCppNodeList(rootNode, 0, { isCpp: true, inClassBody: false })
      break
    case 'c':
      rawItems = walkCppNodeList(rootNode, 0, { isCpp: false, inClassBody: false })
      break
    case 'python':
      rawItems = walkPythonBlock(rootNode, 0, false, false)
      break
    case 'rust':
      rawItems = walkRustItems(rootNode, 0, false)
      break
    case 'go':
      rawItems = walkGoFile(rootNode)
      break
    case 'java':
      rawItems = walkJavaContainer(rootNode, 0)
      break
    case 'bash':
      rawItems = walkBashProgram(rootNode)
      break
    default:
      rawItems = []
      break
  }

  const cap = options?.maxSymbols ?? TREE_SITTER_OUTLINE_SYMBOL_CAP
  return truncateOutlineTree(rawItems, cap)
}
