/**
 * A Stitch run → an Arazzo document plus the OpenAPI descriptions it needs.
 *
 * Arazzo steps can only point at operations of an API description, so one is
 * written per server, holding just the requests that are exported. Values of
 * variables are never written: they become inputs of the workflow. The only
 * exception is the server address, which other tools can't do without.
 */
import { fromAssertionField, fromCapture, toArazzo, type Field } from './fields';
import { has, isObject } from './openapi';
import type { Note } from './importArazzo';

export interface ExportFile {
  path: string;
  /** Editor document with linked blocks filled in. */
  doc: any;
}

export interface ExportOptions {
  /** Name for the workflow. */
  name: string;
  /** Name for the files, without an extension. */
  fileName: string;
  title: string;
  stopOnFailure: boolean;
  /** Stitch settings and other things that get left out. */
  notes?: Note[];
  /** Variables of the environment the run uses, for the server address only. */
  environment?: Record<string, string>;
}

export interface ArazzoExport {
  arazzo: any;
  descriptions: Array<{ fileName: string; document: any }>;
  notes: Note[];
  stepCount: number;
}

type Row = { key: string; value: string; file?: boolean };

const ident = (text: string, fallback: string) =>
  text.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || fallback;
const outputName = (text: string) => text.trim().replace(/[^A-Za-z0-9_-]+/g, '_') || 'value';

function unique(name: string, taken: Set<string>, separator = '-'): string {
  let out = name;
  for (let n = 2; taken.has(out); n++) out = `${name}${separator}${n}`;
  taken.add(out);
  return out;
}

function text(node: any): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.text === 'string') return node.text;
  return Array.isArray(node.content) ? node.content.map(text).join('') : typeof node.content === 'string' ? node.content : '';
}

const hasNode = (node: any, type: string): boolean =>
  node?.type === type || (Array.isArray(node?.content) && node.content.some((c: any) => hasNode(c, type)));

function cells(block: any): any[][] {
  const table = Array.isArray(block?.content) ? block.content.find((n: any) => n?.type === 'table') : undefined;
  return (Array.isArray(table?.content) ? table.content : [])
    .filter((r: any) => r?.type === 'tableRow' && r.attrs?.disabled !== true)
    .map((r: any) => (Array.isArray(r.content) ? r.content : []));
}

const rowsOf = (blocks: any[], type: string): Row[] =>
  blocks.filter((b) => b.type === type).flatMap(cells)
    .map((c) => ({ key: text(c[0]).trim(), value: text(c[1]).trim(), file: !!c[1]?.attrs?.file || hasNode(c[1], 'fileLink') }))
    .filter((r) => r.key && (r.value || r.file));

const TEMPLATE = /\{\{([^{}]+)\}\}/g;
/** Names of headers and query parameters that carry a credential. */
const SECRET_NAME = /^(proxy-)?authorization$|^cookie$|(api[-_]?key|token|secret)$/i;

const LEFT_OUT: Record<string, string> = {
  pre_script: 'The pre-request script is left out.',
  post_script: 'The post-request script is left out.',
  restFile: 'The file sent as the body is left out.',
  'data-source': 'The data block is left out.',
};
const OTHER_PROTOCOL = /^(gql|graphql|smethod$|surl$|socket|proto$|grpc|web-socket|mcp)/;

/** Text that means something other than itself inside a JSON body: `{ "id": {{id}} }`. */
const NOT_TEXT = ['number', 'boolean', 'object', 'array', 'null'];

