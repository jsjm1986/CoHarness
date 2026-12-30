/** Recording discovery uses only the scenario's own bindings. It never evaluates imports or options. */
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { WEB_TESTS_ROOT } from './web-test-policy.ts'
import { providerRecording } from './web-replay-providers.ts'

/** Repository-relative directory containing the ACP scenario recordings. */
export const ACP_ROOT = 'examples/acp-agent/tests/snapshots'

/** A file read, a request for the newest generation of one role or a standalone corpus reference. */
export interface WebRecordingInput {
  readonly file: string
  readonly mode: 'fixed' | 'role' | 'literal'
  readonly override?: string
  readonly providersOnly?: true
}

type RowIndex = number | 'each' | 'dynamic' | 'property'

interface RowOrigin {
  readonly value: ts.Expression
  readonly index: RowIndex | undefined
  readonly fallback: ts.Expression | undefined
}

// Only a completed statement on the same straight-line path replaces every earlier binding.
function visibleOrigins(read: ts.Identifier, symbol: ts.Symbol, all: readonly RowOrigin[]): readonly RowOrigin[] {
  const at = localStatement(read)
  const decl = symbol.valueDeclaration
  if (!at || !decl || ts.findAncestor(at, node => ts.isIterationStatement(node, false))) return all
  const block = ts.isParameter(decl) && 'body' in decl.parent ? decl.parent.body : localStatement(decl)?.parent
  if (at.parent !== block) return all
  const result: RowOrigin[] = []
  for (const origin of all) {
    const statement = localStatement(origin.value)
    if (!statement || statement.parent !== at.parent || statement === at) return all
    if (statement.end > at.pos) continue
    let write: ts.Node = origin.value.parent
    while (ts.isParenthesizedExpression(write.parent)) write = write.parent
    if (ts.isVariableDeclaration(write) || ts.isExpressionStatement(statement) && write === statement.expression) {
      result.length = 0
    }
    result.push(origin)
  }
  return result
}

// A missing slot survives nested reads until a default or a short-circuit expression consumes it.
const UNKNOWN_PROPERTY = Symbol('unknown property')
type RowValue = ts.Expression | typeof UNKNOWN_PROPERTY | undefined
type Member = ts.PropertyAccessExpression | ts.ElementAccessExpression

interface SlotWrite {
  readonly node: Member
  readonly key: string | undefined
  readonly value: ts.Expression | undefined
  readonly definite: boolean
}

function isObject(value: RowValue): boolean {
  return !!value && value !== UNKNOWN_PROPERTY && (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value))
}

interface SlotEffect {
  readonly key: string | undefined
  readonly value: ts.Expression | undefined
  readonly order: 'direct' | 'possible' | 'unknown'
}

// An inner expression finishes before its parent, even when both end at the same token.
function completionOrder(a: ts.Node, b: ts.Node): number {
  return a.end - b.end || b.pos - a.pos
}

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) node = node.expression
  return node
}

function caughtWithin(node: ts.Node, scope: ts.Node): boolean {
  return !!ts.findAncestor(node, (ancestor) => {
    if (ancestor === scope) return 'quit'
    const parent = ancestor.parent
    return ts.isTryStatement(parent) && parent.tryBlock === ancestor && !!parent.catchClause
  })
}

function referencedValue(node: ts.Identifier, checker: ts.TypeChecker): ts.Symbol | undefined {
  const parent = node.parent
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return checker.getShorthandAssignmentValueSymbol(parent)
  if (ts.isExportSpecifier(parent)) return checker.getExportSpecifierLocalTargetSymbol(parent)
  return checker.getSymbolAtLocation(node)
}

