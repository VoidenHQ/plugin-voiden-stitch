/** The few parts of an OpenAPI document that Arazzo steps point to. */

export interface Operation {
  /** The document the operation is in, for following its `$ref`s. */
  root?: any;
  method: string;
  path: string;
  /** Server address without a trailing slash; null when the document gives none. */
  server: string | null;
  parameters: Array<{ name: string; in: string; required?: boolean }>;
  /** Content type of the request body when the step doesn't name one. */
  bodyType?: string;
  bodySchema?: any;
  responseSchema?: any;
  /** Security schemes of which any one is enough; empty when none is needed. */
  security: Array<Array<{ id: string; in?: string; name?: string }>>;
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

export const isObject = (value: any): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const list = (value: any): any[] => (Array.isArray(value) ? value : []);

export const has = (object: any, key: string) =>
  isObject(object) && Object.prototype.hasOwnProperty.call(object, key);

export function decodePointer(pointer: string): string[] {
  if (pointer === '' || pointer === '/') return pointer === '' ? [] : [''];
  return pointer.replace(/^\//, '').split('/').map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
}

export const encodePointer = (path: Array<string | number>) =>
  path.map((k) => `/${String(k).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');

const safeDecode = (text: string) => {
  try { return decodeURIComponent(text); } catch { return text; }
};

/** Follow local `$ref`s. Returns undefined for a missing target or a loop. */
export function deref(root: any, value: any): any {
  for (let i = 0; i < 20; i++) {
    if (!isObject(value) || typeof value.$ref !== 'string') return value;
    if (!value.$ref.startsWith('#')) return undefined;
    let target = root;
    for (const token of decodePointer(safeDecode(value.$ref.slice(1)))) target = has(target, token) ? target[token] : undefined;
    value = target;
  }
  return undefined;
}

/** The schema of a field inside a schema, or undefined when it isn't described. */
export function schemaAt(root: any, schema: any, path: Array<string | number>, seen = new Set<any>()): any {
  schema = deref(root, schema);
  // A schema can contain itself.
  if (!isObject(schema) || seen.has(schema)) return undefined;
  seen.add(schema);
  if (path.length === 0) return schema;
  const [key, ...rest] = path;
  if (has(schema.properties, String(key))) return schemaAt(root, schema.properties[String(key)], rest);
  if (schema.items && /^\d+$/.test(String(key))) return schemaAt(root, schema.items, rest);
  for (const part of [...list(schema.allOf), ...list(schema.oneOf), ...list(schema.anyOf)]) {
    const found = schemaAt(root, part, path, seen);
    if (found) return found;
  }
  return undefined;
}

/** `string`, `number`, `boolean`, `object` or `array`; undefined when unknown or when it can be text or not. */
export function schemaType(root: any, schema: any, seen = new Set<any>()): string | undefined {
  schema = deref(root, schema);
  if (!isObject(schema) || seen.has(schema)) return undefined;
  seen.add(schema);
  const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((t: any) => t && t !== 'null');
  if (types.length > 1) return types.includes('string') ? undefined : 'number';
  if (types.length === 1) return types[0] === 'integer' ? 'number' : types[0];
  if (schema.properties) return 'object';
  if (schema.items) return 'array';
  for (const part of list(schema.allOf)) {
    const type = schemaType(root, part, seen);
    if (type) return type;
  }
  const options = [...list(schema.oneOf), ...list(schema.anyOf)].map((s) => schemaType(root, s, seen));
  return options.length > 0 && options.every((t) => t === options[0]) ? options[0] : undefined;
}

function serverUrl(doc: any, item: any, op: any, documentUrl: string): string | null {
  if (doc.swagger) {
    if (!doc.host) return null;
    return `${doc.schemes?.includes('https') || !doc.schemes?.length ? 'https' : doc.schemes[0]}://${doc.host}${doc.basePath ?? ''}`.replace(/\/+$/, '');
  }
  const server = op.servers?.[0] ?? item.servers?.[0] ?? doc.servers?.[0];
  if (!server?.url) return null;
  let url = String(server.url).replace(/\{([^}]+)\}/g, (all, name) => String(server.variables?.[name]?.default ?? all));
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    if (/^https?:\/\//i.test(documentUrl)) url = new URL(url, documentUrl).href;
    else return url.replace(/\/+$/, '') === '' ? null : url.replace(/\/+$/, '');
  }
  return url.replace(/\/+$/, '');
}

