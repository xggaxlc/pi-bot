/**
 * Safe AST expression & template evaluator for declarative extension UI (`messageFooter`, etc.).
 *
 * Pure browser- & Node-compatible TypeScript with zero `eval` / `new Function` usage.
 * Enforces strict length/depth limits and returns `null` (silent skip) whenever a referenced variable
 * is `null`/`undefined` or arithmetic produces `NaN`/`Infinity`.
 */

export const MAX_EXPR_LENGTH = 256;
export const MAX_AST_DEPTH = 12;
export const MAX_TEMPLATE_LENGTH = 512;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

type TokenKind =
  | 'number'
  | 'string'
  | 'ident'
  | 'op'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'dot'
  | 'question'
  | 'colon'
  | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
  pos: number;
}

export type ExprNode =
  | { type: 'literal'; value: string | number | boolean | null }
  | { type: 'path'; segments: string[] }
  | { type: 'unary'; op: '!' | '-'; arg: ExprNode }
  | {
      type: 'binary';
      op: '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||';
      left: ExprNode;
      right: ExprNode;
    }
  | { type: 'ternary'; test: ExprNode; consequent: ExprNode; alternate: ExprNode }
  | { type: 'call'; name: string; args: ExprNode[] };

const ALLOWED_FUNCTIONS = new Set([
  'round',
  'floor',
  'ceil',
  'abs',
  'min',
  'max',
  'pct',
  'fixed',
  'ms',
  'tok',
  'coalesce',
]);

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(', pos: i });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')', pos: i });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',', pos: i });
      i += 1;
      continue;
    }
    if (ch === '.') {
      tokens.push({ kind: 'dot', value: '.', pos: i });
      i += 1;
      continue;
    }
    if (ch === '?') {
      tokens.push({ kind: 'question', value: '?', pos: i });
      i += 1;
      continue;
    }
    if (ch === ':') {
      tokens.push({ kind: 'colon', value: ':', pos: i });
      i += 1;
      continue;
    }

    const two = source.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||') {
      tokens.push({ kind: 'op', value: two, pos: i });
      i += 2;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '!' || ch === '<' || ch === '>') {
      tokens.push({ kind: 'op', value: ch, pos: i });
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let str = '';
      let closed = false;
      while (i < source.length) {
        const c = source[i]!;
        if (c === '\\') {
          i += 1;
          if (i >= source.length) throw new Error(`Unterminated escape at ${start}`);
          const esc = source[i]!;
          if (esc === 'n') str += '\n';
          else if (esc === 't') str += '\t';
          else str += esc;
          i += 1;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        str += c;
        i += 1;
      }
      if (!closed) throw new Error(`Unterminated string literal at ${start}`);
      tokens.push({ kind: 'string', value: str, pos: start });
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const start = i;
      let hasDot = false;
      while (i < source.length && (/[0-9]/.test(source[i]!) || (!hasDot && source[i] === '.'))) {
        if (source[i] === '.') hasDot = true;
        i += 1;
      }
      tokens.push({ kind: 'number', value: source.slice(start, i), pos: start });
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      while (i < source.length && /[a-zA-Z0-9_-]/.test(source[i]!)) {
        // Hyphens are not valid inside identifiers because '-' is subtraction.
        if (source[i] === '-') break;
        i += 1;
      }
      tokens.push({ kind: 'ident', value: source.slice(start, i), pos: start });
      continue;
    }

    throw new Error(`Unexpected character '${ch}' at position ${i}`);
  }
  tokens.push({ kind: 'eof', value: '', pos: i });
  return tokens;
}