// Type annotations do not read a helper at runtime.
function references(name: ts.Identifier, checker: ts.TypeChecker): ts.Identifier[] | undefined {
  const symbol = checker.getSymbolAtLocation(name)
  if (!symbol) return
  const uses: ts.Identifier[] = []
  function visit(node: ts.Node): void {
    if (ts.isTypeNode(node)) return
    if (ts.isIdentifier(node) && node !== name && node.text === name.text && referencedValue(node, checker) === symbol) {
      uses.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(name.getSourceFile())
  return uses
}

// An uncaught exception ends module evaluation if every call is a standalone synchronous statement.
function mayResumeAfterError(scope: ts.Node, checker: ts.TypeChecker): boolean {
  if (!ts.isFunctionDeclaration(scope) || !scope.name || scope.modifiers?.length || scope.asteriskToken
    || !ts.isSourceFile(scope.parent) || !ts.isExternalModule(scope.parent)) return true
  return references(scope.name, checker)?.some((node) => {
    const call = node.parent
    return !ts.isCallExpression(call) || call.expression !== node || !ts.isExpressionStatement(call.parent)
      || call.parent.parent !== scope.parent
  }) ?? true
}

// A hoisted helper can run before its declaration. Follow local callers and immutable aliases
// until reaching the owning block or a reference whose invocation time is unknown.
function initializedAt(decl: ts.VariableDeclaration, read: ts.Node, checker: ts.TypeChecker): boolean {
  const scope = ts.findAncestor(read, ts.isFunctionLike)
  const owner = ts.findAncestor(decl, ts.isFunctionLike)
  if (!scope || scope === owner) return decl.end <= read.pos
  const block = decl.parent.parent.parent
  if (!ts.isVariableStatement(decl.parent.parent)
    || !(ts.isBlock(block) || ts.isSourceFile(block) && ts.isExternalModule(block))) return false
  const seen = new Set<ts.Identifier>()
  function localBinding(value: ts.Expression): ts.Identifier | undefined {
    const binding = ts.findAncestor(value.parent, node => ts.isVariableDeclaration(node) || ts.isStatement(node))
    if (!binding || !ts.isVariableDeclaration(binding) || !binding.initializer || unwrap(binding.initializer) !== value
      || !ts.isIdentifier(binding.name) || !ts.isVariableDeclarationList(binding.parent)
      || !(binding.parent.flags & ts.NodeFlags.Const)) return
    const statement = binding.parent.parent
    if (ts.isVariableStatement(statement) && statement.parent === block && !statement.modifiers?.length) return binding.name
  }
  function after(name: ts.Identifier): boolean {
    if (seen.has(name)) return true
    seen.add(name)
    return references(name, checker)?.every((use) => {
      const alias = localBinding(use)
      if (alias) return after(alias)
      const caller = ts.findAncestor(use, ts.isFunctionLike)
      return caller && caller !== owner ? available(caller) : decl.end <= use.pos
    }) ?? false
  }
  function available(fn: ts.Node): boolean {
    if (ts.isFunctionDeclaration(fn)) {
      return !!fn.name && fn.parent === block && !fn.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) && after(fn.name)
    }
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false
    const enclosing = ts.findAncestor(fn.parent, ts.isFunctionLike)
    if (enclosing && enclosing !== owner) return available(enclosing)
    if (decl.end <= fn.pos) return true
    const name = localBinding(fn)
    return !!name && after(name)
  }
  return available(scope)
}

// A direct recursive call observes the caller's writes even if the caller catches its errors.
function interruptions(scope: ts.Node, checker: ts.TypeChecker, lengthErrors: ReadonlySet<ts.Node>) {
  const canResume = mayResumeAfterError(scope, checker)
  const names: ts.Identifier[] = []
  if ((ts.isFunctionDeclaration(scope) || ts.isFunctionExpression(scope)) && scope.name) names.push(scope.name)
  const binding = ts.findAncestor(scope, node => ts.isVariableDeclaration(node) || ts.isStatement(node))
  if (binding && ts.isVariableDeclaration(binding) && binding.initializer && unwrap(binding.initializer) === scope
    && ts.isIdentifier(binding.name) && ts.isVariableDeclarationList(binding.parent) && binding.parent.flags & ts.NodeFlags.Const) {
    names.push(binding.name)
  }
  const self = new Set(names.map(name => checker.getSymbolAtLocation(name)))
  const pauses: ts.Node[] = []
  const exits: ts.Node[] = []
  function visit(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return
    if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) pauses.push(node)
    if (ts.isForOfStatement(node) && node.awaitModifier) pauses.push(node.expression, node.statement)
    if (ts.isReturnStatement(node)) exits.push(node)
    if (ts.isThrowStatement(node) || ts.isCallExpression(node) || ts.isNewExpression(node) || lengthErrors.has(node)) {
      const callee = ts.isCallExpression(node) ? unwrap(node.expression) : undefined
      const symbol = callee && ts.isIdentifier(callee) && checker.getSymbolAtLocation(callee)
      if (symbol && self.has(symbol)) pauses.push(node)
      else if (canResume && !caughtWithin(node, scope)) exits.push(node)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(scope, visit)
  return { pauses, observations: pauses.concat(exits) }
}

function directAssignment(write: ts.Node, block: ts.Node): boolean {
  let node = write.parent
  while (ts.isParenthesizedExpression(node) || ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    node = node.parent
  }
  if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent)) node = node.parent.parent
  return (ts.isVariableStatement(node) || ts.isExpressionStatement(node)) && node.parent === block
}

function propertyKey(node: Member, initializer: (expr: ts.Expression) => ts.Expression): string | undefined {
  const key = ts.isElementAccessExpression(node) && initializer(node.argumentExpression)
  return ts.isPropertyAccessExpression(node) ? node.name.text
    : key && (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) ? key.text : undefined
}

type ConstantInitializer = (expr: ts.Expression, at?: ts.Node) => ts.Expression

// Reading an initialized constant does not re-evaluate the elements of its initializer.
// A literal constructed during the assignment evaluates each element before yielding its length.
function safeLengthAssignment(
  target: Member, input: ts.Expression | undefined, initializer: (expr: ts.Expression) => ts.Expression,
  mutations: ReadonlyMap<ts.ArrayLiteralExpression, readonly SlotWrite[]>,
): boolean {
  function ready(input: ts.Expression): boolean {
    const node = unwrap(input)
    if (ts.isIdentifier(node)) return initializer(node) !== node
    if (ts.isArrayLiteralExpression(node)) return node.elements.every(item => ts.isSpreadElement(item)
      ? ts.isArrayLiteralExpression(initializer(item.expression)) && ready(item.expression)
      : ts.isOmittedExpression(item) || ready(item))
    if (ts.isObjectLiteralExpression(node)) return node.properties.every(prop =>
      ts.isShorthandPropertyAssignment(prop) ? ready(prop.name)
        : ts.isPropertyAssignment(prop) && !ts.isComputedPropertyName(prop.name) && ready(prop.initializer))
    return ts.isLiteralExpression(node) || node.kind === ts.SyntaxKind.TrueKeyword
      || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword
  }

  function receiver(expr: ts.Expression): ts.Expression | undefined {
    const node = initializer(expr)
    if (ts.isArrayLiteralExpression(node)) return ready(expr) ? node : undefined
    if (!ts.isElementAccessExpression(node)) return undefined
    const holder = initializer(node.expression)
    const key = propertyKey(node, initializer)
    if (!ts.isArrayLiteralExpression(holder) || mutations.has(holder) || !ready(node.expression)
      || !key || !/^(0|[1-9]\d*)$/u.test(key)) return undefined
    const index = Number(key)
    const slot = holder.elements[index]
    return slot && !holder.elements.slice(0, index + 1).some(ts.isSpreadElement) ? initializer(slot) : undefined
  }

  if (!input || propertyKey(target, initializer) !== 'length') return false
  const destination = receiver(target.expression)
  if (!destination) return false
  if (ts.isObjectLiteralExpression(destination)) {
    return destination.properties.every(prop => ts.isPropertyAssignment(prop) && !ts.isComputedPropertyName(prop.name))
      && destination.properties.some(prop => ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'length') && ready(input)
  }
  if (!ts.isArrayLiteralExpression(destination)) return false
  const value = initializer(input)
  if (ts.isNumericLiteral(value)) {
    const size = Number(value.text)
    return Number.isInteger(size) && size >= 0 && size <= 0xffff_ffff
  }
  if (!ts.isPropertyAccessExpression(value) && !ts.isElementAccessExpression(value)) return false
  if (propertyKey(value, initializer) !== 'length') return false
  if (ts.isIdentifier(unwrap(input)) && ts.isArrayLiteralExpression(unwrap(value.expression))) return true
  const source = receiver(value.expression)
  return !!source && ts.isArrayLiteralExpression(source)
}