function toOperation(doc: any, path: string, method: string, documentUrl: string): Operation | null {
  const item = deref(doc, doc.paths?.[path]);
  const op = has(item, method) ? deref(doc, item[method]) : undefined;
  if (!isObject(op)) return null;

  const parameters = new Map<string, any>();
  for (const raw of [...list(item.parameters), ...list(op.parameters)]) {
    const p = deref(doc, raw);
    if (isObject(p) && typeof p.name === 'string') parameters.set(`${p.in}:${p.name}`, p);
  }

  let bodyType: string | undefined;
  let bodySchema: any;
  if (doc.swagger) {
    const all = [...parameters.values()];
    const body = all.find((p) => p.in === 'body');
    const form = all.some((p) => p.in === 'formData');
    bodySchema = body?.schema;
    bodyType = op.consumes?.[0] ?? doc.consumes?.[0] ?? (form ? 'application/x-www-form-urlencoded' : body ? 'application/json' : undefined);
  } else {
    const content = deref(doc, op.requestBody)?.content;
    const types = Object.keys(content ?? {});
    bodyType = types.find((t) => /json/i.test(t)) ?? types[0];
    bodySchema = bodyType ? content[bodyType]?.schema : undefined;
  }

  const responses = isObject(op.responses) ? op.responses : {};
  const okCode = Object.keys(responses).find((c) => /^2/.test(c)) ?? (responses.default ? 'default' : undefined);
  const ok = okCode ? deref(doc, responses[okCode]) : undefined;
  const okTypes = Object.keys(ok?.content ?? {});
  const okType = okTypes.find((t) => /json/i.test(t)) ?? okTypes[0];

  const schemes = doc.components?.securitySchemes ?? doc.securityDefinitions ?? {};
  const security = list(op.security ?? doc.security).map((entry: any) =>
    Object.keys(entry ?? {}).map((id) => {
      const scheme = deref(doc, schemes[id]);
      return scheme?.type === 'apiKey' ? { id, in: scheme.in, name: scheme.name } : { id };
    }));

  return {
    root: doc,
    method: method.toUpperCase(),
    path,
    server: serverUrl(doc, item, op, documentUrl),
    parameters: [...parameters.values()].map((p) => ({ name: p.name, in: p.in, required: p.required })),
    bodyType,
    bodySchema,
    responseSchema: ok?.schema ?? (okType ? ok.content[okType]?.schema : undefined),
    security,
  };
}

export const isOpenApi = (doc: any) => isObject(doc) && (typeof doc.openapi === 'string' || doc.swagger !== undefined);

export function findOperationById(doc: any, operationId: string, documentUrl: string): Operation | null {
  for (const path of Object.keys(doc.paths ?? {})) {
    const item = deref(doc, doc.paths[path]);
    for (const method of METHODS) {
      if (has(item, method) && item[method]?.operationId === operationId) return toOperation(doc, path, method, documentUrl);
    }
  }
  return null;
}

/** `/paths/~1pets~1{id}/get` → its path and method. */
export function parseOperationPointer(pointer: string): { path: string; method: string } | null {
  const [root, path, method, ...rest] = decodePointer(safeDecode(pointer));
  if (root !== 'paths' || !path || !METHODS.includes(method) || rest.length > 0) return null;
  return { path, method };
}

export function findOperationByPath(doc: any, path: string, method: string, documentUrl: string): Operation | null {
  return toOperation(doc, path, method, documentUrl);
}
