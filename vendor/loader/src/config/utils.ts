import { valueMap } from '@deepseek-ai/cosmokit'

// eslint-disable-next-line no-new-func
/** Evaluate a JavaScript expression against a loader context scope. */
export const evaluate = new Function('ctx', 'expr', `
  with (ctx) {
    return eval(expr)
  }
`) as ((ctx: object, expr: string) => any)

/** Recursively replace YAML `!!js` expression nodes with evaluated values. */
export function interpolate(ctx: object, value: unknown) {
  const ancestors = new Set<object>()
  function visit(input: unknown, path: string): unknown {
    if (isJsExpr(input)) return evaluate(ctx, input.__jsExpr)
    if (!input || typeof input !== 'object') return input
    if (ancestors.has(input)) throw new TypeError('Circular loader configuration at ' + path)
    ancestors.add(input)
    try {
      if (Array.isArray(input)) return input.map((item, i) => visit(item, path + '[' + i + ']'))
      return valueMap(input as Record<string, unknown>, (item, key) => visit(item, path + '.' + key))
    } finally {
      ancestors.delete(input)
    }
  }
  return visit(value, 'config')
}

/** Return true when a value is a serialized loader JavaScript expression. */
export function isJsExpr(value: any): value is JsExpr {
  return value instanceof Object && '__jsExpr' in value
}

/** Serialized JavaScript expression produced by the include YAML tag. */
export interface JsExpr {
  __jsExpr: string
}