interface SlotPath {
  readonly effects: SlotEffect[]
  readonly firstSlot: number
}

// The left operand must finish before the right operand is evaluated.
function beforeComma(write: ts.Node, read: ts.Expression): boolean {
  for (let part = write; part.end <= read.pos; part = part.parent) {
    const parent = part.parent
    if (ts.isParenthesizedExpression(parent)) continue
    if (!ts.isBinaryExpression(parent) || parent.operatorToken.kind !== ts.SyntaxKind.CommaToken) break
    if (parent.left === part && parent.right.pos <= read.pos && read.end <= parent.right.end) return true
  }
  return false
}

// An invocation can start with the original array or with writes visible at another invocation's pause or exit.
function effectsAt(
  array: ts.ArrayLiteralExpression, read: ts.Expression, writes: readonly SlotWrite[], checker: ts.TypeChecker,
  lengthErrors: ReadonlySet<ts.Node>,
): SlotPath[] {
  if (!writes.length) return [{ effects: [], firstSlot: 0 }]
  const at = ts.isForOfStatement(read.parent) && read.parent.expression === read ? read.parent : localStatement(read)
  const scope = ts.findAncestor(read, ts.isFunctionLike)
  const captured = scope && ts.findAncestor(array, ts.isFunctionLike) !== scope
  const loop = at && ts.findAncestor(at.parent, parent => ts.isIterationStatement(parent, false))
  if (!at || loop) {
    return [{ effects: writes.map(({ key, value }) => ({ key, value, order: 'unknown' })), firstSlot: 0 }]
  }
  const limits = captured ? interruptions(scope, checker, lengthErrors) : undefined
  // An index or iterable can suspend during evaluation. The implicit for-await pause follows the first fetch.
  const cuts = new Map<ts.Node, number>()
  const pauses = limits?.pauses.filter(pause => completionOrder(pause, read) < 0) ?? []
  const previous: SlotEffect[] = []
  const completed: ts.Node[] = []
  const lengths = new Set([0])
  const current: SlotEffect[] = []
  for (const { node, key, value, definite } of writes) {
    const sameScope = ts.findAncestor(node, ts.isFunctionLike) === scope
    const comma = sameScope && definite && beforeComma(node.parent, read)
    if (!sameScope || !comma && node.pos < at.end && node.end > at.pos) {
      current.push({ key, value, order: 'unknown' })
      continue
    }
    const direct = definite && directAssignment(node.parent, at.parent)
    if (comma || node.end <= at.pos) {
      current.push({ key, value, order: comma || direct ? 'direct' : 'possible' })
      for (const pause of pauses) {
        if (completionOrder(node.parent, pause) <= 0) cuts.set(pause, current.length)
      }
    }
    if (captured) {
      previous.push({ key, value, order: direct && at.parent.parent === scope ? 'direct' : 'possible' })
      completed.push(node.parent)
    }
  }
  for (const point of limits?.observations ?? []) {
    // A rejected length can interrupt writes to every captured array, before resizing its own array.
    const length = completed.findIndex(write => completionOrder(write, point) > 0 || write === point && lengthErrors.has(point))
    if (length >= 0) lengths.add(length)
  }
  lengths.add(previous.length)
  // Iterators fetch later slots after the loop starts. Another invocation can run between two reads.
  const delayed = ts.isForOfStatement(at) && (at.awaitModifier || limits?.pauses.some(
    pause => pause.pos >= at.statement.pos && pause.end <= at.statement.end,
  ))
  return [...lengths].flatMap((length) => {
    const earlier = previous.slice(0, length)
    const effects = earlier.concat(current)
    // An ordinary array supplies slot zero synchronously, even to a for-await loop.
    const paths = [{ effects, firstSlot: 0 }]
    if (length > 0) {
      // A pause does not undo a completed assignment. Replay only writes visible from another invocation.
      for (const cut of new Set(cuts.values())) {
        paths.push({ effects: effects.slice(0, length + cut).concat(earlier, current.slice(cut)), firstSlot: 0 })
      }
      if (delayed) paths.push({ effects: effects.concat(earlier), firstSlot: 1 })
    }
    return paths
  })
}

// Replace a slot only when the assignment definitely runs before this read on the same path.
function slotValues(
  array: ts.ArrayLiteralExpression, index: number, effects: readonly SlotEffect[],
  values: (input: ts.Expression) => readonly RowValue[],
): readonly RowValue[] {
  const initial = array.elements[index]
  let entries: readonly RowValue[] = initial && !ts.isOmittedExpression(initial) ? values(initial) : [undefined]
  // A callback registered before a direct assignment can still run after it.
  const unordered: RowValue[] = []
  for (const { key, value, order } of effects) {
    const direct = order === 'direct'
    if (key === 'length') {
      const size = value && ts.isNumericLiteral(value) ? Number(value.text) : undefined
      if (size !== undefined && size > index) continue
      if (order === 'unknown') unordered.push(undefined)
      else entries = direct && size !== undefined ? [undefined] : [...entries, undefined]
    } else if (key === undefined || Number(key) === index) {
      const next = value ? values(value) : [undefined]
      if (order === 'unknown') unordered.push(...next)
      else entries = direct && key !== undefined ? next : [...entries, ...next]
    }
  }
  return [...entries, ...unordered]
}

