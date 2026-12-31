/** Arazzo success criteria → rows of the assertions table. */
import { parseField, toAssertionField, type Field } from './fields';
import type { AssertionRow } from './voidFile';

export interface Criterion {
  condition?: string;
  context?: string;
  type?: string | { type?: string };
}

/** Turns an expression such as `$inputs.id` into `{{id}}` text, or null when it has no equivalent. */
export type ResolveText = (expression: string) => string | null;

export type CriterionResult = { rows: AssertionRow[]; comparesText?: boolean; needsValue?: boolean } | { problem: string };

type Token =
  | { kind: 'op'; value: string }
  | { kind: 'ref'; value: string }
  | { kind: 'literal'; value: string | number | boolean | null; text: string };

function tokenize(text: string): Token[] | null {
  const tokens: Token[] = [];
  let left = text.trim();
  while (left) {
    let m: RegExpExecArray | null;
    if ((m = /^(==|!=|<=|>=|&&|\|\||[<>!()])/.exec(left))) tokens.push({ kind: 'op', value: m[1] });
    else if ((m = /^'((?:[^']|'')*)'/.exec(left)) || (m = /^"([^"]*)"/.exec(left))) {
      const value = left[0] === "'" ? m[1].replace(/''/g, "'") : m[1];
      tokens.push({ kind: 'literal', value, text: value });
    } else if ((m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.])/.exec(left))) {
      const value = Number(m[0]);
      // Voiden compares the value's own text; a very long id must keep its digits.
      tokens.push({ kind: 'literal', value, text: Number.isInteger(value) && !Number.isSafeInteger(value) ? m[0] : String(value) });
    } else if ((m = /^(true|false|null)(?![\w])/.exec(left))) {
      tokens.push({ kind: 'literal', value: m[1] === 'null' ? null : m[1] === 'true', text: m[1] });
    } else if ((m = /^\$(?:(?!==|!=|<=|>=|&&|\|\|)[^\s<>()])+/.exec(left))) tokens.push({ kind: 'ref', value: m[0] });
    else return null;
    left = left.slice(m[0].length).trimStart();
  }
  return tokens;
}

/** Drop brackets around the whole list, then split it at an operator outside any brackets. */
function unwrap(tokens: Token[]): Token[] {
  while (tokens.length > 2 && isOp(tokens[0], '(')) {
    let depth = 0;
    const close = tokens.findIndex((t) => (isOp(t, '(') ? ++depth : isOp(t, ')') ? --depth : depth) === 0);
    if (close !== tokens.length - 1) break;
    tokens = tokens.slice(1, -1);
  }
  return tokens;
}

const isOp = (token: Token | undefined, value: string) => token?.kind === 'op' && token.value === value;

function split(tokens: Token[], op: string): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (isOp(token, '(')) depth++;
    if (isOp(token, ')')) depth--;
    if (depth === 0 && isOp(token, op)) parts.push([]);
    else parts[parts.length - 1].push(token);
  }
  return parts;
}

interface Comparison { field: string; op: string; literal?: Token & { kind: 'literal' }; text: string }

const FLIP: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' };

function comparison(tokens: Token[], resolve: ResolveText): Comparison | string {
  tokens = unwrap(tokens);
  if (tokens.length === 1 && tokens[0].kind === 'ref') return withField(tokens[0].value, 'truthy', '');
  if (tokens.length === 2 && isOp(tokens[0], '!') && tokens[1].kind === 'ref') return withField(tokens[1].value, 'falsy', '');
  if (tokens.length !== 3 || tokens[1].kind !== 'op') return 'Voiden has no check for this kind of condition';
  let [left, op, right] = tokens as [Token, Token & { kind: 'op' }, Token];
  let operator = op.value;
  if (!['==', '!=', '<', '<=', '>', '>='].includes(operator)) return 'Voiden has no check for this kind of condition';
  if (left.kind !== 'ref' || !parseField(left.value)) {
    [left, right] = [right, left];
    operator = FLIP[operator] ?? operator;
  }
  if (left.kind !== 'ref' || right.kind === 'op') return "it doesn't check a value of the response";
  if (right.kind === 'literal') {
    const result = withField(left.value, operator, right.text);
    return typeof result === 'string' ? result : { ...result, literal: right };
  }
  if (parseField(right.value)) return 'Voiden can’t compare two values of the same response';
  const text = resolve(right.value);
  return text === null ? `${right.value} has no equivalent` : withField(left.value, operator, text);
}

function withField(reference: string, op: string, text: string): Comparison | string {
  const parsed = parseField(reference);
  if (!parsed) return `${reference} isn't a value of the response`;
  const field = toAssertionField(parsed);
  return field ? { field, op, text } : `the assertions table can't address ${reference}`;
}

const OPERATORS: Record<string, string> = {
  '==': 'equals', '!=': 'not-equals', '<': 'less-than', '<=': 'less-equal', '>': 'greater-than', '>=': 'greater-equal',
  truthy: 'is-truthy', falsy: 'is-falsy',
};

