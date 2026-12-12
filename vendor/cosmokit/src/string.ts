/** Uppercase the first character of a string. */
export function capitalize(source: string) {
  return source.charAt(0).toUpperCase() + source.slice(1)
}

/** Lowercase the first character of a string. */
export function uncapitalize(source: string) {
  return source.charAt(0).toLowerCase() + source.slice(1)
}

/** Convert dash or underscore delimited text to camelCase. */
export function camelCase(source: string) {
  return source.replace(/[_-][a-z]/g, str => str.slice(1).toUpperCase())
}

const enum State {
  DELIM,
  UPPER,
  LOWER,
}

function tokenize(source: string, delimiters: number[], delimiter: number) {
  const output: number[] = []
  let state = State.DELIM
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i)
    if (code >= 65 && code <= 90) {
      if (state === State.UPPER) {
        const next = source.charCodeAt(i + 1)
        if (next >= 97 && next <= 122) {
          output.push(delimiter)
        }
        output.push(code + 32)
      } else {
        if (state !== State.DELIM) {
          output.push(delimiter)
        }
        output.push(code + 32)
      }
      state = State.UPPER
    } else if (code >= 97 && code <= 122) {
      output.push(code)
      state = State.LOWER
    } else if (delimiters.includes(code)) {
      if (state !== State.DELIM) {
        output.push(delimiter)
      }
      state = State.DELIM
    } else {
      output.push(code)
    }
  }
  return String.fromCharCode(...output)
}

/** Convert text to dash-delimited parameter case. */
export function paramCase(source: string) {
  return tokenize(source, [45, 95], 45)
}

/** Convert text to underscore-delimited snake case. */
export function snakeCase(source: string) {
  return tokenize(source, [45, 95], 95)
}

/** Runtime alias for `camelCase`. */
export const camelize = camelCase
/** Runtime alias for `paramCase`. */
export const hyphenate = paramCase

namespace Letter {
  /* eslint-disable @typescript-eslint/member-delimiter-style */
  interface LowerToUpper {
    a: 'A', b: 'B', c: 'C', d: 'D', e: 'E', f: 'F', g: 'G', h: 'H', i: 'I', j: 'J', k: 'K', l: 'L', m: 'M',
    n: 'N', o: 'O', p: 'P', q: 'Q', r: 'R', s: 'S', t: 'T', u: 'U', v: 'V', w: 'W', x: 'X', y: 'Y', z: 'Z',
  }

  interface UpperToLower {
    A: 'a', B: 'b', C: 'c', D: 'd', E: 'e', F: 'f', G: 'g', H: 'h', I: 'i', J: 'j', K: 'k', L: 'l', M: 'm',
    N: 'n', O: 'o', P: 'p', Q: 'q', R: 'r', S: 's', T: 't', U: 'u', V: 'v', W: 'w', X: 'x', Y: 'y', Z: 'z',
  }
  /* eslint-enable @typescript-eslint/member-delimiter-style */

  export type Upper = keyof UpperToLower
  export type Lower = keyof LowerToUpper

  export type ToUpper<S extends string> = S extends Lower ? LowerToUpper[S] : S
  export type ToLower<S extends string, P extends string = ''> = S extends Upper ? `${P}${UpperToLower[S]}` : S
}

type CamelText<S extends string, Out extends string = ''> =
  string extends S ? string :
  S extends `${infer C}${infer Rest}` ?
    C extends '_' | '-' ?
      Rest extends `${infer Next extends Letter.Lower}${infer Tail}` ?
        CamelText<Tail, `${Out}${Letter.ToUpper<Next>}`> :
        CamelText<Rest, `${Out}${C}`> :
      CamelText<Rest, `${Out}${C}`> :
    Out

type WordBreak<Prev extends State, Rest extends string> =
  Prev extends State.LOWER ? '-' :
  Prev extends State.UPPER ? Rest extends `${Letter.Lower}${string}` ? '-' : '' : ''

type ParamText<S extends string, Prev extends State = State.DELIM, Out extends string = ''> =
  string extends S ? string :
  S extends `${infer C}${infer Rest}` ?
    C extends Letter.Upper ? ParamText<Rest, State.UPPER, `${Out}${WordBreak<Prev, Rest>}${Letter.ToLower<C>}`> :
    C extends Letter.Lower ? ParamText<Rest, State.LOWER, `${Out}${C}`> :
    C extends '_' | '-' ? ParamText<Rest, State.DELIM, Prev extends State.DELIM ? Out : `${Out}-`> :
    ParamText<Rest, Prev, `${Out}${C}`> :
    Out

/* eslint-disable @typescript-eslint/naming-convention */
/** Literal result of camelCase for dash and underscore separators. */
export type camelize<S extends string> = CamelText<S>
/** Literal result of paramCase, including acronym and repeated separator handling. */
export type hyphenate<S extends string> = ParamText<S>
/* eslint-enable @typescript-eslint/naming-convention */

/** Format a property key as a JavaScript member access suffix. */
export function formatProperty(key: keyof any) {
  if (typeof key !== 'string') return `[${key.toString()}]`
  return /^[a-z_$][\w$]*$/i.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`
}

/** Remove one trailing slash from a path string. */
export function trimSlash(source: string) {
  return source.replace(/\/$/, '')
}

/** Ensure a path starts with `/` and has no trailing slash. */
export function sanitize(source: string) {
  if (!source.startsWith('/')) source = '/' + source
  return trimSlash(source)
}