// Capture assignments separately from reads so a later callback can still observe an earlier binding.
function rowOrigins(checker: ts.TypeChecker, initializer: ConstantInitializer) {
  const sources = new Map<ts.Symbol, RowOrigin[]>()
  const defaults = new Set<ts.BinaryExpression>()
  function bind(name: ts.Node, value: ts.Expression, index?: RowIndex, fallback?: ts.Expression): void {
    if (ts.isBinaryExpression(name) && name.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      // This expression supplies a fallback, not an unconditional assignment.
      defaults.add(name)
      bind(name.left, value, index, name.right)
    } else if (ts.isIdentifier(name)) {
      const symbol = checker.getSymbolAtLocation(name)
      if (!symbol) return
      const origin = { value, index, fallback }
      const list = sources.get(symbol)
      if (list) list.push(origin)
      else sources.set(symbol, [origin])
    }
  }

  function key(name: ts.PropertyName): RowIndex {
    const node = ts.isComputedPropertyName(name) ? initializer(name.expression) : name
    if (ts.isNumericLiteral(node) || ts.isStringLiteralLike(node)) {
      return /^(0|[1-9]\d*)$/u.test(node.text) ? Number(node.text) : 'property'
    }
    return ts.isComputedPropertyName(name) ? 'dynamic' : 'property'
  }

  function assign(name: ts.Node, value: ts.Expression): void {
    if (ts.isArrayBindingPattern(name) || ts.isObjectBindingPattern(name)) {
      name.elements.forEach((element, i) => {
        if (ts.isBindingElement(element) && !element.dotDotDotToken) {
          const index = element.propertyName ? key(element.propertyName) : ts.isObjectBindingPattern(name) ? 'property' : i
          bind(element.name, value, index, element.initializer)
        }
      })
    } else if (ts.isArrayLiteralExpression(name)) {
      name.elements.forEach((target, i) => { bind(target, value, i) })
    } else if (ts.isObjectLiteralExpression(name)) {
      for (const prop of name.properties) {
        if (ts.isPropertyAssignment(prop)) bind(prop.initializer, value, key(prop.name))
      }
    } else bind(name, value)
  }

  function record(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.initializer) assign(node.name, node.initializer)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && !defaults.has(node)) {
      assign(node.left, node.right)
    }
    if (ts.isForOfStatement(node)) {
      const target = node.initializer
      const name = ts.isVariableDeclarationList(target) ? target.declarations[0]?.name : target
      if (name) bind(name, node.expression, 'each')
    }
  }

  // The same object literal can reach the write through several local arrays and bindings.
  const mutations = new Map<ts.ArrayLiteralExpression, SlotWrite[]>()
  const lengthErrors = new Set<ts.Node>()
  const resolved = new Map<ts.Expression, readonly RowValue[]>()
  function values(input: ts.Expression): readonly RowValue[] {
    const expr = initializer(input)
    const known = resolved.get(expr)
    if (known) return known
    resolved.set(expr, [])
    const result = [...new Set(resolveValue(expr))]
    resolved.set(expr, result)
    return result
  }

  // An object property may have been reassigned. Its original array is a possible
  // write target, never proof that the write replaced all earlier slot values.
  function slotTargets(expr: ts.Expression): readonly RowValue[] {
    const targets = values(expr)
    const member = initializer(expr)
    if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) return targets
    const field = propertyKey(member, initializer)
    const object = initializer(member.expression)
    if (!ts.isObjectLiteralExpression(object)) return targets
    const aliases = object.properties.flatMap((prop) => {
      if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) return []
      if (field !== undefined && !ts.isComputedPropertyName(prop.name) && prop.name.text !== field) return []
      return values(ts.isPropertyAssignment(prop) ? prop.initializer : prop.name)
    })
    return [...targets, ...aliases]
  }

  function recordSlot(node: Member, field: string | undefined): boolean {
    let changed = false
    const targets = slotTargets(node.expression)
    const parent = node.parent
    const assignment = ts.isBinaryExpression(parent) && parent.left === node
    const input = assignment && (field !== 'length' || parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      ? parent.right : undefined
    const value = input && initializer(input)
    // A later pass may discover a write to the array holding the receiver.
    if (field === 'length' && !lengthErrors.has(parent)
      && (ts.isElementAccessExpression(unwrap(node.expression))
        || targets.some(item => !!item && item !== UNKNOWN_PROPERTY && ts.isArrayLiteralExpression(item)))
      && !safeLengthAssignment(node, input, expr => initializer(expr, node), mutations)) {
      lengthErrors.add(parent)
      resolved.clear()
      changed = true
    }
    const definite = targets.length === 1 && (ts.isDeleteExpression(parent)
      || assignment && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    for (const array of targets) {
      if (!array || array === UNKNOWN_PROPERTY || !ts.isArrayLiteralExpression(array)) continue
      const writes = mutations.get(array) ?? []
      const index = writes.findIndex(write => write.node === node)
      const known = writes[index]
      if (known) {
        if (!known.definite || definite) continue
        writes[index] = { node, key: field, value, definite: false }
      } else {
        writes.push({ node, key: field, value, definite })
        writes.sort((a, b) => completionOrder(a.node.parent, b.node.parent))
      }
      mutations.set(array, writes)
      resolved.clear()
      changed = true
    }
    return changed
  }

  // Inspect only explicit slots. A sparse assignment can create holes without listing every skipped index.
  function iteration(
    array: ts.ArrayLiteralExpression, { effects, firstSlot }: SlotPath, dynamic: boolean,
  ): RowValue[] {
    const slots = new Set(array.elements.keys())
    let length = array.elements.length
    let unorderedLength = 0
    const entries: RowValue[] = []
    const dynamicEntries: RowValue[] = []
    for (const { key, value, order } of effects) {
      if (key === undefined) {
        const target = order === 'unknown' ? entries : dynamicEntries
        if (value) target.push(...values(value))
        target.push(undefined)
      } else if (key === 'length') {
        if (!value || !ts.isNumericLiteral(value)) {
          const target = order === 'unknown' ? entries : dynamicEntries
          target.push(undefined)
        } else if (order === 'unknown') unorderedLength = Math.max(unorderedLength, Number(value.text))
        else if (order === 'direct') {
          length = Number(value.text)
          // A computed read may address a property such as -1, which survives truncation.
          if (length === 0 && !dynamic) dynamicEntries.length = 0
        } else length = Math.max(length, Number(value.text))
      } else if (value) {
        const slot = Number(key)
        slots.add(slot)
        if (order === 'unknown') unorderedLength = Math.max(unorderedLength, slot + 1)
        else length = Math.max(length, slot + 1)
      }
    }
    entries.push(...dynamicEntries)
    length = Math.max(length, unorderedLength)
    let count = firstSlot
    for (const slot of slots) {
      if (slot < firstSlot || slot >= length) continue
      count++
      entries.push(...slotValues(array, slot, effects, values))
    }
    if (dynamic || count < length) entries.push(undefined)
    return entries
  }

  function elements(array: RowValue, index: RowIndex, read: ts.Expression, fallback?: ts.Expression): readonly RowValue[] {
    if (!array) return fallback ? values(fallback) : [undefined]
    // Unresolved properties can be truthy. Only a proven missing slot can short-circuit an && read.
    if (array === UNKNOWN_PROPERTY || !ts.isArrayLiteralExpression(array) || index === 'property') {
      return fallback ? [UNKNOWN_PROPERTY, ...values(fallback)] : [UNKNOWN_PROPERTY]
    }
    const paths = effectsAt(array, read, mutations.get(array) ?? [], checker, lengthErrors)
    const entries = paths.flatMap(path => typeof index === 'number' ? slotValues(array, index, path.effects, values)
      : iteration(array, path, index === 'dynamic'))
    if (!fallback || entries.every(isObject)) return entries
    return [...entries.filter(entry => entry !== undefined), ...values(fallback)]
  }

  function resolveValue(expr: ts.Expression): readonly RowValue[] {
    if (ts.isIdentifier(expr)) {
      const symbol = checker.getSymbolAtLocation(expr)
      if (!symbol) return [expr]
      const bindings = visibleOrigins(expr, symbol, sources.get(symbol) ?? [])
      if (!bindings.length) return [expr]
      const assigned = bindings.flatMap(({ value, index, fallback }) => index === undefined ? values(value)
        : values(value).flatMap(array => elements(array, index, value, fallback)))
      return symbol.valueDeclaration && ts.isParameter(symbol.valueDeclaration) ? [expr, ...assigned] : assigned
    }
    if (ts.isElementAccessExpression(expr)) {
      // The live length points past the last slot. A saved length can still name an earlier slot.
      const keyRead = expr.argumentExpression
      if (ts.isPropertyAccessExpression(keyRead) && keyRead.name.text === 'length') {
        const receiver = initializer(expr.expression)
        if (ts.isArrayLiteralExpression(receiver) && initializer(keyRead.expression) === receiver) return [undefined]
      }
      const arg = initializer(keyRead)
      const index = ts.isNumericLiteral(arg) || ts.isStringLiteralLike(arg) ? key(arg) : 'dynamic'
      return values(expr.expression).flatMap(array => elements(array, index, expr))
    }
    if (ts.isConditionalExpression(expr)) return [...values(expr.whenTrue), ...values(expr.whenFalse)]
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind
      if (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.CommaToken) return values(expr.right)
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        const left = values(expr.left)
        if (!left.some(Boolean)) return left
        return [...left.filter(entry => !isObject(entry)), ...values(expr.right)]
      }
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
        const left = values(expr.left)
        if (left.length && left.every(isObject)) return left
        return [...left.filter(entry => entry !== undefined), ...values(expr.right)]
      }
    }
    return [expr]
  }
  return { record, recordSlot, values }
}

