/**
 * Arazzo document → `.void` files plus one Stitch file per workflow.
 *
 * Inputs become `{{name}}` variables, step outputs become runtime variables
 * (`{{process.name}}`), success criteria become assertions. Voiden runs the
 * requests in order, so retries and branches have no equivalent; those, and
 * everything else that is left out, are listed in the Stitch file.
 */
import { convertCriterion, extendField, type Criterion } from './conditions';
import { parseField, toCapture, type Field, type FieldPath } from './fields';
import {
  decodePointer, deref, findOperationById, findOperationByPath, has, isObject, isOpenApi, parseOperationPointer, schemaAt, schemaType,
  type Operation,
} from './openapi';
import { assertionsBlock, bodyBlock, oneLine, prose, requestBlock, stitchBlock, tableBlock, voidFile, type AssertionRow, type VoidBlock } from './voidFile';

export interface Note { where?: string; message: string }

/** An API description the Arazzo document names, already read and parsed. */
export interface Source { name: string; type?: string; url: string; doc?: any; error?: string }

export interface ImportedFile { path: string; content: string }

export interface ArazzoImport {
  /** Folder name to suggest; every path below is relative to it. */
  folder: string;
  /** Stitch files, one per workflow. */
  stitches: Array<{ path: string; build: (folder: string) => string }>;
  requests: ImportedFile[];
  noteCount: number;
}

type Value =
  | { kind: 'literal'; value: any }
  /** `type` is the value's own type when known; `embedded` means it was written inside a longer string or in braces. */
  | { kind: 'template'; text: string; type?: string; embedded?: boolean }
  | { kind: 'unsupported'; reason: string };

interface StepFile {
  fileName: string;
  title: string;
  description?: string;
  blocks: VoidBlock[];
  assertions: AssertionRow[];
  captures: Array<[string, string]>;
}

type Outputs = (name: string, path: FieldPath) => Value;

interface Scope {
  workflowId: string;
  inputSchema: any;
  /** Values passed by a calling step; absent for a workflow that is run directly. */
  bound?: Map<string, Value>;
  steps: Map<string, Outputs>;
  allSteps: Set<string>;
  outputs: Outputs;
}

/** A step that runs this workflow. Its requests are added to the calling workflow's own. */
interface Caller {
  bound: Map<string, Value>;
  chain: string[];
  into: Compiled;
  label: string;
  /** Set once the workflow is compiled. */
  scope?: Scope;
}

interface Compiled {
  id: string;
  title: string;
  description?: string;
  files: StepFile[];
  notes: Note[];
  /** Workflows that have to run first. */
  before: string[];
  scope: Scope;
  inputs: Map<string, { description?: string; value?: string }>;
  stopOnFailure: boolean;
}