function toRow(c: Comparison, description: string): AssertionRow | string {
  const row = (operator: string, expected = c.text): AssertionRow => ({ description, field: c.field, operator, expected });
  const equality = c.op === '==' || c.op === '!=';
  if (c.literal?.value === null) {
    if (!equality) return 'null can only be compared with == or !=';
    return row(c.op === '==' ? 'not-exists' : 'exists', '');
  }
  if (c.literal && equality && c.text === '') return row(c.op === '==' ? 'is-empty' : 'not-empty', '');
  // A table cell is trimmed and holds one line.
  if (c.text !== c.text.trim() || /[\r\n]/.test(c.text)) return "a table cell can't hold spaces around the text, or line breaks";
  return row(OPERATORS[c.op]);
}

const escapeRegex = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

function simple(condition: string, resolve: ResolveText): CriterionResult {
  const tokens = tokenize(condition);
  if (!tokens?.length) return { problem: "the condition couldn't be read" };
  const rows: AssertionRow[] = [];
  let comparesText = false;
  let needsValue = false;

  const add = (part: Token[], description: string): string | null => {
    part = unwrap(part);
    const all = split(part, '&&');
    const any = split(part, '||');
    if (any.length > 1) {
      // `a == 200 || a == 201` is one check when every side tests the same field.
      const options = any.map((o) => comparison(o, resolve));
      const same = options.every((o): o is Comparison =>
        typeof o !== 'string' && o.op === '==' && o.literal !== undefined && o.literal.value !== null && o.field === (options[0] as Comparison).field);
      if (!same) return 'Voiden can’t check “one or the other”';
      comparesText ||= options.some((o) => /[a-z]/i.test(String(o.literal!.value)) && typeof o.literal!.value === 'string');
      rows.push({ description, field: options[0].field, operator: 'matches', expected: `^(${options.map((o) => escapeRegex(o.text)).join('|')})$` });
      return null;
    }
    if (all.length > 1) {
      for (const p of all) {
        const problem = add(p, describe(p));
        if (problem) return problem;
      }
      return null;
    }
    const c = comparison(part, resolve);
    if (typeof c === 'string') return c;
    comparesText ||= typeof c.literal?.value === 'string' && /[a-z]/i.test(c.literal.value);
    needsValue ||= c.op === '!=' && c.literal?.value !== null && c.field !== 'status';
    const row = toRow(c, description);
    if (typeof row === 'string') return row;
    rows.push(row);
    return null;
  };

  const problem = add(tokens, condition.trim());
  return problem ? { problem } : { rows, comparesText, needsValue };
}

const describe = (tokens: Token[]) =>
  tokens.map((t) => (t.kind === 'literal' && typeof t.value === 'string' ? `'${t.text}'` : t.kind === 'literal' ? t.text : t.value)).join(' ');

/** A JSONPath that names one value, as the text after the root: `$.a[0]['b']`. Null for wildcards and filters. */
export function plainJsonPath(path: string): string | null {
  const m = /^\$((?:\.[^.[\]*?@()\s]+|\[\d+\]|\[(['"])[^'"]*\2\])*)$/.exec(path.trim());
  return m ? m[1] : null;
}

/** Add a plain JSONPath to a body field. */
export function extendField(field: Field, path: string): Field | null {
  if (field.source !== 'body') return null;
  const rest = plainJsonPath(path);
  const extra = rest === null ? null : parseField(`$response.body${rest}`);
  return extra?.source === 'body' ? { source: 'body', path: [...field.path, ...extra.path] } : null;
}

export function convertCriterion(criterion: Criterion, resolve: ResolveText): CriterionResult {
  const condition = String(criterion.condition ?? '').trim();
  const type = typeof criterion.type === 'object' ? criterion.type?.type : criterion.type;
  if (!condition) return { problem: 'the condition is empty' };
  if (!type || type === 'simple') return simple(condition, resolve);
  if (type !== 'regex' && type !== 'jsonpath') return { problem: `Voiden has no ${type} check` };

  const context = criterion.context ? parseField(criterion.context) : null;
  if (!context) return { problem: 'its context isn’t a value of the response' };

  if (type === 'regex') {
    const field = toAssertionField(context);
    if (!field) return { problem: `the assertions table can't address ${criterion.context}` };
    let missing: string | null = null;
    const pattern = condition.replace(/\{(\$[^{}]+)\}/g, (all, expression) => {
      const text = resolve(expression);
      if (text === null) missing = expression;
      return text ?? all;
    });
    if (missing) return { problem: `${missing} has no equivalent` };
    try { new RegExp(pattern.replace(/\{\{[^}]*\}\}/g, 'x')); } catch { return { problem: 'the pattern isn’t valid in JavaScript' }; }
    return { rows: [{ description: `${criterion.context} matches ${condition}`, field, operator: 'matches', expected: pattern }] };
  }

  const description = `${criterion.context} has ${condition}`;
  const whole = condition.endsWith('[*]') ? condition.slice(0, -3) : condition;
  const target = extendField(context, whole);
  const field = target && toAssertionField(target);
  if (!field) return { problem: 'Voiden has no check for JSONPath filters' };
  return { rows: [{ description, field, operator: whole === condition ? 'exists' : 'not-empty', expected: '' }] };
}