// A const captures the value at one read. Later reads can differ when the binding is reassigned.
function recordingWrites(source: ts.SourceFile, checker: ts.TypeChecker, initializer: ConstantInitializer) {
  const written = new Map<ts.Symbol, ts.Identifier[]>()
  const origins = rowOrigins(checker, initializer)
  const changedRows = new Set<ts.Symbol>()
  const changedValues = new Set<ts.Expression>()
  const properties: Member[] = []
  function tableKey(field: string | undefined): boolean {
    return field === undefined || field === 'length' || /^\d+$/u.test(field)
  }

  function propertyWrite(node: Member): void {
    const field = propertyKey(node, initializer)
    const rowWrite = field === undefined || field === 'fixture' || field === 'replayOverride'
    const tableWrite = tableKey(field)
    if (!rowWrite && !tableWrite) return
    for (const receiver of origins.values(node.expression)) {
      if (!receiver || receiver === UNKNOWN_PROPERTY) continue
      if (tableWrite && ts.isArrayLiteralExpression(receiver)) changedValues.add(receiver)
      if (!rowWrite) continue
      if (ts.isObjectLiteralExpression(receiver)) changedValues.add(receiver)
      if (ts.isIdentifier(receiver)) {
        const symbol = checker.getSymbolAtLocation(receiver)
        if (symbol) changedRows.add(symbol)
      }
    }
  }

  function target(node: ts.Node): void {
    if (ts.isIdentifier(node)) {
      const symbol = referencedValue(node, checker)
      if (symbol) {
        const writes = written.get(symbol)
        if (writes) writes.push(node)
        else written.set(symbol, [node])
      }
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      properties.push(node)
    } else if (ts.isArrayLiteralExpression(node)) {
      node.elements.forEach(target)
    } else if (ts.isObjectLiteralExpression(node)) {
      node.properties.forEach(target)
    } else if (ts.isShorthandPropertyAssignment(node)) {
      target(node.name)
    } else if (ts.isPropertyAssignment(node)) {
      target(node.initializer)
    } else if (ts.isParenthesizedExpression(node) || ts.isSpreadAssignment(node) || ts.isSpreadElement(node)
      || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      target(node.expression)
    }
  }
  function visit(node: ts.Node): void {
    origins.record(node)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) target(node.left)
    if (ts.isDeleteExpression(node)) target(node.expression)
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) target(node.initializer)
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) target(node.operand)
    ts.forEachChild(node, visit)
  }
  visit(source)
  // A later assignment can reveal a nested receiver on the next invocation. Each pass adds a
  // write to a literal array or marks an existing write conditional, until neither can change.
  const slots = properties.map(node => ({ node, field: propertyKey(node, initializer) })).filter(({ field }) => tableKey(field))
  let changed: boolean
  do {
    changed = false
    for (const { node, field } of slots) {
      if (origins.recordSlot(node, field)) changed = true
    }
  } while (changed)
  properties.forEach(propertyWrite)
  return { written, changedRows, changedValues }
}