const unsupported = (reason: string): Value => ({ kind: 'unsupported', reason });
const words = (list: string[]) => list.map((w) => `\`${w}\``).join(', ');
export const slug = (text: string, fallback: string) =>
  text.trim().replace(/[^A-Za-z0-9_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || fallback;
const variable = (name: string) => name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'value';
const list = (value: any): any[] => (Array.isArray(value) ? value : []);
const objects = (value: any): Array<Record<string, any>> => list(value).filter(isObject);

/** Requests and workflow calls in one import; far more than anyone writes. */
const MAX_WORK = 10000;
/** Outputs that pass on other outputs, one inside the other. */
const MAX_DEPTH = 100;

function firstFree(name: string, taken: (name: string) => boolean): string {
  let out = name;
  for (let n = 2; taken(out); n++) out = `${name}-${n}`;
  return out;
}

export const isArazzo = (doc: any) => isObject(doc) && typeof doc.arazzo === 'string' && Array.isArray(doc.workflows);

export function importArazzo(doc: any, sources: Source[]): ArazzoImport {
  if (!isArazzo(doc)) throw new Error('This file is not an Arazzo workflow.');
  if (!/^1\./.test(doc.arazzo)) throw new Error(`Arazzo ${doc.arazzo} is not supported, only 1.x.`);

  const workflows = new Map<string, any>();
  for (const w of doc.workflows) {
    if (!isObject(w) || w.workflowId === undefined) continue;
    const workflowId = firstFree(String(w.workflowId), (id) => workflows.has(id));
    workflows.set(workflowId, { ...w, workflowId });
  }
  if (workflows.size === 0) throw new Error('This Arazzo file has no workflows.');

  // Workflows that run each other can multiply without end, and outputs can refer to themselves.
  let work = 0;
  const count = () => {
    if (++work > MAX_WORK) throw new Error('This Arazzo file is too large to import.');
  };
  let depth = 0;

  const compiled = new Map<string, Compiled>();
  const takenNames = new Set<string>();
  const uniqueName = (...candidates: string[]) => {
    let name = candidates.find((c) => !takenNames.has(c));
    for (let n = 2; !name; n++) {
      const next = `${candidates[candidates.length - 1]}_${n}`;
      if (!takenNames.has(next)) name = next;
    }
    takenNames.add(name);
    return name;
  };

  /** `{ reference: $components.parameters.page, value }` → the object it names. */
  const reusable = (kind: string, item: any): any => {
    if (!isObject(item) || typeof item.reference !== 'string') return item;
    const m = /^\$components\.(\w+)\.(.+)$/.exec(item.reference.trim());
    const target = m && m[1] === kind && has(doc.components?.[kind], m[2]) ? doc.components[kind][m[2]] : undefined;
    return target && item.value !== undefined ? { ...target, value: item.value } : target;
  };

  /** Workflow-level lists apply to every step; a step's own entry replaces the one with the same name. */
  const merged = (kind: string, outer: any, inner: any): any[] => {
    const out = new Map<string, any>();
    for (const raw of [...list(outer), ...list(inner)]) {
      const item = reusable(kind, raw);
      if (isObject(item)) out.set(`${item.in ?? ''}:${item.name}`, item);
    }
    return [...out.values()];
  };

  const sourceNamed = (name: string) =>
    sources.find((s) => s.name === name) ?? sources.find((s) => s.name.toLowerCase() === name.toLowerCase());

  type Found = { operation: Operation } | { problem: string };

  const findOperation = (step: any): Found => {
    if (typeof step.operationPath === 'string') {
      const m = /^\{?\$sourceDescriptions\.([\w-]+)(?:\.url)?\}?#(\/.*)$/.exec(step.operationPath.trim());
      const pointer = m && parseOperationPointer(m[2]);
      if (!m || !pointer) return { problem: `couldn't read \`operationPath\` ${step.operationPath}` };
      const source = sourceNamed(m[1]);
      if (!source) return { problem: `there is no source description named \`${m[1]}\`` };
      if (!source.doc) {
        // The path says enough to write the request; only the server address is missing.
        return { operation: { ...pointer, method: pointer.method.toUpperCase(), server: null, parameters: [], security: [] } };
      }
      const operation = findOperationByPath(source.doc, pointer.path, pointer.method, source.url);
      return operation ? { operation } : { problem: `${pointer.method.toUpperCase()} ${pointer.path} isn't in \`${source.name}\`` };
    }
    const raw = String(step.operationId).trim();
    const m = /^\$sourceDescriptions\.([\w-]+)\.(.+)$/.exec(raw);
    const candidates = m ? [sourceNamed(m[1])].filter((s): s is Source => !!s) : sources;
    if (m && candidates.length === 0) return { problem: `there is no source description named \`${m[1]}\`` };
    const id = m ? m[2] : raw;
    for (const source of candidates) {
      const operation = source.doc && findOperationById(source.doc, id, source.url);
      if (operation) return { operation };
    }
    const unread = candidates.filter((s) => !s.doc);
    return {
      problem: unread.length > 0
        ? `operation \`${id}\` couldn't be looked up, because ${words(unread.map((s) => s.name))} couldn't be read`
        : `operation \`${id}\` isn't in the API description`,
    };
  };

  function compile(workflow: any, caller?: Caller): Compiled {
    const chain = [...(caller?.chain ?? []), workflow.workflowId];
    count();
    const stepIds = new Set<string>();
    const steps = orderSteps(objects(workflow.steps).map((s, i) => {
      const stepId = firstFree(String(s.stepId ?? `step-${i + 1}`), (id) => stepIds.has(id));
      stepIds.add(stepId);
      return { ...s, stepId };
    }));
    const scope: Scope = {
      workflowId: workflow.workflowId,
      inputSchema: deref(doc, workflow.inputs),
      bound: caller?.bound,
      steps: new Map(),
      allSteps: new Set(steps.map((s) => s.stepId)),
      outputs: () => unsupported('it is not available'),
    };
    const result: Compiled = caller?.into ?? {
      id: workflow.workflowId,
      title: oneLine(String(workflow.summary || workflow.workflowId)),
      description: workflow.description ? String(workflow.description) : undefined,
      files: [],
      notes: [],
      before: [],
      scope,
      inputs: new Map(),
      stopOnFailure: true,
    };
    if (!caller) compiled.set(workflow.workflowId, result);

    const label = (stepId?: string) => [caller?.label, stepId].filter(Boolean).join(' → ') || undefined;
    const note = (stepId: string | undefined, message: string) => {
      const where = label(stepId);
      if (!result.notes.some((n) => n.where === where && n.message === message)) result.notes.push({ where, message });
    };

    scope.outputs = (name, path) => {
      const [definition, rest] = lookup(workflow.outputs, name, path);
      return definition === undefined
        ? unsupported(`workflow \`${workflow.workflowId}\` has no output \`${name}\``)
        : evaluateOutput(definition, rest);
    };

    /** An output that is an expression over inputs and earlier steps (not over a response). */
    const evaluateOutput = (definition: any, path: FieldPath): Value => {
      if (isSelector(definition)) {
        const extra = selectorPath(definition);
        return extra ? resolve(definition.context, [...extra, ...path]) : unsupported('its selector has no equivalent');
      }
      return typeof definition === 'string' ? resolve(definition, path) : { kind: 'literal', value: definition };
    };

    const resolveInput = (reference: string, path: FieldPath): Value => {
      // Input names may hold dots, and `$inputs.product.id` is also used for a field of `product`.
      const known = (name: string) => scope.bound?.has(name) || schemaAt(doc, scope.inputSchema, [name]) !== undefined;
      let name = reference;
      while (!known(name) && name.includes('.')) name = name.slice(0, name.lastIndexOf('.'));
      if (!known(name)) name = reference;
      else if (name !== reference) path = [...reference.slice(name.length + 1).split('.'), ...path];

      const schema = schemaAt(doc, scope.inputSchema, [name]);
      const value = scope.bound?.get(name);
      if (value) {
        if (path.length === 0) return value;
        if (value.kind === 'literal') return { kind: 'literal', value: path.reduce((v: any, k) => v?.[k], value.value) };
        if (value.kind === 'unsupported') return value;
        const m = /^\{\{([^{}]+)\}\}$/.exec(value.text);
        return m && !m[1].startsWith('process.') ? resolveNamed(`${m[1]}_${path.join('_')}`, schemaAt(doc, schema, path)) : unsupported('a field of a passed value has no equivalent');
      }
      if (caller && schema?.default !== undefined && path.length === 0) return { kind: 'literal', value: schema.default };
      return resolveNamed([name, ...path].join('_'), schemaAt(doc, schema, path));
    };

    const resolveNamed = (raw: string, schema: any): Value => {
      const name = variable(raw);
      if (!result.inputs.has(name)) {
        const value = schema?.default;
        result.inputs.set(name, {
          description: schema?.description ? oneLine(String(schema.description)) : undefined,
          value: value === undefined || value === null || value === '' ? undefined : typeof value === 'object' ? JSON.stringify(value) : String(value),
        });
      }
      return { kind: 'template', text: `{{${name}}}`, type: schemaType(doc, schema) };
    };

    /** A runtime expression used as a value. */
    const resolve = (expression: string, path: FieldPath = []): Value => {
      if (depth > MAX_DEPTH) return unsupported('it refers to itself');
      depth++;
      try { return resolveExpression(expression, path); } finally { depth--; }
    };

    const resolveExpression = (expression: string, path: FieldPath): Value => {
      const [head, pointer] = splitPointer(expression.trim());
      path = [...pointer, ...path];
      let m = /^\$inputs\.(.+)$/.exec(head);
      if (m) return resolveInput(m[1], path);
      m = /^\$steps\.([\w-]+)\.outputs\.(.+)$/.exec(head);
      if (m) {
        const outputs = scope.steps.get(m[1]);
        if (outputs) return outputs(m[2], path);
        return unsupported(scope.allSteps.has(m[1]) ? `step \`${m[1]}\` has no value to use at that point` : `there is no step \`${m[1]}\``);
      }
      m = /^\$workflows\.([\w-]+)\.(inputs|outputs)\.(.+)$/.exec(head);
      if (m) {
        const other = compiled.get(m[1]);
        if (!other || !result.before.includes(m[1])) return unsupported(`workflow \`${m[1]}\` doesn't run before this one`);
        return m[2] === 'outputs' ? other.scope.outputs(m[3], path) : resolveNamed([m[3], ...path].join('_'), schemaAt(doc, other.scope.inputSchema, [m[3], ...path]));
      }
      m = /^\$sourceDescriptions\.([\w-]+)\.url$/.exec(head);
      if (m && sourceNamed(m[1])) return { kind: 'literal', value: sourceNamed(m[1])!.url };
      return unsupported('it has no equivalent');
    };

    /** Any value in a parameter or a body: a constant, an expression, or text with `{$expressions}` in it. */
    const evaluate = (value: any): Value => {
      if (isSelector(value)) return evaluateOutput(value, []);
      if (typeof value !== 'string') return { kind: 'literal', value };
      if (isExpression(value)) return resolve(value);
      const only = /^\{(\$[^{}]+)\}$/.exec(value);
      if (only && isExpression(only[1])) {
        const inner = resolve(only[1]);
        return inner.kind === 'template' ? { ...inner, embedded: true } : inner;
      }
      let failed: Value | undefined;
      let found = false;
      const text = value.replace(/\{(\$[^{}]+)\}/g, (all, expression) => {
        if (!isExpression(expression)) return all;
        found = true;
        const inner = resolve(expression);
        if (inner.kind === 'unsupported') failed ??= unsupported(`${expression}: ${inner.reason}`);
        return inner.kind === 'template' ? inner.text : inner.kind === 'literal' ? asText(inner.value) : all;
      });
      return failed ?? (found ? { kind: 'template', text, type: 'string' } : { kind: 'literal', value });
    };

    result.before = caller ? result.before : dependencies(workflow, note);

    const checkFlow = steps.map((step, index) => flow(step, index));
    if (!caller) result.stopOnFailure = !(steps.length > 1 && checkFlow.slice(0, -1).every((f) => f === 'continue'));

    /** Report retries and branches. Returns whether the step carries on after a failure. */
    function flow(step: any, index: number): 'continue' | 'stop' {
      const next = steps[index + 1]?.stepId;
      const plain = (action: any, type: string) => action.type === type && list(action.criteria).length === 0;
      const success = merged('successActions', workflow.successActions, step.onSuccess)
        .filter((a) => !(plain(a, 'goto') && a.stepId === next && next) && !(plain(a, 'end') && !next));
      const failure = merged('failureActions', workflow.failureActions, step.onFailure);
      const goesOn = failure.length === 1 && plain(failure[0], 'goto') && next !== undefined && failure[0].stepId === next;
      const problems = goesOn ? [] : failure.filter((a) => !plain(a, 'end'));
      if (success.length) note(step.stepId, `Rules for what to do on success (${words(success.map((a) => String(a.name)))}) are left out. Voiden always runs the next request.`);
      const retries = problems.filter((a) => a.type === 'retry');
      const others = problems.filter((a) => a.type !== 'retry');
      if (retries.length) note(step.stepId, `Retries (${words(retries.map((a) => String(a.name)))}) are left out. Voiden sends each request once.`);
      if (others.length) note(step.stepId, `Rules for what to do on failure (${words(others.map((a) => String(a.name)))}) are left out. Stitch stops at the first failure.`);
      return goesOn ? 'continue' : 'stop';
    }

    for (const step of steps) {
      const id: string = step.stepId;
      if (step.timeout !== undefined) note(id, `The ${step.timeout} ms timeout is left out.`);
      if (typeof step.workflowId === 'string') callWorkflow(step);
      else if (step.channelPath !== undefined || step.action !== undefined || step.correlationId !== undefined) {
        note(id, 'Skipped: it sends or receives an AsyncAPI message, and only HTTP requests can be imported.');
      } else if (typeof step.operationId === 'string' || typeof step.operationPath === 'string') request(step);
      else note(id, 'Skipped: it names no operation.');
    }

    function callWorkflow(step: any) {
      const id: string = step.stepId;
      const target = workflows.get(step.workflowId);
      if (!target) return note(id, `Skipped: workflow \`${step.workflowId}\` is not in this file.`);
      if (chain.includes(step.workflowId)) return note(id, `Skipped: workflow \`${step.workflowId}\` calls itself.`);
      const bound = new Map<string, Value>();
      // A header or query set for the whole workflow is not an input of the one it runs.
      const shared = list(workflow.parameters).filter((p) => reusable('parameters', p)?.in === undefined);
      for (const p of merged('parameters', shared, step.parameters)) {
        const value = evaluate(p.value);
        if (value.kind === 'unsupported') note(id, `Input \`${p.name}\` is left out: ${value.reason}.`);
        bound.set(p.name, value);
      }
      const call: Caller = { bound, chain, into: result, label: label(id)! };
      compile(target, call);
      const inner = call.scope!;
      if (list(step.successCriteria).length) note(id, 'Its own success criteria are left out. The requests of the workflow it runs keep theirs.');
      scope.steps.set(id, (name, path) => {
        const [definition, rest] = lookup(step.outputs, name, path);
        if (definition === undefined) return inner.outputs(name, path);
        const m = typeof definition === 'string' && /^\$outputs\.([^#]+)(?:#(.*))?$/.exec(definition.trim());
        return m ? inner.outputs(m[1], [...pointerPath(m[2]), ...rest]) : evaluateOutput(definition, rest);
      });
    }

    function request(step: any) {
      count();
      const id: string = step.stepId;
      const found = findOperation(step);
      if ('problem' in found) return note(id, `Skipped: ${found.problem}.`);
      const { operation } = found;

      let server = operation.server;
      if (server === null || server.startsWith('/')) {
        const base = resolveNamed('baseUrl', undefined) as { text: string };
        server = `${base.text}${server ?? ''}`;
        result.inputs.get('baseUrl')!.description ??= 'Address of the API; its description gives none';
      }

      const tables = { header: [] as Array<[string, string]>, query: [] as Array<[string, string]>, path: [] as Array<[string, string]>, cookie: [] as Array<[string, string]> };
      const sent = new Map<string, Value>();
      let querystring = '';

      for (const p of merged('parameters', workflow.parameters, step.parameters)) {
        const place = p.in ?? operation.parameters.find((o) => o.name === p.name)?.in;
        const value = evaluate(p.value);
        if (value.kind === 'unsupported') {
          note(id, `Parameter \`${p.name}\` is left out: ${typeof p.value === 'string' ? `\`${p.value}\`, ` : ''}${value.reason}.`);
          continue;
        }
        sent.set(`${place}:${place === 'header' ? String(p.name).toLowerCase() : p.name}`, value);
        if (place === 'querystring') {
          querystring = asText(textOf(value));
          continue;
        }
        if (!has(tables, place)) {
          note(id, `Parameter \`${p.name}\` is left out: the file doesn't say where it goes.`);
          continue;
        }
        const table = tables[place as keyof typeof tables];
        const values = value.kind === 'literal' && Array.isArray(value.value) && place === 'query' ? value.value : [textOf(value)];
        for (const v of values) {
          if (asText(v).trim() === '') note(id, `Parameter \`${p.name}\` is left out: Voiden doesn't send empty values.`);
          else table.push([String(p.name), asText(v)]);
        }
      }

      for (const [, name] of operation.path.matchAll(/\{([^}]+)\}/g)) {
        if (tables.path.some(([key]) => key === name)) continue;
        tables.path.push([name, (resolveNamed(name, undefined) as { text: string }).text]);
        note(id, `The path needs \`${name}\`, but the step gives no value for it. Set \`{{${variable(name)}}}\`.`);
      }

      const blocks: VoidBlock[] = [];
      const body = step.requestBody ? requestBody(step, operation) : undefined;
      if (body?.contentType && !tables.header.some(([k]) => k.toLowerCase() === 'content-type')) tables.header.push(['Content-Type', body.contentType]);

      // Scenario values don't reach the cookies table, so a cookie that uses a variable goes in a header.
      if (tables.cookie.some(([, v]) => v.includes('{{'))) {
        tables.header.push(['Cookie', tables.cookie.map(([k, v]) => `${k}=${v}`).join('; ')]);
        tables.cookie = [];
      }

      blocks.push(requestBlock(operation.method, `${server}${operation.path}${querystring ? `?${querystring.replace(/^\?/, '')}` : ''}`));
      if (tables.header.length) blocks.push(tableBlock('headers-table', tables.header));
      if (tables.query.length) blocks.push(tableBlock('query-table', tables.query));
      if (tables.path.length) blocks.push(tableBlock('path-table', tables.path));
      if (tables.cookie.length) blocks.push(tableBlock('cookies-table', tables.cookie));
      if (body) blocks.push(body.block);

      if (operation.security.length && !operation.security.some((all) => all.every((s) => sent.has(`${s.in ?? 'header'}:${s.in && s.in !== 'header' ? s.name : (s.name ?? 'authorization').toLowerCase()}`)))) {
        note(id, `The API asks for sign-in here (${words(operation.security[0].map((s) => s.id))}), but the step sends none. Add an auth block to the request.`);
      }

      const file: StepFile = {
        fileName: slug([...(caller ? caller.label.split(' → ') : []), id].join('-'), 'step'),
        title: id,
        description: step.description ? String(step.description) : undefined,
        blocks,
        assertions: [],
        captures: [],
      };
      result.files.push(file);

      for (const criterion of objects(step.successCriteria) as Criterion[]) {
        const inputsBefore = new Set(result.inputs.keys());
        let usesInput = false;
        const converted = convertCriterion(criterion, (expression) => {
          const value = resolve(expression);
          if (value.kind === 'unsupported') return null;
          const text = asText(textOf(value));
          if (/\{\{(?!process\.)/.test(text)) usesInput = true;
          return text;
        });
        if ('problem' in converted) {
          for (const name of result.inputs.keys()) if (!inputsBefore.has(name)) result.inputs.delete(name);
          note(id, `Check left out: \`${oneLine(String(criterion.condition ?? ''))}\` (${converted.problem}).`);
          continue;
        }
        if (converted.comparesText) note(undefined, 'Text checks tell capitals and small letters apart in Voiden; in Arazzo they don’t.');
        if (converted.needsValue) note(undefined, 'A `!=` check fails in Voiden when the response doesn’t have the field at all; in Arazzo it passes.');
        if (usesInput) note(id, `The check \`${oneLine(String(criterion.condition))}\` uses an input. Set it in your environment: checks don't read the scenario values of the Stitch block.`);
        file.assertions.push(...converted.rows);
      }

      // Each output is captured once under a name of its own; a field of an output gets its own capture.
      const captured = new Map<string, Value>();
      const capture = (name: string, field: Field): Value => {
        const expression = toCapture(field);
        if (!expression) return unsupported('Voiden can’t capture that value');
        const known = file.captures.find(([, e]) => e === expression);
        const type = field.source === 'status' ? 'number'
          : field.source === 'body' ? schemaType(operation.root, schemaAt(operation.root, operation.responseSchema, field.path))
            : field.source === 'requestBody' ? undefined : 'string';
        const variableName = known?.[0] ?? uniqueName(variable(name), variable(`${id}_${name}`));
        if (!known) file.captures.push([variableName, expression]);
        return { kind: 'template', text: `{{process.${variableName}}}`, type };
      };
      const output: Outputs = (name, path) => {
        const [definition, rest] = lookup(step.outputs, name, path);
        if (definition === undefined) return unsupported(`step \`${id}\` has no output \`${name}\``);
        const key = JSON.stringify([name, path]);
        if (!captured.has(key)) captured.set(key, readOutput(definition, rest, [name, ...rest].join('_')));
        return captured.get(key)!;
      };
      const readOutput = (definition: any, rest: FieldPath, name: string): Value => {
        const selector = isSelector(definition);
        const expression = selector ? definition.context : definition;
        if (typeof expression !== 'string') return { kind: 'literal', value: expression };
        let field = parseField(expression);
        if (!field) return evaluateOutput(definition, rest);
        if (field.source === 'requestQuery' || field.source === 'requestPath') {
          return sent.get(`${field.source === 'requestQuery' ? 'query' : 'path'}:${field.name}`) ?? unsupported('the step doesn’t send that parameter');
        }
        const extra = selector ? selectorPath(definition) : [];
        if (!extra) return unsupported('its selector has no equivalent');
        if (extra.length || rest.length) {
          if (!('path' in field)) return unsupported('only a body has fields');
          field = { ...field, path: [...field.path, ...extra, ...rest] };
        }
        return capture(name, field);
      };
      for (const name of Object.keys(isObject(step.outputs) ? step.outputs : {})) {
        const value = output(name, []);
        if (value.kind === 'unsupported') note(id, `Output \`${name}\` is left out: ${value.reason}.`);
      }
      scope.steps.set(id, output);
    }

    function requestBody(step: any, operation: Operation): { block: VoidBlock; contentType?: string } | undefined {
      const id: string = step.stepId;
      const root = operation.root;
      const contentType = String(step.requestBody.contentType ?? operation.bodyType ?? '').trim();
      const type = contentType.split(';')[0].toLowerCase();
      let payload = step.requestBody.payload;
      if (payload === undefined) payload = list(step.requestBody.replacements).length ? {} : undefined;
      if (payload === undefined || payload === null) return undefined;
      const isJson = type === '' || type === '*/*' || /[/+]json$/.test(type);

      const replacements = list(step.requestBody.replacements);
      if (replacements.length) {
        if (typeof payload === 'string' && !isExpression(payload)) {
          payload = parseJson(payload) ?? payload;
        } else payload = structuredClone(payload);
        for (const r of objects(replacements)) {
          const kind = typeof r?.targetSelectorType === 'object' ? r.targetSelectorType?.type : r?.targetSelectorType;
          const path = !kind || kind === 'jsonpointer' ? (String(r?.target ?? '').startsWith('/') ? pointerPath(r.target) : null)
            : kind === 'jsonpath' ? selectorPath({ selector: r.target, type: 'jsonpath' }) : null;
          if (!path || typeof payload !== 'object' || !setAt(payload, path, r.value)) {
            note(id, `The replacement at \`${r?.target}\` in the body is left out.`);
          }
        }
      }

      const fail = (reason: string) => { note(id, `The request body is left out: ${reason}.`); return undefined; };

      if (type === 'multipart/form-data' || type === 'application/x-www-form-urlencoded') {
        const rows: Array<[string, string]> = [];
        let fields = payload;
        if (typeof fields === 'string') {
          if (isExpression(fields)) {
            // The whole form is one input: ask for each of its fields.
            const schema = operation.bodySchema && deref(root, operation.bodySchema);
            const names = Object.keys(schema?.properties ?? {});
            if (!names.length) return fail(`\`${fields}\` is a whole form, and Voiden needs its fields one by one`);
            const whole = fields;
            fields = Object.fromEntries(names.map((n) => [n, `${whole}#/${n.replace(/~/g, '~0').replace(/\//g, '~1')}`]));
          } else if (type === 'multipart/form-data') return fail('multipart text can’t be split into fields');
          else {
            fields = fields.split('&').filter(Boolean).map((pair: string) => {
              const eq = pair.indexOf('=');
              return [pair.slice(0, eq < 0 ? undefined : eq), eq < 0 ? '' : pair.slice(eq + 1)].map(decodeForm);
            });
          }
        }
        if (typeof fields !== 'object') return fail('it isn’t a set of fields');
        for (const [name, raw] of Array.isArray(fields) ? fields : Object.entries(fields)) {
          for (const item of Array.isArray(raw) ? raw : [raw]) {
            const value = isObject(item) && !isSelector(item) ? jsonText(item, undefined, root, id) : evaluate(item);
            if (value.kind === 'unsupported') note(id, `Form field \`${name}\` is left out: ${value.reason}.`);
            else if (asText(textOf(value)).trim() === '') note(id, `Form field \`${name}\` is left out: Voiden doesn't send empty values.`);
            else rows.push([String(name), asText(textOf(value))]);
          }
        }
        if (!rows.length) return undefined;
        return { block: tableBlock(type === 'multipart/form-data' ? 'multipart-table' : 'url-table', rows) };
      }

      const value: Value = isJson ? jsonText(payload, operation.bodySchema, root, id)
        : typeof payload === 'object' && !isSelector(payload) ? jsonText(payload, undefined, root, id) : evaluate(payload);
      if (value.kind === 'unsupported') return fail(value.reason);
      const text = asText(textOf(value));
      if (text.trim() === '') return undefined;

      if (isJson) {
        const block = bodyBlock('json_body', 'json', text);
        return type === '' || type === '*/*' || type === 'application/json' ? { block } : { block, contentType };
      }
      if (/[/+]xml$/.test(type)) {
        const native = ['application/xml', 'text/xml', 'application/xhtml+xml'].includes(type);
        return { block: bodyBlock('xml_body', native ? type : 'application/xml', text), contentType: native ? undefined : contentType };
      }
      // The app sends these as JSON unless a header says otherwise.
      if (/yaml$/.test(type)) return { block: bodyBlock('yml_body', type, text), contentType };
      if (type === 'text/html') return { block: bodyBlock('json_body', 'html', text), contentType };
      if (type.startsWith('text/')) return { block: bodyBlock('json_body', 'text', text), contentType };
      return fail(`Voiden has no ${type} body`);
    }

    /** A JSON body as text. Variables that stand for something other than text go in without quotes. */
    function jsonText(payload: any, schema: any, root: any, id: string): Value {
      if (typeof payload === 'string') {
        if (isExpression(payload)) return resolve(payload);
        // Parsing shows which field each expression is for, but would round a very long number.
        const parsed = /\d{16,}/.test(payload) ? undefined : parseJson(payload);
        if (parsed && typeof parsed === 'object') return jsonText(parsed, schema, root, id);
        let failed: Value | undefined;
        const text = payload.replace(/"\{(\$[^{}"]+)\}"|\{(\$[^{}]+)\}/g, (all, quoted, bare) => {
          const expression = quoted ?? bare;
          if (!isExpression(expression)) return all;
          const value = resolve(expression);
          if (value.kind === 'unsupported') { failed ??= unsupported(`\`${expression}\`, ${value.reason}`); return all; }
          if (value.kind === 'literal') return quoted ? JSON.stringify(value.value) : asText(value.value);
          return quoted && !(value.type === 'object' || value.type === 'array') ? `"${value.text}"` : value.text;
        });
        return failed ?? { kind: 'template', text };
      }
      const slots: string[] = [];
      let failed: Value | undefined;
      const unsure: string[] = [];
      const walk = (value: any, path: FieldPath): any => {
        if (Array.isArray(value)) return value.map((v, i) => walk(v, [...path, i]));
        if (isObject(value) && !isSelector(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, [...path, k])]));
        const result = evaluate(value);
        if (result.kind === 'literal') return result.value;
        if (result.kind === 'unsupported') {
          failed ??= unsupported(`${typeof value === 'string' ? `\`${value}\`, ` : ''}${result.reason}`);
          return null;
        }
        if (!/^\{\{[^{}]*\}\}$/.test(result.text)) return result.text;
        const wanted = schemaType(root, schemaAt(root, schema, path));
        const structured = [wanted, result.type].find((t) => t === 'object' || t === 'array');
        const type = structured ?? (result.embedded ? 'string' : wanted ?? result.type);
        if (type === undefined) unsure.push(path.join('.'));
        if (type === undefined || type === 'string') return result.text;
        slots.push(result.text);
        return `\u0000${slots.length - 1}\u0000`;
      };
      const tree = walk(payload, []);
      if (failed) return failed;
      if (unsure.length) note(id, `Body field${unsure.length > 1 ? 's' : ''} ${words(unsure)}: the file doesn't say if it is text or a number, so it is sent as text. Remove the quotes if the API wants a number.`);
      return { kind: 'template', text: JSON.stringify(tree, null, 2).replace(/"\\u0000(\d+)\\u0000"/g, (_, i) => slots[Number(i)]) };
    }

    if (caller) caller.scope = scope;
    return result;
  }

  function dependencies(workflow: any, note: (step: undefined, message: string) => void): string[] {
    const before: string[] = [];
    for (const raw of list(workflow.dependsOn)) {
      const id = String(raw).replace(/^\$workflows\./, '');
      const target = workflows.get(id);
      if (!target) {
        note(undefined, `It depends on workflow \`${raw}\`, which is not in this file. Run that one first.`);
        continue;
      }
      if (!compiled.has(id)) compile(target);
      const other = compiled.get(id)!;
      if (other.before.includes(workflow.workflowId) || id === workflow.workflowId) {
        note(undefined, `It and workflow \`${id}\` depend on each other. That is left out.`);
        continue;
      }
      for (const b of [...other.before, id]) if (!before.includes(b)) before.push(b);
    }
    return before;
  }

  for (const workflow of workflows.values()) if (!compiled.has(workflow.workflowId)) compile(workflow);

  // ── Files ────────────────────────────────────────────────────────────────
  const all = [...compiled.values()];
  const sourceNotes: Note[] = [];
  for (const s of sources) {
    if (s.type === 'asyncapi') sourceNotes.push({ message: `\`${s.name}\` is an AsyncAPI description. Only HTTP requests can be imported.` });
    else if (s.type === 'arazzo') sourceNotes.push({ message: `\`${s.name}\` is another Arazzo file. Import it on its own.` });
    else if (!s.doc) sourceNotes.push({ message: `The API description \`${s.name}\` (${s.url}) couldn't be read${s.error ? `: ${s.error}` : ''}.` });
  }
  if (all.every((w) => w.files.length === 0)) {
    const reasons = [...sourceNotes, ...all.flatMap((w) => w.notes)].map((n) => (n.where ? `${n.where}: ${n.message}` : n.message));
    throw new Error(`No request could be imported. ${reasons[0] ?? 'The workflows have no steps.'}`.replace(/`/g, ''));
  }

  const folders = new Map<string, string>();
  const usedFolders = new Set<string>();
  for (const w of all) {
    // Windows keeps names such as `con` for itself. Names that differ only in capitals are one folder there and on macOS.
    const base = slug(w.id, 'workflow').replace(/^(con|prn|aux|nul|com\d|lpt\d)$/i, '$1_');
    const name = firstFree(base, (n) => usedFolders.has(n.toLowerCase()));
    usedFolders.add(name.toLowerCase());
    folders.set(w.id, name);
  }
  const requests: ImportedFile[] = [];
  const paths = new Map<string, string[]>();
  for (const w of all) {
    const width = Math.max(2, String(w.files.length).length);
    paths.set(w.id, w.files.map((f, i) => {
      const path = `${folders.get(w.id)}/${String(i + 1).padStart(width, '0')}-${f.fileName}.void`;
      requests.push({
        path,
        content: voidFile(f.title, [
          f.description ? prose(f.description) : '',
          ...f.blocks,
          f.assertions.length ? assertionsBlock(f.assertions) : '',
          f.captures.length ? tableBlock('runtime-variables', f.captures) : '',
        ]),
      });
      return path;
    }));
  }

  const stitches = all.filter((w) => w.files.length > 0).map((w) => {
    const run = [...w.before, w.id].filter((id) => paths.get(id)?.length);
    const inputs = new Map(run.flatMap((id) => [...compiled.get(id)!.inputs]));
    const preset = [...inputs].filter(([, i]) => i.value !== undefined);
    const notes = [...sourceNotes, ...w.notes];
    return {
      path: `${folders.get(w.id)}.void`,
      build: (folder: string) => voidFile(w.title, [
        w.description ? prose(w.description) : '',
        stitchBlock({
          include: JSON.stringify(run.map((id) => `${folder}/${folders.get(id)}/**/*.void`)),
          exclude: '[]',
          stopOnFailure: w.stopOnFailure,
          delayBetweenFiles: 0,
          isolateFiles: false,
          environment: '',
          dataSource: '',
          scenarios: JSON.stringify(preset.length ? [{
            id: crypto.randomUUID(), name: 'Default inputs', enabled: true,
            variables: preset.map(([key, i]) => ({ key, value: i.value, type: 'string' })),
          }] : []),
          fileOrder: JSON.stringify(run.flatMap((id) => paths.get(id)!.map((p) => `${folder}/${p}`))),
          parallel: false,
        }),
        ...(inputs.size ? [
          '## Inputs',
          `Set these in your environment before you run the workflow.${preset.length ? ' The preset ones have a value in the scenario above.' : ''}`,
          [...inputs].map(([name, i]) => `- \`${name}\`${i.value !== undefined ? ' (preset)' : ''}${i.description ? `: ${i.description}` : ''}`).join('\n'),
        ] : []),
        ...(notes.length ? [
          '## Not converted',
          'These parts of the Arazzo file work differently in Voiden, or have no equivalent.',
          notes.map((n) => `- ${n.where ? `**${n.where}**: ` : ''}${oneLine(n.message)}`).join('\n'),
        ] : []),
      ]),
    };
  });

  return {
    folder: slug(String(doc.info?.title ?? ''), 'arazzo-workflow'),
    stitches,
    requests,
    noteCount: sourceNotes.length + all.reduce((n, w) => n + w.notes.length, 0),
  };
}