class ExprParser {
  private idx = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.idx]!;
  }

  private consume(): Token {
    const tok = this.tokens[this.idx]!;
    this.idx += 1;
    return tok;
  }

  private checkDepth(depth: number): void {
    if (depth > MAX_AST_DEPTH) {
      throw new Error(`Expression nesting exceeds maximum depth (${MAX_AST_DEPTH})`);
    }
  }

  parse(): ExprNode {
    const node = this.parseTernary(1);
    if (this.peek().kind !== 'eof') {
      throw new Error(`Unexpected token '${this.peek().value}' at position ${this.peek().pos}`);
    }
    return node;
  }

  private parseTernary(depth: number): ExprNode {
    this.checkDepth(depth);
    const test = this.parseOr(depth);
    if (this.peek().kind === 'question') {
      this.consume();
      const consequent = this.parseTernary(depth + 1);
      if (this.peek().kind !== 'colon') {
        throw new Error(`Expected ':' in ternary expression at position ${this.peek().pos}`);
      }
      this.consume();
      const alternate = this.parseTernary(depth + 1);
      return { type: 'ternary', test, consequent, alternate };
    }
    return test;
  }

  private parseOr(depth: number): ExprNode {
    let left = this.parseAnd(depth);
    while (this.peek().kind === 'op' && this.peek().value === '||') {
      this.checkDepth(depth + 1);
      this.consume();
      const right = this.parseAnd(depth + 1);
      left = { type: 'binary', op: '||', left, right };
    }
    return left;
  }

  private parseAnd(depth: number): ExprNode {
    let left = this.parseEquality(depth);
    while (this.peek().kind === 'op' && this.peek().value === '&&') {
      this.checkDepth(depth + 1);
      this.consume();
      const right = this.parseEquality(depth + 1);
      left = { type: 'binary', op: '&&', left, right };
    }
    return left;
  }

  private parseEquality(depth: number): ExprNode {
    let left = this.parseComparison(depth);
    while (this.peek().kind === 'op' && (this.peek().value === '==' || this.peek().value === '!=')) {
      this.checkDepth(depth + 1);
      const op = this.consume().value as '==' | '!=';
      const right = this.parseComparison(depth + 1);
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  private parseComparison(depth: number): ExprNode {
    let left = this.parseAdditive(depth);
    while (
      this.peek().kind === 'op' &&
      (this.peek().value === '<' || this.peek().value === '<=' || this.peek().value === '>' || this.peek().value === '>=')
    ) {
      this.checkDepth(depth + 1);
      const op = this.consume().value as '<' | '<=' | '>' | '>=';
      const right = this.parseAdditive(depth + 1);
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  private parseAdditive(depth: number): ExprNode {
    let left = this.parseMultiplicative(depth);
    while (this.peek().kind === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      this.checkDepth(depth + 1);
      const op = this.consume().value as '+' | '-';
      const right = this.parseMultiplicative(depth + 1);
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  private parseMultiplicative(depth: number): ExprNode {
    let left = this.parseUnary(depth);
    while (this.peek().kind === 'op' && (this.peek().value === '*' || this.peek().value === '/' || this.peek().value === '%')) {
      this.checkDepth(depth + 1);
      const op = this.consume().value as '*' | '/' | '%';
      const right = this.parseUnary(depth + 1);
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  private parseUnary(depth: number): ExprNode {
    this.checkDepth(depth);
    if (this.peek().kind === 'op' && (this.peek().value === '!' || this.peek().value === '-')) {
      const op = this.consume().value as '!' | '-';
      const arg = this.parseUnary(depth + 1);
      return { type: 'unary', op, arg };
    }
    return this.parsePrimary(depth);
  }

  private parsePrimary(depth: number): ExprNode {
    this.checkDepth(depth);
    const tok = this.peek();

    if (tok.kind === 'number') {
      this.consume();
      const num = Number(tok.value);
      if (!Number.isFinite(num)) throw new Error(`Invalid number '${tok.value}'`);
      return { type: 'literal', value: num };
    }

    if (tok.kind === 'string') {
      this.consume();
      return { type: 'literal', value: tok.value };
    }

    if (tok.kind === 'lparen') {
      this.consume();
      const expr = this.parseTernary(depth + 1);
      if (this.peek().kind !== 'rparen') {
        throw new Error(`Expected ')' at position ${this.peek().pos}`);
      }
      this.consume();
      return expr;
    }

    if (tok.kind === 'ident') {
      this.consume();
      if (tok.value === 'true') return { type: 'literal', value: true };
      if (tok.value === 'false') return { type: 'literal', value: false };
      if (tok.value === 'null') return { type: 'literal', value: null };

      if (this.peek().kind === 'lparen') {
        if (!ALLOWED_FUNCTIONS.has(tok.value)) {
          throw new Error(`Function '${tok.value}' is not allowed in safe expressions`);
        }
        this.consume();
        const args: ExprNode[] = [];
        if (this.peek().kind !== 'rparen') {
          args.push(this.parseTernary(depth + 1));
          while (this.peek().kind === 'comma') {
            this.consume();
            args.push(this.parseTernary(depth + 1));
          }
        }
        if (this.peek().kind !== 'rparen') {
          throw new Error(`Expected ')' after arguments at position ${this.peek().pos}`);
        }
        this.consume();
        if (args.length > 4) throw new Error(`Function '${tok.value}' accepts at most 4 arguments`);
        return { type: 'call', name: tok.value, args };
      }

      if (FORBIDDEN_KEYS.has(tok.value)) {
        throw new Error(`Forbidden property '${tok.value}'`);
      }
      const segments = [tok.value];
      while (this.peek().kind === 'dot') {
        this.consume();
        const next = this.peek();
        if (next.kind !== 'ident') {
          throw new Error(`Expected property name after '.' at position ${next.pos}`);
        }
        if (FORBIDDEN_KEYS.has(next.value)) {
          throw new Error(`Forbidden property '${next.value}'`);
        }
        this.consume();
        segments.push(next.value);
      }
      return { type: 'path', segments };
    }

    throw new Error(`Unexpected token '${tok.value || tok.kind}' at position ${tok.pos}`);
  }
}

export function parseSafeExpr(source: string): ExprNode {
  const trimmed = source.trim();
  if (!trimmed) throw new Error('Expression must not be empty');
  if (trimmed.length > MAX_EXPR_LENGTH) {
    throw new Error(`Expression exceeds maximum length (${MAX_EXPR_LENGTH})`);
  }
  return new ExprParser(tokenize(trimmed)).parse();
}

export function validateSafeExpr(source: string): { ok: true } | { ok: false; error: string } {
  try {
    parseSafeExpr(source);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

interface EvalState {
  missingOrInvalid: boolean;
}

function resolvePath(segments: string[], scope: Record<string, unknown>, state: EvalState): unknown {
  let cur: unknown = scope;
  for (const seg of segments) {
    if (
      cur === null ||
      cur === undefined ||
      typeof cur !== 'object' ||
      FORBIDDEN_KEYS.has(seg) ||
      !Object.prototype.hasOwnProperty.call(cur, seg)
    ) {
      state.missingOrInvalid = true;
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  if (cur === null || cur === undefined) {
    state.missingOrInvalid = true;
    return undefined;
  }
  if (typeof cur === 'number' && !Number.isFinite(cur)) {
    state.missingOrInvalid = true;
    return undefined;
  }
  return cur;
}

function asFiniteNumber(val: unknown, state: EvalState): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    state.missingOrInvalid = true;
    return undefined;
  }
  return val;
}

function evalNode(node: ExprNode, scope: Record<string, unknown>, state: EvalState): unknown {
  switch (node.type) {
    case 'literal':
      return node.value;
    case 'path':
      return resolvePath(node.segments, scope, state);
    case 'unary': {
      const val = evalNode(node.arg, scope, state);
      if (node.op === '!') return !val;
      const num = asFiniteNumber(val, state);
      return num === undefined ? undefined : -num;
    }
    case 'ternary': {
      const testState: EvalState = { missingOrInvalid: false };
      const cond = evalNode(node.test, scope, testState);
      if (testState.missingOrInvalid) {
        return evalNode(node.alternate, scope, state);
      }
      return cond ? evalNode(node.consequent, scope, state) : evalNode(node.alternate, scope, state);
    }
    case 'binary': {
      if (node.op === '&&') {
        const leftState: EvalState = { missingOrInvalid: false };
        const left = evalNode(node.left, scope, leftState);
        if (leftState.missingOrInvalid || !left) {
          if (leftState.missingOrInvalid) state.missingOrInvalid = true;
          return false;
        }
        return Boolean(evalNode(node.right, scope, state));
      }
      if (node.op === '||') {
        const leftState: EvalState = { missingOrInvalid: false };
        const left = evalNode(node.left, scope, leftState);
        if (!leftState.missingOrInvalid && left) return left;
        return evalNode(node.right, scope, state);
      }
      if (node.op === '==' || node.op === '!=') {
        const leftIsNull = node.left.type === 'literal' && node.left.value === null;
        const rightIsNull = node.right.type === 'literal' && node.right.value === null;
        if (leftIsNull || rightIsNull) {
          const otherState: EvalState = { missingOrInvalid: false };
          const otherVal = evalNode(leftIsNull ? node.right : node.left, scope, otherState);
          const isNullish = otherState.missingOrInvalid || otherVal === null || otherVal === undefined;
          return node.op === '==' ? isNullish : !isNullish;
        }
      }

      const left = evalNode(node.left, scope, state);
      const right = evalNode(node.right, scope, state);
      if (node.op === '==') return left === right;
      if (node.op === '!=') return left !== right;
      if (node.op === '+' && (typeof left === 'string' || typeof right === 'string')) {
        if (left === undefined || right === undefined) {
          state.missingOrInvalid = true;
          return undefined;
        }
        return `${String(left)}${String(right)}`;
      }
      const a = asFiniteNumber(left, state);
      const b = asFiniteNumber(right, state);
      if (a === undefined || b === undefined) return undefined;
      switch (node.op) {
        case '+':
        case '-':
        case '*': {
          const result = node.op === '+' ? a + b : node.op === '-' ? a - b : a * b;
          if (!Number.isFinite(result)) {
            state.missingOrInvalid = true;
            return undefined;
          }
          return result;
        }
        case '/': {
          if (b === 0) {
            state.missingOrInvalid = true;
            return undefined;
          }
          const q = a / b;
          if (!Number.isFinite(q)) {
            state.missingOrInvalid = true;
            return undefined;
          }
          return q;
        }
        case '%': {
          if (b === 0) {
            state.missingOrInvalid = true;
            return undefined;
          }
          return a % b;
        }
        case '<':
          return a < b;
        case '<=':
          return a <= b;
        case '>':
          return a > b;
        case '>=':
          return a >= b;
      }
      return undefined;
    }
    case 'call':
      return evalCall(node.name, node.args, scope, state);
  }
}

function evalCall(name: string, args: ExprNode[], scope: Record<string, unknown>, state: EvalState): unknown {
  if (name === 'coalesce') {
    for (const arg of args) {
      const sub: EvalState = { missingOrInvalid: false };
      const val = evalNode(arg, scope, sub);
      if (!sub.missingOrInvalid && val !== null && val !== undefined) return val;
    }
    state.missingOrInvalid = true;
    return undefined;
  }

  const values = args.map((a) => evalNode(a, scope, state));
  if (state.missingOrInvalid) return undefined;

  switch (name) {
    case 'round': {
      const n = asFiniteNumber(values[0], state);
      if (n === undefined) return undefined;
      const d = values[1] === undefined ? 0 : Math.min(6, Math.max(0, Math.trunc(asFiniteNumber(values[1], state) ?? 0)));
      const factor = 10 ** d;
      const scaled = n * factor;
      const rounded = Math.round(scaled) / factor;
      if (!Number.isFinite(scaled) || !Number.isFinite(rounded)) {
        state.missingOrInvalid = true;
        return undefined;
      }
      return rounded;
    }
    case 'floor': {
      const n = asFiniteNumber(values[0], state);
      return n === undefined ? undefined : Math.floor(n);
    }
    case 'ceil': {
      const n = asFiniteNumber(values[0], state);
      return n === undefined ? undefined : Math.ceil(n);
    }
    case 'abs': {
      const n = asFiniteNumber(values[0], state);
      return n === undefined ? undefined : Math.abs(n);
    }
    case 'min': {
      const nums = values.map((v) => asFiniteNumber(v, state));
      if (state.missingOrInvalid || nums.length === 0) return undefined;
      return Math.min(...(nums as number[]));
    }
    case 'max': {
      const nums = values.map((v) => asFiniteNumber(v, state));
      if (state.missingOrInvalid || nums.length === 0) return undefined;
      return Math.max(...(nums as number[]));
    }
    case 'pct': {
      const ratio = asFiniteNumber(values[0], state);
      if (ratio === undefined) return undefined;
      const d = values[1] === undefined ? 0 : Math.min(4, Math.max(0, Math.trunc(asFiniteNumber(values[1], state) ?? 0)));
      const scaled = ratio * 100;
      if (!Number.isFinite(scaled)) {
        state.missingOrInvalid = true;
        return undefined;
      }
      return `${scaled.toFixed(d)}%`;
    }
    case 'fixed': {
      const n = asFiniteNumber(values[0], state);
      if (n === undefined) return undefined;
      const d = values[1] === undefined ? 1 : Math.min(6, Math.max(0, Math.trunc(asFiniteNumber(values[1], state) ?? 1)));
      return n.toFixed(d);
    }
    case 'ms': {
      const n = asFiniteNumber(values[0], state);
      if (n === undefined) return undefined;
      if (n >= 1000) {
        const d = values[1] === undefined ? 2 : Math.min(4, Math.max(0, Math.trunc(asFiniteNumber(values[1], state) ?? 2)));
        return `${(n / 1000).toFixed(d)}s`;
      }
      return `${Math.round(n)}ms`;
    }
    case 'tok': {
      const n = asFiniteNumber(values[0], state);
      if (n === undefined) return undefined;
      if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
      if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
      return `${Math.round(n)}`;
    }
    default:
      state.missingOrInvalid = true;
      return undefined;
  }
}

export interface SafeEvalResult {
  ok: boolean;
  value: unknown;
}

const AST_CACHE_MAX = 256;
const astCache = new Map<string, ExprNode>();

function parseCachedExpr(source: string): ExprNode {
  const cached = astCache.get(source);
  if (cached) return cached;
  const parsed = parseSafeExpr(source);
  if (astCache.size >= AST_CACHE_MAX) {
    const oldest = astCache.keys().next().value;
    if (oldest !== undefined) astCache.delete(oldest);
  }
  astCache.set(source, parsed);
  return parsed;
}

/**
 * Evaluates a safe expression against `scope`.
 * Returns `{ ok: false, value: undefined }` if parsing fails, any variable is missing/null,
 * or arithmetic yields `NaN`/`Infinity`.
 */
export function evalSafeExpr(source: string, scope: Record<string, unknown>): SafeEvalResult {
  try {
    const ast = parseCachedExpr(source);
    const state: EvalState = { missingOrInvalid: false };
    const value = evalNode(ast, scope, state);
    if (state.missingOrInvalid) return { ok: false, value: undefined };
    if (typeof value === 'number' && !Number.isFinite(value)) return { ok: false, value: undefined };
    return { ok: true, value };
  } catch {
    return { ok: false, value: undefined };
  }
}

const TEMPLATE_SLOT_RE = /\{\{([\s\S]*?)\}\}/g;

export function validateSafeTemplate(template: string): { ok: true } | { ok: false; error: string } {
  if (template.length > MAX_TEMPLATE_LENGTH) {
    return { ok: false, error: `Template exceeds maximum length (${MAX_TEMPLATE_LENGTH})` };
  }
  TEMPLATE_SLOT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_SLOT_RE.exec(template)) !== null) {
    const check = validateSafeExpr(match[1]!);
    if (!check.ok) return { ok: false, error: `Invalid template expression '{{${match[1]!}}}': ${check.error}` };
  }
  return { ok: true };
}

/**
 * Renders a template containing `{{ expr }}` slots.
 * Returns `null` (silent skip) if ANY slot fails, evaluates to `null`/`undefined`, or yields `NaN`/`Infinity`.
 */
export function renderSafeTemplate(template: string, scope: Record<string, unknown>): string | null {
  if (template.length > MAX_TEMPLATE_LENGTH) return null;
  let failed = false;
  const rendered = template.replace(TEMPLATE_SLOT_RE, (_full, inner: string) => {
    const res = evalSafeExpr(inner, scope);
    if (
      !res.ok ||
      res.value === null ||
      res.value === undefined ||
      typeof res.value === 'function' ||
      typeof res.value === 'object'
    ) {
      failed = true;
      return '';
    }
    return String(res.value);
  });
  return failed ? null : rendered;
}