// A write in a callback or loop does not establish a source-order relationship with another read.
function localStatement(node: ts.Node): ts.Statement | undefined {
  const statement = ts.findAncestor(node, ancestor => ts.isFunctionLike(ancestor) ? 'quit' : ts.isStatement(ancestor))
  if (!statement || !(ts.isVariableStatement(statement) || ts.isReturnStatement(statement) || ts.isExpressionStatement(statement))) return
  return ts.isSourceFile(statement.parent) || ts.isBlock(statement.parent) ? statement : undefined
}

function flagRead(test: ts.Identifier, symbol: ts.Symbol, writes?: ts.Identifier[]): ts.Node | ts.Symbol {
  if (!writes) return symbol
  const read = localStatement(test)
  if (!read || !symbol.valueDeclaration) return test
  // Concurrent invocations can update a shared outer flag even at the same assignment site.
  if (ts.findAncestor(read, ts.isFunctionLike) !== ts.findAncestor(symbol.valueDeclaration, ts.isFunctionLike)) return test
  let key: ts.Node | ts.Symbol = symbol
  for (const write of writes) {
    const statement = localStatement(write)
    if (!statement || statement.parent !== read.parent || statement === read) return test
    if (statement.end <= read.pos) key = write
  }
  return key
}

function field(object: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const prop of object.properties) {
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === key) return prop.name
    if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
      && prop.name.text === key) return prop.initializer
  }
  return undefined
}

function moduleURL(node: ts.Expression): ts.StringLiteralLike | undefined {
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'URL') return undefined
  const [arg, base] = node.arguments ?? []
  if (arg && ts.isStringLiteralLike(arg) && base && ts.isPropertyAccessExpression(base)
    && base.name.text === 'url' && ts.isMetaProperty(base.expression) && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
    return arg
  }
  return undefined
}

function eachRows(call: ts.Node): ts.Expression | undefined {
  const each = ts.findAncestor(call, (node): node is ts.CallExpression =>
    ts.isCallExpression(node) && ts.isCallExpression(node.expression)
    && ts.isPropertyAccessExpression(node.expression.expression) && node.expression.expression.name.text === 'each',
  )?.expression
  return each && ts.isCallExpression(each) ? each.arguments[0] : undefined
}

function acpRows(node: ts.Node): string[] {
  const rows = eachRows(node)
  if (!rows || !ts.isArrayLiteralExpression(rows) || !rows.elements.length) throw new Error('Expected an inline ACP fixture table')
  return rows.elements.map((row) => {
    const dir = ts.isObjectLiteralExpression(row) && field(row, 'fixture')
    if (!dir || !ts.isStringLiteralLike(dir) || !/^[\w-]+$/u.test(dir.text)) {
      throw new Error('Expected a literal ACP fixture directory in each row')
    }
    return dir.text
  })
}

const SESSION_NAME = /^(?:seed|session(?:\.\d+)?(?:\.v\d+)?)\.jsonl$/u
const WEB_SNAPSHOTS = WEB_TESTS_ROOT + 'snapshots'
const DIRECTORIES = new Set([WEB_SNAPSHOTS, WEB_TESTS_ROOT + 'fixtures', WEB_TESTS_ROOT + 'expected', 'snapshots/web', ACP_ROOT])

function recordingPath(file: string, local = false): boolean {
  const folder = posix.dirname(file)
  const base = posix.dirname(folder)
  const name = posix.basename(file)
  return /^[\w-]+$/u.test(posix.basename(folder)) && (local ? base === WEB_SNAPSHOTS : DIRECTORIES.has(base))
    && (SESSION_NAME.test(name) || !local && name === 'replay.override.json')
}

/**
 * Resolve the file expressions used by the Web replay, seed and role readers.
 * Complete path literals also declare inputs. A split path requires a reader because writers use the same syntax.
 * @param scenario - Scenario key below the browser test directory.
 * @param text - Complete source of the scenario.
 * @returns Direct references with the selection mode at each call site.
 * @throws If a recording table cannot be resolved or provider-only options conflict.
 */
