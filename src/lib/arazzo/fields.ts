/**
 * Values of a response (or of the request that was sent), and how Arazzo, the
 * assertions table and the runtime-variables block each spell them. The two
 * Voiden forms can't reach every key; they return null rather than a path that
 * would read a different value.
 */
import { decodePointer, encodePointer } from './openapi';

export type FieldPath = Array<string | number>;

export type Field =
  | { source: 'status' | 'url' | 'method' }
  | { source: 'header' | 'requestHeader' | 'requestQuery' | 'requestPath'; name: string }
  | { source: 'body' | 'requestBody'; path: FieldPath };

const toPath = (tokens: string[]): FieldPath => tokens.map((t) => (/^(0|[1-9]\d*)$/.test(t) ? Number(t) : t));

/** What follows `$response.body`: `#/items/0/id`, and the `.items[0].id` form conditions allow. */
function parseBodyPath(rest: string): FieldPath | null {
  if (rest === '') return [];
  if (rest.startsWith('#')) return rest === '#' ? [] : rest[1] === '/' ? toPath(decodePointer(rest.slice(1))) : null;
  const path: FieldPath = [];
  let left = rest;
  while (left) {
    const m = /^(?:\.([^.[\]\s#]+)|\[(\d+)\]|\[(['"])(.*?)\3\])/.exec(left);
    if (!m) return null;
    path.push(m[2] !== undefined ? Number(m[2]) : m[1] ?? m[4]);
    left = left.slice(m[0].length);
  }
  return path;
}

export function parseField(expression: string): Field | null {
  const text = expression.trim();
  if (text === '$statusCode') return { source: 'status' };
  if (text === '$url') return { source: 'url' };
  if (text === '$method') return { source: 'method' };
  let m = /^\$(request|response)\.header\.([^\s#]+)$/.exec(text);
  if (m) return { source: m[1] === 'request' ? 'requestHeader' : 'header', name: m[2] };
  m = /^\$request\.(query|path)\.(.+)$/.exec(text);
  if (m) return { source: m[1] === 'query' ? 'requestQuery' : 'requestPath', name: m[2] };
  m = /^\$(request|response)\.(?:body|payload)(.*)$/s.exec(text);
  if (m) {
    const path = parseBodyPath(m[2]);
    return path && { source: m[1] === 'request' ? 'requestBody' : 'body', path };
  }
  return null;
}

export function toArazzo(field: Field): string {
  switch (field.source) {
    case 'status': return '$statusCode';
    case 'url': return '$url';
    case 'method': return '$method';
    case 'header': return `$response.header.${field.name}`;
    case 'requestHeader': return `$request.header.${field.name}`;
    case 'requestQuery': return `$request.query.${field.name}`;
    case 'requestPath': return `$request.path.${field.name}`;
    default: {
      const root = field.source === 'body' ? '$response.body' : '$request.body';
      return field.path.length ? `${root}#${encodePointer(field.path)}` : root;
    }
  }
}

/** For the Field column of the assertions table. */
export function toAssertionField(field: Field): string | null {
  if (field.source === 'status') return 'status';
  if (field.source === 'header' || field.source === 'requestHeader') {
    return /[.\s]/.test(field.name) ? null : `${field.source === 'header' ? 'headers' : 'requestHeader'}.${field.name}`;
  }
  if (field.source !== 'body') return null;
  let out = 'body';
  for (const key of field.path) {
    if (typeof key === 'number') out += `[${key}]`;
    else if (/^[A-Za-z_$][\w$]*$/.test(key)) out += `.${key}`;
    // The engine splits on dots and brackets even inside quotes, and reads digits as an index.
    else if (key === '' || /[.[\]"'\s]|\{\{|^\d+$/.test(key)) return null;
    else out += `["${key}"]`;
  }
  return out;
}

/** For the Value column of the runtime-variables block. */
export function toCapture(field: Field): string | null {
  const header = (root: string, name: string) => (/[.{}\s]/.test(name) ? null : `{{${root}.${name}}}`);
  switch (field.source) {
    case 'status': return '{{$res.status}}';
    case 'url': return '{{$req.url}}';
    case 'method': return '{{$req.method}}';
    case 'header': return header('$res.headers', field.name);
    case 'requestHeader': return header('$req.headers', field.name);
    case 'requestQuery':
    case 'requestPath': return null;
  }
  let out = field.source === 'body' ? '$res.body' : '$req.body';
  let afterIndex = false;
  for (const key of field.path) {
    if (typeof key === 'number') {
      if (afterIndex) return null; // `rows[0][1]` is not understood
      out += `[${key}]`;
      afterIndex = true;
    } else {
      if (key === '' || key !== key.trim() || /[.[\]{}\n]/.test(key)) return null;
      out += `.${key}`;
      afterIndex = false;
    }
  }
  return `{{${out}}}`;
}

/** Split `items[0].id` or `["a-b"].c` the way the assertion engine and the capture code do. */
export function splitVoidenPath(path: string): FieldPath {
  return path
    .split(/\.|\[/)
    .map((p) => p.replace(/\]$/, '').replace(/^(["'])(.*)\1$/, '$2'))
    .filter(Boolean)
    .map((p) => (/^\d+$/.test(p) ? Number(p) : p));
}

/** The Field column of the assertions table → a field, or null for one Arazzo has no name for. */
export function fromAssertionField(text: string): Field | null {
  const field = text.trim();
  if (field === 'status' || field === 'statusCode') return { source: 'status' };
  let m = /^requestHeaders?\.([^.]+)$/.exec(field);
  if (m) return { source: 'requestHeader', name: m[1] };
  m = /^headers?\.([^.]+)$/.exec(field);
  if (m) return m[1].toLowerCase() === 'set-cookie' ? null : { source: 'header', name: m[1] };
  if (/^(statusText|responseTime|duration)$|^(headers?|requestHeaders?)\./.test(field)) return null;
  if (/^response\.(?!body(?:$|[.[]))/.test(field)) return null;
  return { source: 'body', path: splitVoidenPath(field.replace(/^(?:response\.)?body(?=$|[.[])\.?/, '')) };
}

/** `$res.body.items[0].id` (without the braces) → a field. */
export function fromCapture(expression: string): Field | null {
  const m = /^\$(req|res)\.(.+)$/.exec(expression.trim());
  if (!m) return null;
  const isResponse = m[1] === 'res';
  const path = m[2].trim();
  if (isResponse && path === 'status') return { source: 'status' };
  if (!isResponse && path === 'url') return { source: 'url' };
  if (!isResponse && path === 'method') return { source: 'method' };
  const header = /^headers\.([^.]+)$/.exec(path);
  if (header) return header[1].toLowerCase() === 'set-cookie' ? null : { source: isResponse ? 'header' : 'requestHeader', name: header[1] };
  if (/^body(?=$|[.[])/.test(path)) return { source: isResponse ? 'body' : 'requestBody', path: splitVoidenPath(path.slice(4)) };
  return null;
}