// ── Small helpers ───────────────────────────────────────────────────────────

const isExpression = (text: string) =>
  /^\$(?:(?:inputs|outputs|steps|workflows|components|sourceDescriptions)\.[^\s{}]+|(?:request|response|message)\.(?:header|query|path|body|payload)[^\s{}]*|statusCode|url|method|self)$/.test(text.trim());

const isSelector = (value: any) =>
  isObject(value) && typeof value.context === 'string' && value.context.trim().startsWith('$') && typeof value.selector === 'string';

function selectorPath(selector: any): FieldPath | null {
  const type = isObject(selector.type) ? selector.type.type : selector.type;
  if (type === 'jsonpointer') return pointerPath(selector.selector);
  if (type !== 'jsonpath') return null;
  const field = extendField({ source: 'body', path: [] }, selector.selector);
  return field && 'path' in field ? field.path : null;
}

function pointerPath(pointer: string | undefined): FieldPath {
  return pointer ? decodePointer(pointer).map((t) => (/^(0|[1-9]\d*)$/.test(t) ? Number(t) : t)) : [];
}

function splitPointer(expression: string): [string, FieldPath] {
  const hash = expression.indexOf('#');
  return hash < 0 ? [expression, []] : [expression.slice(0, hash), pointerPath(expression.slice(hash + 1))];
}