export function webRecordingInputs(scenario: string, text: string): WebRecordingInput[] {
  if (!text.includes('.jsonl') && !text.includes(ACP_ROOT) && !text.includes('replayProvidersOnly')) return []
  const source = ts.createSourceFile(resolve(WEB_TESTS_ROOT, scenario), text, ts.ScriptTarget.Latest, true)
  const options = { noLib: true, noResolve: true, types: [] }
  const checker = ts.createProgram([source.fileName], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: name => resolve(name) === resolve(source.fileName) ? source : undefined,
    resolveModuleNameLiterals: names => names.map(() => ({ resolvedModule: undefined })),
  }).getTypeChecker()
  const records: WebRecordingInput[] = []
  const literals = new Map<ts.Node, WebRecordingInput>()
  const used = new Set<ts.Node>()
  const repository = new Set<ts.CallExpression>()
  const relative = (file: string): string => posix.join(WEB_TESTS_ROOT, posix.dirname(scenario), file)

  function imported(call: ts.CallExpression, module: string, name: string): boolean {
    if (!ts.isIdentifier(call.expression)) return false
    const spec = checker.getSymbolAtLocation(call.expression)?.declarations?.[0]
    if (!spec || !ts.isImportSpecifier(spec) || spec.isTypeOnly || (spec.propertyName ?? spec.name).text !== name) return false
    const clause = spec.parent.parent
    const owner = clause.parent
    return clause.phaseModifier !== ts.SyntaxKind.TypeKeyword && ts.isImportDeclaration(owner)
      && ts.isStringLiteral(owner.moduleSpecifier) && owner.moduleSpecifier.text === module
  }

  function initializer(expr: ts.Expression, at?: ts.Node): ts.Expression {
    let node = unwrap(expr)
    const seen = new Set<ts.Node>()
    while (ts.isIdentifier(node)) {
      const symbol = referencedValue(node, checker)
      const decl = symbol?.valueDeclaration
      if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || !decl.initializer
        || !ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const)) break
      if (at && !initializedAt(decl, at, checker)) break
      if (seen.has(decl)) throw new Error('Circular Web recording alias')
      seen.add(decl)
      node = unwrap(decl.initializer)
    }
    return node
  }

  function url(expr: ts.Expression): ts.StringLiteralLike | undefined {
    const node = initializer(expr)
    const inner = ts.isCallExpression(node) && imported(node, 'node:url', 'fileURLToPath') ? node.arguments[0] : node
    return inner && moduleURL(inner)
  }

  function repositoryFiles(node: ts.Expression): string[] {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'join') return []
    const [base, input, directory, name] = node.arguments
    if (!base || !ts.isIdentifier(base) || base.text !== 'REPO_ROOT' || !input || !ts.isStringLiteralLike(input)) return []
    if (!directory && (recordingPath(input.text, true)
      || input.text.startsWith(ACP_ROOT + '/') && input.text.endsWith('.jsonl'))) return [input.text]
    if (input.text !== ACP_ROOT) return []
    if (!directory || !ts.isIdentifier(directory) || directory.text !== 'fixture' || !name || !ts.isStringLiteralLike(name)
      || node.arguments.length !== 4) throw new Error('Unsupported ACP fixture path')
    return acpRows(node).map(dir => `${ACP_ROOT}/${dir}/${name.text}`)
  }

  function path(expr: ts.Expression): string | undefined {
    const node = initializer(expr)
    const literal = url(node)
    if (literal && recordingPath(relative(literal.text))) {
      used.add(literal)
      return relative(literal.text)
    }
    if (!ts.isCallExpression(node) || !imported(node, 'node:path', 'join') || node.arguments.length !== 2) return undefined
    const [directory, name] = node.arguments
    if (!directory || !name || !ts.isStringLiteralLike(name)) return undefined
    if (ts.isIdentifier(directory) && directory.text === 'REPO_ROOT' && recordingPath(name.text)) {
      used.add(name)
      return name.text
    }
    if (name.text.includes('/')) return undefined
    const base = url(directory)
    if (!base?.text.startsWith('.')) return undefined
    const file = posix.join(relative(base.text), name.text)
    return recordingPath(file) ? file : undefined
  }

  type Conditions = ReadonlyMap<ts.Symbol | string | ts.Node, boolean>

  let writes: ReturnType<typeof recordingWrites> | undefined
  function rowParameter(expr: ts.Expression): ts.ParameterDeclaration | undefined {
    const row = initializer(expr)
    const symbol = ts.isIdentifier(row) && checker.getSymbolAtLocation(row)
    if (!symbol || !symbol.valueDeclaration || !ts.isParameter(symbol.valueDeclaration)) return undefined
    const decl = symbol.valueDeclaration
    writes ??= recordingWrites(source, checker, initializer)
    if (writes.written.has(symbol) || writes.changedRows.has(symbol)) {
      if (eachRows(decl)) throw new Error('Web recording table rows must keep their original fixture and override')
      return undefined
    }
    return decl
  }

  function rows(expr: ts.Expression, conditions?: Conditions): readonly ts.ObjectLiteralExpression[] | undefined {
    if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== 'fixture') return undefined
    const decl = rowParameter(expr.expression)
    if (!decl || !ts.isArrowFunction(decl.parent)) return undefined
    const table = eachRows(decl)
    if (!table) return undefined
    const values = initializer(table)
    const entries: readonly ts.Expression[] = ts.isArrayLiteralExpression(values) ? values.elements : []
    if (writes?.changedValues.has(values) || entries.some(entry => writes?.changedValues.has(entry))) {
      throw new Error('Web recording table rows must keep their original fixture and override')
    }
    if (!entries.length || !entries.every(ts.isObjectLiteralExpression)) throw new Error('Expected a non-empty Web fixture table')
    const scripted = conditions?.get(decl)
    if (scripted === undefined) return entries
    return entries.filter((row) => {
      if (field(row, 'replayOverride')) return scripted
      return !scripted || row.properties.some(prop => ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name))
    })
  }

  function read(
    expr: ts.Expression, mode: 'fixed' | 'role', override?: ts.Expression, providersOnly = false, conditions?: Conditions,
  ): void {
    const node = initializer(expr)
    const files = repositoryFiles(node)
    const script = override && path(override)
    const include = (file: string) => {
      records.push({ file, mode, ...(script ? { override: script } : {}), ...(providersOnly ? { providersOnly: true } : {}) })
    }
    if (files.length) {
      used.add(node)
      for (const file of files) include(file)
      return
    }
    const table = rows(node, conditions)
    if (table) {
      for (const row of table) {
        const fixture = field(row, 'fixture')
        if (!fixture || !path(fixture)) throw new Error('Expected a recording path in each Web fixture row')
        read(fixture, mode, script ? override : override && field(row, 'replayOverride'), providersOnly)
      }
      return
    }
    if (override && !script) return // Per-run scripts are generated in a temporary directory.
    const file = path(expr)
    if (file?.endsWith('.jsonl')) include(file)
  }

  type ReplayKey = 'replayFixture' | 'replayOverride' | 'replayChildFixtures' | 'replayChildOverrideFiles' | 'replayProvidersOnly'
  type ReplayOptions = Partial<Record<ReplayKey, ts.Expression | undefined>>
  type Choice = { options: ReplayOptions; conditions: Conditions }

  // The field check belongs to the table parameter. Other local constants share their initializer node.
  function conditionKey(test: ts.Expression): ts.Symbol | string | ts.Node {
    if (ts.isIdentifier(test)) {
      const symbol = checker.getSymbolAtLocation(test)
      if (!symbol) return test.text
      writes ??= recordingWrites(source, checker, initializer)
      return flagRead(test, symbol, writes.written.get(symbol))
    }
    if (ts.isBinaryExpression(test) && test.operatorToken.kind === ts.SyntaxKind.InKeyword
      && ts.isStringLiteralLike(test.left) && test.left.text === 'replayOverride') {
      return rowParameter(test.right) ?? test
    }
    return test
  }

  function matching(choices: Choice[], condition: ts.Expression, positive: boolean): Choice[] {
    let test = initializer(condition)
    const seen = new Set<ts.Node>()
    while (ts.isPrefixUnaryExpression(test) && test.operator === ts.SyntaxKind.ExclamationToken) {
      if (seen.has(test)) throw new Error('Circular Web recording condition')
      seen.add(test)
      positive = !positive
      test = initializer(test.operand)
    }
    if (test.kind === ts.SyntaxKind.TrueKeyword || test.kind === ts.SyntaxKind.FalseKeyword) {
      return (test.kind === ts.SyntaxKind.TrueKeyword) === positive ? choices : []
    }
    const key = conditionKey(test)
    return choices.flatMap(({ options, conditions }) => {
      if (conditions.has(key) && conditions.get(key) !== positive) return []
      return [{ options, conditions: new Map(conditions).set(key, positive) }]
    })
  }

  function alternatives(expr: ts.Expression, seen: Set<ts.Node>, choices: Choice[]): Choice[] {
    if (!choices.length) return choices
    const node = initializer(expr)
    if (seen.has(node)) throw new Error('Circular Web replay options')
    const next = new Set(seen).add(node)
    if (ts.isConditionalExpression(node)) return [
      ...alternatives(node.whenTrue, next, matching(choices, node.condition, true)),
      ...alternatives(node.whenFalse, next, matching(choices, node.condition, false)),
    ]
    if (!ts.isObjectLiteralExpression(node)) return choices
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) {
        choices = alternatives(prop.expression, next, choices)
      } else if (ts.isShorthandPropertyAssignment(prop) || ts.isPropertyAssignment(prop)) {
        const name = prop.name
        if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) continue
        const key = name.text
        if (key === 'replayFixture' || key === 'replayOverride' || key === 'replayProvidersOnly'
          || key === 'replayChildFixtures' || key === 'replayChildOverrideFiles') {
          const value = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
          const empty = ts.isIdentifier(value) && value.text === 'undefined' && !checker.getSymbolAtLocation(value)?.valueDeclaration
          choices = choices.map(({ options, conditions }) => ({
            options: { ...options, [key]: empty ? undefined : value }, conditions,
          }))
        }
      }
    }
    return choices
  }

  function launch(expr: ts.Expression): void {
    const choices = alternatives(expr, new Set(), [{ options: {}, conditions: new Map() }])
    for (const { options: option, conditions } of choices) {
      const flag = option.replayProvidersOnly
      const providersOnly = flag !== undefined && initializer(flag).kind === ts.SyntaxKind.TrueKeyword
      const fixture = providersOnly ? providerRecording(option) : option.replayFixture
      const override = option.replayOverride
      if (!fixture) continue
      read(fixture, 'fixed', override, providersOnly, conditions)
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const [base] = node.arguments
      if (base && imported(node, 'node:fs/promises', 'readFile')) read(base, 'fixed')
      if (base && imported(node, './scaffold.ts', 'selectedSessionFixture')) read(base, 'role')
      if (base && imported(node, './scaffold.ts', 'launchWebScaffold')) launch(base)
      if (base && ts.isIdentifier(node.expression) && node.expression.text === 'selectedSessionFixture'
        && !checker.getSymbolAtLocation(node.expression)) read(base, 'role')
      if (repositoryFiles(node).length) repository.add(node)
    } else if (ts.isStringLiteralLike(node) && /^(?:\.\.?\/)*snapshots\/[^\n]+\.jsonl$/.test(node.text)) {
      literals.set(node, { file: relative(node.text), mode: 'literal' })
    } else if (ts.isNewExpression(node)) {
      const input = moduleURL(node)
      if (input && relative(input.text).startsWith(ACP_ROOT + '/') && input.text.endsWith('.jsonl')) {
        literals.set(input, { file: relative(input.text), mode: 'fixed' })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  for (const node of repository) {
    if (!used.has(node)) for (const file of repositoryFiles(node)) records.push({ file, mode: 'fixed' })
  }
  for (const [node, input] of literals) if (!used.has(node)) records.push(input)
  return records
}