export function exportArazzo(files: ExportFile[], options: ExportOptions): ArazzoExport {
  const notes: Note[] = [...(options.notes ?? [])];
  const inputs = new Map<string, any>();
  const inputNames = new Map<string, string>();
  const steps: any[] = [];
  const stepIds = new Set<string>();
  /** Runtime variable → the expression that reads it, as of the step being written. */
  const captured = new Map<string, { stepId: string; output: string; field: Field; outputs: Record<string, string> }>();
  const servers = new Map<string, { name: string; document: any; operations: Map<string, any> }>();

  const note = (where: string | undefined, message: string) => {
    if (!notes.some((n) => n.where === where && n.message === message)) notes.push({ where, message });
  };

  const input = (key: string, preferred: string, schema: any, description?: string): string => {
    let name = inputNames.get(key);
    if (!name) {
      name = unique(outputName(preferred), new Set(inputs.keys()), '_');
      inputNames.set(key, name);
      inputs.set(name, { ...schema, ...(description ? { description } : {}) });
    }
    return `$inputs.${name}`;
  };

  /** What `{{…}}` stands for, as an Arazzo expression. */
  const expression = (reference: string, where: string, schema: any = { type: 'string' }): string => {
    const name = reference.trim();
    if (name.startsWith('process.')) {
      const path = name.slice('process.'.length).trim();
      const exact = captured.get(path);
      if (exact) return `$steps.${exact.stepId}.outputs.${exact.output}`;
      // `process.user.id` reads a field of the captured `user`: give that field an output of its own.
      for (let cut = path.lastIndexOf('.'); cut > 0; cut = path.lastIndexOf('.', cut - 1)) {
        const base = captured.get(path.slice(0, cut));
        const field = base && 'path' in base.field && fromCapture(`$res.body.${path.slice(cut + 1)}`);
        if (base && 'path' in base.field && field && 'path' in field) {
          const output = outputName(path.replace(/\]$/, ''));
          base.outputs[output] = toArazzo({ ...base.field, path: [...base.field.path, ...field.path] });
          return `$steps.${base.stepId}.outputs.${output}`;
        }
      }
      note(where, `\`{{${name}}}\` isn't captured by an earlier request, so it is an input of the workflow.`);
      return input(name, path, schema);
    }
    if (name.startsWith('$')) {
      note(where, `\`{{${name}}}\` is a value Voiden generates. It is an input of the workflow.`);
      return input(name, name.slice(1), schema, 'Generated by Voiden');
    }
    return input(name, name.replace(/^\?/, '').replace(/^data\./, ''), schema);
  };

  /** `Bearer {{token}}` → `Bearer {$inputs.token}`; a lone variable → the bare expression. */
  const value = (raw: string, where: string): string => {
    const whole = /^\{\{([^{}]+)\}\}$/.exec(raw.trim());
    if (whole) return expression(whole[1], where);
    return raw.replace(TEMPLATE, (_, name) => `{${expression(name, where)}}`);
  };

  for (const file of files) {
    const base = file.path.replace(/\\/g, '/').split('/').pop()!.replace(/\.void$/i, '');
    const sections: Array<{ label?: string; blocks: any[] }> = [{ blocks: [] }];
    for (const node of Array.isArray(file.doc?.content) ? file.doc.content : []) {
      if (node?.type === 'request-separator') sections.push({ label: node.attrs?.label, blocks: [] });
      else if (node) sections[sections.length - 1].blocks.push(node);
    }
    const filled = sections.filter((s) => s.blocks.some((b) => b.type === 'request' || OTHER_PROTOCOL.test(b.type)));
    filled.forEach((section, i) => exportSection(section.blocks, base, filled.length > 1 ? section.label || String(i + 1) : '', filled.length > 1 ? `${file.path} (request ${i + 1})` : file.path));
  }

  function exportSection(blocks: any[], base: string, label: string, where: string) {
    const request = blocks.find((b) => b.type === 'request');
    const children = Array.isArray(request?.content) ? request.content : [];
    const url = text(children.find((c: any) => c.type === 'url')).trim();
    if (!request || !url || blocks.some((b) => OTHER_PROTOCOL.test(b.type))) {
      return note(where, 'Skipped: only HTTP requests can be exported.');
    }
    const method = (text(children.find((c: any) => c.type === 'method')).trim() || 'GET').toUpperCase();
    if (!/^(GET|PUT|POST|DELETE|OPTIONS|HEAD|PATCH|TRACE)$/.test(method)) {
      return note(where, `Skipped: OpenAPI has no ${method} method.`);
    }
    for (const block of blocks) if (LEFT_OUT[block.type]) note(where, LEFT_OUT[block.type]);
    const requestOptions = rowsOf(blocks, 'options-table');
    if (requestOptions.length) note(where, `Request options (${requestOptions.map((r) => `\`${r.key}\``).join(', ')}) are left out.`);

    // The number that keeps files in order (`01-login`) says nothing about the step.
    const stepId = unique(ident([base.replace(/^\d+[-_. ]+(?=\D)/, ''), label].filter(Boolean).join('-'), 'step'), stepIds);
    const parameters: any[] = [];
    const described: any[] = [];
    const add = (place: 'path' | 'query' | 'header' | 'cookie', name: string, v: any) => {
      const same = parameters.find((p) => p.in === place && (place === 'header' ? p.name.toLowerCase() === name.toLowerCase() : p.name === name));
      if (same) {
        // Arazzo allows each parameter once; a query key sent twice becomes a list.
        if (place === 'query') same.value = [...(Array.isArray(same.value) ? same.value : [same.value]), v];
        else same.value = v;
        return;
      }
      parameters.push({ name, in: place, value: v });
      if (place !== 'header' || !/^(accept|content-type|authorization)$/i.test(name)) {
        described.push({ name, in: place, ...(place === 'path' ? { required: true } : {}), schema: { type: 'string' } });
      }
    };

    const target = splitUrl(url, where);
    const pathRows = new Map(rowsOf(blocks, 'path-table').map((r) => [r.key, r.value]));
    for (const p of target.pathVariables) {
      add('path', p.name, p.template ? value(p.template, where) : pathRows.has(p.name) ? value(pathRows.get(p.name)!, where) : input(p.name, p.name, { type: 'string' }));
    }
    for (const r of [...target.query, ...rowsOf(blocks, 'query-table')]) add('query', r.key, secret(r.key, r.value, where));

    let contentType: string | undefined;
    for (const r of rowsOf(blocks, 'headers-table')) {
      if (r.key.toLowerCase() === 'content-type') contentType = r.value;
      else add('header', r.key, secret(r.key, r.value, where));
    }
    for (const r of rowsOf(blocks, 'cookies-table')) add('cookie', r.key, secret('cookie', r.value, where, r.key));
    auth(blocks, add, where);

    const body = requestBody(blocks, contentType, where);

    const step: any = { stepId };
    const heading = blocks.find((b) => b.type === 'heading');
    const title = text(heading).trim() || label;
    if (title && title !== stepId) step.description = title;
    const { source, operationId, rename } = describeOperation(target, method, stepId, title, described, body);
    step.operationId = `$sourceDescriptions.${source}.${operationId}`;
    for (const p of parameters) if (p.in === 'path') p.name = rename.get(p.name) ?? p.name;
    if (parameters.length) step.parameters = parameters;
    if (body) step.requestBody = { contentType: body.contentType, payload: body.payload };

    const criteria = blocks.filter((b) => b.type === 'assertions-table').flatMap(cells)
      .map((c) => criterion(text(c[1]).trim(), text(c[2]).trim(), text(c[3]).trim(), where)).filter((c) => c !== null);
    // Without assertions Voiden passes everything below 400.
    step.successCriteria = criteria.length ? criteria : [{ condition: '$statusCode < 400' }];

    const outputs: Record<string, string> = {};
    for (const r of rowsOf(blocks, 'runtime-variables')) {
      const m = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(r.value);
      const field = m && fromCapture(m[1]);
      if (!field) {
        note(where, `The runtime variable \`${r.key}\` (\`${r.value}\`) is left out. Arazzo has no expression for it.`);
        captured.delete(r.key);
        continue;
      }
      const output = unique(outputName(r.key), new Set(Object.keys(outputs)), '_');
      outputs[output] = toArazzo(field);
      captured.set(r.key, { stepId, output, field, outputs });
    }
    step.outputs = outputs;
    steps.push(step);
  }

  /** A credential written out in the file becomes an input, so the export can be shared. */
  function secret(header: string, raw: string, where: string, name = header): string {
    if (!SECRET_NAME.test(header) || /\{\{/.test(raw)) return value(raw, where);
    note(where, `The value of \`${name}\` is left out, because it looks like a credential. It is an input of the workflow.`);
    return input(`secret:${name}:${raw}`, name.toLowerCase(), { type: 'string' });
  }

  function auth(blocks: any[], add: (place: 'query' | 'header' | 'cookie', name: string, v: any) => void, where: string) {
    const usable = blocks.filter((b) => b.type === 'auth' && b.attrs?.authType && !['none', 'inherit'].includes(b.attrs.authType));
    const block = usable.find((b) => !b.attrs?.importedFrom) ?? usable[0];
    if (!block) return;
    const config = Object.fromEntries(rowsOf([block], 'auth').map((r) => [r.key, r.value]));
    const credential = (raw: string | undefined, name: string) => {
      if (raw && /\{\{/.test(raw)) return value(raw, where);
      if (raw) note(where, `The ${name} in the auth block is left out. It is an input of the workflow.`);
      return input(`auth:${name}:${raw ?? ''}`, name.replace(/ (\w)/g, (_, c) => c.toUpperCase()), { type: 'string' });
    };
    const inside = (v: string) => (/^\$/.test(v) ? `{${v}}` : v);
    switch (block.attrs.authType) {
      case 'bearer':
        return add('header', 'Authorization', `Bearer ${inside(credential(config.token, 'bearer token'))}`);
      case 'apiKey': {
        const place = config.add_to === 'query' ? 'query' : config.add_to === 'cookie' ? 'cookie' : 'header';
        return add(place, config.key || 'X-API-Key', credential(config.value, 'api key'));
      }
      case 'basic':
        note(where, 'Arazzo can’t encode a user name and password. The input `basicCredentials` takes them as base64 of `user:password`.');
        return add('header', 'Authorization', `Basic {${input('auth:basic', 'basicCredentials', { type: 'string' }, 'base64 of user:password')}}`);
      default:
        note(where, `The ${block.attrs.authType} auth is left out. Arazzo has no equivalent.`);
    }
  }

  interface Target { server: string; path: string; pathVariables: Array<{ name: string; template?: string }>; query: Row[] }

  function splitUrl(url: string, where: string): Target {
    const [address, search = ''] = [url.split('#')[0].split('?')[0], url.split('#')[0].split('?').slice(1).join('?')];
    const query = search.split('&').filter(Boolean).map((pair) => {
      const eq = pair.indexOf('=');
      return { key: decode(eq < 0 ? pair : pair.slice(0, eq)), value: eq < 0 ? '' : decode(pair.slice(eq + 1)) };
    }).filter((r) => r.key);

    // The server is everything up to the first slash after the host; a leading variable is taken as the server.
    const m = /^(\{\{[^{}]+\}\}|[a-z][a-z0-9+.-]*:\/\/)?((?:\{\{[^{}]+\}\}|[^/{])*)(.*)$/is.exec(address)!;
    let server = `${m[1] ?? ''}${m[2]}`;
    let rest = m[3];
    if (!/:\/\//.test(server) && !m[1]) server = `http://${server}`;
    server = server.replace(TEMPLATE, (all, name) => {
      const known = options.environment?.[name.trim()];
      return typeof known === 'string' && known ? known : all;
    });
    if (/\{\{/.test(server)) {
      note(where, `The server address \`${server}\` uses a variable without a value. Set the address in the exported OpenAPI file.`);
      server = 'https://api.example.com';
    } else {
      if (!/:\/\//.test(server)) server = `http://${server}`;
      server = server.replace(/\/\/[^/@]*@/, '//').replace(/[?#].*$/, '');
    }

    const pathVariables: Target['pathVariables'] = [];
    const names = new Set<string>();
    rest = rest.replace(/\{\{([^{}]+)\}\}|\{([^{}]+)\}/g, (_, template, plain) => {
      const name = unique(plain ?? outputName(template.trim().replace(/^process\./, '').replace(/^[?$]/, '')), names, '_');
      pathVariables.push(plain ? { name } : { name, template: `{{${template}}}` });
      return `{${name}}`;
    });
    return { server: server.replace(/\/+$/, ''), path: rest.startsWith('/') ? rest : `/${rest}`, pathVariables, query };
  }

  function describeOperation(target: Target, method: string, stepId: string, title: string, parameters: any[], body: Body | undefined) {
    let server = servers.get(target.server);
    if (!server) {
      const number = servers.size + 1;
      server = {
        name: number === 1 ? 'api' : `api${number}`,
        operations: new Map(),
        document: {
          openapi: '3.1.0',
          info: { title: `${options.title} (requests)`, version: '1.0.0', description: 'Describes the requests of the Arazzo workflow next to it. Exported from Voiden.' },
          servers: [{ url: target.server }],
          paths: {},
        },
      };
      servers.set(target.server, server);
    }
    // `/users/{id}` and `/users/{userId}` are the same path in OpenAPI.
    const key = `${method} ${target.path.replace(/\{[^}]+\}/g, '{}')}`;
    const rename = new Map<string, string>();
    let operation = server.operations.get(key);
    if (operation) {
      operation.names.forEach((name: string, i: number) => rename.set(target.pathVariables[i].name, name));
    } else {
      const shape = target.path.replace(/\{[^}]+\}/g, '{}');
      const path = Object.keys(server.document.paths).find((p) => p.replace(/\{[^}]+\}/g, '{}') === shape) ?? target.path;
      const names = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      names.forEach((name, i) => rename.set(target.pathVariables[i].name, name));
      operation = { names, value: { operationId: stepId, ...(title ? { summary: title } : {}), responses: { default: { description: 'Response' } } } };
      server.operations.set(key, operation);
      (server.document.paths[path] ??= {})[method.toLowerCase()] = operation.value;
    }
    const op = operation.value;
    for (const p of parameters) {
      const name = p.in === 'path' ? rename.get(p.name) ?? p.name : p.name;
      if (!op.parameters?.some((o: any) => o.in === p.in && o.name === name)) (op.parameters ??= []).push({ ...p, name });
    }
    if (body) {
      op.requestBody ??= { content: {} };
      op.requestBody.content[body.contentType] ??= { schema: body.schema };
    }
    return { source: server.name, operationId: op.operationId, rename };
  }

  interface Body { contentType: string; payload: any; schema: any }

  function requestBody(blocks: any[], declared: string | undefined, where: string): Body | undefined {
    const own = (type: string) => {
      const found = blocks.filter((b) => b.type === type && String(b.attrs?.body ?? '').trim());
      return found.find((b) => !b.attrs?.importedFrom) ?? found[0];
    };
    for (const type of ['multipart-table', 'url-table']) {
      const rows = rowsOf(blocks, type);
      if (!rows.length) continue;
      const payload: Record<string, any> = {};
      for (const r of rows) {
        if (r.file) { note(where, `The file in form field \`${r.key}\` is left out.`); continue; }
        const v = value(r.value, where);
        payload[r.key] = has(payload, r.key) ? [...(Array.isArray(payload[r.key]) ? payload[r.key] : [payload[r.key]]), v] : v;
      }
      const properties = Object.fromEntries(rows.map((r) => [r.key, r.file ? { type: 'string', format: 'binary' }
        : Array.isArray(payload[r.key]) ? { type: 'array', items: { type: 'string' } } : { type: 'string' }]));
      return { contentType: type === 'url-table' ? 'application/x-www-form-urlencoded' : 'multipart/form-data', payload, schema: { type: 'object', properties } };
    }
    const json = own('json_body');
    if (json) {
      const kind = json.attrs.contentType;
      if (kind === 'text' || kind === 'html') return textBody(json.attrs.body, declared ?? (kind === 'html' ? 'text/html' : 'text/plain'), where);
      return jsonBody(json.attrs.body, declared ?? 'application/json', where);
    }
    const xml = own('xml_body');
    if (xml) return textBody(xml.attrs.body, declared ?? (/xml/.test(xml.attrs.contentType ?? '') && xml.attrs.contentType.includes('/') ? xml.attrs.contentType : 'application/xml'), where);
    const yml = own('yml_body');
    if (yml) return textBody(yml.attrs.body, declared ?? (yml.attrs.contentType?.includes('/') ? yml.attrs.contentType : 'application/yaml'), where);
    return undefined;
  }

  function textBody(body: string, contentType: string, where: string): Body {
    return { contentType, payload: value(body, where), schema: { type: 'string' } };
  }

  function jsonBody(body: string, contentType: string, where: string): Body {
    const lone = /^\{\{([^{}]+)\}\}$/.exec(body.trim());
    if (lone) return { contentType, payload: expression(lone[1], where, {}), schema: {} };

    // Variables outside quotes make the text invalid JSON; swap them for a marker while it is parsed.
    const slots: string[] = [];
    const parts = body.match(/"(?:[^"\\]|\\.)*"|\{\{[^{}]+\}\}|\/\/[^\n]*|\/\*[\s\S]*?\*\/|[^"{/]+|[{/]/g) ?? [];
    // Comments never reach the server. Text the pattern can't take apart (a stray quote) is kept as it is.
    const readable = parts.join('') === body;
    const sent = readable ? parts.filter((p) => !/^\/[/*]/.test(p)).join('') : body;
    let longNumber = false;
    const plain = parts.map((part) => {
      if (part.startsWith('"')) return part;
      if (/^\/[/*]/.test(part)) return '';
      const m = /^\{\{([^{}]+)\}\}$/.exec(part);
      if (m) return `"\\u0000${slots.push(m[1]) - 1}\\u0000"`;
      if (/\d{16,}/.test(part)) longNumber = true;
      return part;
    }).join('');
    try {
      if (longNumber || !readable) throw new Error('has to stay text');
      const payload = walk(JSON.parse(plain));
      return { contentType, payload: payload.value, schema: payload.schema };
    } catch {
      return { contentType, payload: value(sent, where), schema: {} };
    }

    function walk(v: any): { value: any; schema: any } {
      if (typeof v === 'string') {
        const slot = /^\u0000(\d+)\u0000$/.exec(v);
        if (slot) return { value: expression(slots[Number(slot[1])], where, { type: NOT_TEXT }), schema: { type: NOT_TEXT } };
        // In braces the value is turned into text, which is what the quotes do in Voiden.
        return { value: v.replace(TEMPLATE, (_, name) => `{${expression(name, where)}}`), schema: { type: 'string' } };
      }
      if (Array.isArray(v)) {
        const items = v.map(walk);
        return { value: items.map((i) => i.value), schema: { type: 'array', ...(items[0] ? { items: items[0].schema } : {}) } };
      }
      if (isObject(v)) {
        const entries = Object.entries(v).map(([k, item]) => [k, walk(item)] as const);
        return {
          value: Object.fromEntries(entries.map(([k, i]) => [k, i.value])),
          schema: { type: 'object', properties: Object.fromEntries(entries.map(([k, i]) => [k, i.schema])) },
        };
      }
      return { value: v, schema: { type: v === null ? 'null' : typeof v } };
    }
  }

  function criterion(fieldText: string, operator: string, expected: string, where: string): any | null {
    if (!fieldText && !expected) return null;
    const left = `\`${[fieldText, operator, expected].filter(Boolean).join(' ')}\``;
    const field = fromAssertionField(fieldText);
    if (!field) {
      note(where, `The assertion ${left} is left out. Arazzo has no name for \`${fieldText}\`.`);
      return null;
    }
    const at = toArazzo(field);
    // A pointer with spaces or operators in it can't be read inside a condition.
    if (/[\s<>()=!&|]/.test(at)) {
      note(where, `The assertion ${left} is left out. Its field name can't be used in an Arazzo condition.`);
      return null;
    }
    const whole = /^\{\{([^{}]+)\}\}$/.exec(expected);
    const literal = () => (whole ? expression(whole[1], where)
      : /^(true|false|-?(0|[1-9]\d{0,14})(\.\d*[1-9])?)$/.test(expected) ? expected : `'${expected.replace(/'/g, "''")}'`);
    const pattern = (before: string, after: string) => ({
      context: at,
      condition: `${before}${expected.split(/(\{\{[^{}]+\}\})/).map((p) => {
        const m = /^\{\{([^{}]+)\}\}$/.exec(p);
        return m ? `{${expression(m[1], where)}}` : p.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
      }).join('')}${after}`,
      type: 'regex',
    });
    const mixed = !whole && /\{\{/.test(expected);
    const compare = (op: string) => (mixed && op === '==' ? pattern('^', '$') : mixed ? null : { condition: `${at} ${op} ${literal()}` });
    const none = () => {
      note(where, `The assertion ${left} is left out. Arazzo has no such check.`);
      return null;
    };
    switch (operator.toLowerCase() || 'equals') {
      case 'equals': case 'eq': case '==': case '===': return compare('==');
      case 'not-equals': case 'ne': case '!=': case '!==': return compare('!=') ?? none();
      case 'greater-than': case 'gt': case '>': return compare('>') ?? none();
      case 'less-than': case 'lt': case '<': return compare('<') ?? none();
      case 'greater-equal': case 'gte': case '>=': return compare('>=') ?? none();
      case 'less-equal': case 'lte': case '<=': return compare('<=') ?? none();
      case 'exists': case 'is-defined': return { condition: `${at} != null` };
      case 'not-exists': case 'is-null': case 'is-undefined': return { condition: `${at} == null` };
      case 'contains': case 'includes': return pattern('', '');
      case 'starts-with': case 'startswith': return pattern('^', '');
      case 'ends-with': case 'endswith': return pattern('', '$');
      case 'matches': case 'regex':
        return { context: at, condition: expected.replace(TEMPLATE, (_, name) => `{${expression(name, where)}}`), type: 'regex' };
      case 'is-truthy': case 'truthy': return { condition: at };
      default: return none();
    }
  }

  // An empty list of outputs isn't allowed; they are filled in by later steps, so check last.
  steps.forEach((step, i) => {
    if (Object.keys(step.outputs).length === 0) delete step.outputs;
    const next = steps[i + 1];
    if (!options.stopOnFailure && next) step.onFailure = [{ name: 'continue', type: 'goto', stepId: next.stepId }];
  });

  const list = [...servers.values()];
  const descriptions = list.map((s, i) => ({
    fileName: `${options.fileName}${i === 0 ? '' : `-${i + 1}`}.openapi.yaml`,
    document: s.document,
  }));
  return {
    arazzo: {
      arazzo: '1.0.1',
      info: { title: options.title, version: '1.0.0' },
      sourceDescriptions: list.map((s, i) => ({ name: s.name, url: `./${encodeURIComponent(descriptions[i].fileName)}`, type: 'openapi' })),
      workflows: [{
        workflowId: ident(options.name, 'workflow'),
        summary: options.title,
        ...(inputs.size ? { inputs: { type: 'object', properties: Object.fromEntries(inputs), required: [...inputs.keys()] } } : {}),
        steps,
      }],
    },
    descriptions,
    notes,
    stepCount: steps.length,
  };
}

function decode(text: string): string {
  if (text.includes('{{')) return text;
  try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch { return text; }
}