/** Find an output by name. Names may hold dots, and `user.id` is also used for a field of `user`. */
function lookup(outputs: any, name: string, path: FieldPath): [any, FieldPath] {
  let key = name;
  while (!has(outputs, key) && key.includes('.')) key = key.slice(0, key.lastIndexOf('.'));
  if (!has(outputs, key)) return [undefined, path];
  return [outputs[key], key === name ? path : [...name.slice(key.length + 1).split('.'), ...path]];
}

const textOf = (value: Value): any => (value.kind === 'template' ? value.text : value.kind === 'literal' ? value.value : '');
function parseJson(text: string): any {
  try { return JSON.parse(text); } catch { return undefined; }
}

const asText = (value: any): string =>
  value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);

function decodeForm(text: string): string {
  if (text.includes('{$')) return text;
  try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch { return text; }
}

function setAt(target: any, path: FieldPath, value: any): boolean {
  if (path.length === 0) return false;
  let at = target;
  for (const [i, key] of path.slice(0, -1).entries()) {
    if (key === '__proto__') return false;
    if (at[key] === null || typeof at[key] !== 'object') at[key] = typeof path[i + 1] === 'number' ? [] : {};
    at = at[key];
  }
  const last = path[path.length - 1];
  if (last === '__proto__') return false;
  at[last] = value;
  return true;
}

/** Keep the written order, except where a step has to wait for a later one. */
function orderSteps(steps: any[]): any[] {
  const byId = new Map(steps.map((s) => [s.stepId, s]));
  const done = new Set<string>();
  const out: any[] = [];
  const visit = (step: any, open: Set<string>) => {
    if (done.has(step.stepId) || open.has(step.stepId)) return;
    open.add(step.stepId);
    for (const id of list(step.dependsOn)) if (byId.has(id)) visit(byId.get(id), open);
    done.add(step.stepId);
    out.push(step);
  };
  for (const step of steps) visit(step, new Set());
  return out;
}

/** Whether an API description is one steps can be looked up in. */
export const readableSource = isOpenApi;
