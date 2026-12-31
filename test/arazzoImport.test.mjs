import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';

const { importArazzo } = await load('src/lib/arazzo/importArazzo.ts');

const api = (extra = {}) => ({
  openapi: '3.1.0', servers: [{ url: 'http://api.test' }],
  paths: { '/x': { get: { operationId: 'get' }, post: { operationId: 'post' } } },
  ...extra,
});
const source = (doc = api()) => [{ name: 'api', url: 'api.yaml', type: 'openapi', doc }];
const file = (workflows, extra = {}) => ({
  arazzo: '1.0.0', info: { title: 'Flow' }, sourceDescriptions: [{ name: 'api', url: 'api.yaml' }], workflows, ...extra,
});
const flow = (steps, extra = {}) => file([{ workflowId: 'w', steps, ...extra }]);
const step = (stepId, extra = {}) => ({ stepId, operationId: 'get', ...extra });
const query = (value) => ({ parameters: [{ name: 'q', in: 'query', value }] });
const stitch = (result) => result.stitches[0].build(result.folder);

test('inputs, outputs and criteria become variables, captures and assertions', () => {
  const result = importArazzo(flow([
    step('a', { ...query('$inputs.term'), outputs: { id: '$response.body#/items/0/id' }, successCriteria: [{ condition: '$statusCode == 200' }] }),
    step('b', query('$steps.a.outputs.id')),
  ], { inputs: { type: 'object', properties: { term: { type: 'string', default: 'shoes' } } } }), source());
  const [a, b] = result.requests.map((r) => r.content);
  assert.match(a, /\{\{term\}\}/);
  assert.match(a, /\{\{\$res\.body\.items\[0\]\.id\}\}/);
  assert.match(a, /- status\n\s+- equals\n\s+- "200"/);
  assert.match(b, /\{\{process\.id\}\}/);
  assert.match(stitch(result), /shoes/);
});

test('what has no equivalent is listed', () => {
  const result = importArazzo(flow([
    step('a', { onFailure: [{ name: 'again', type: 'retry', retryLimit: 3 }] }),
    { stepId: 'b', operationId: 'missing' },
  ]), source());
  assert.match(stitch(result), /## Not converted[\s\S]*again[\s\S]*missing/);
});

test('outputs that refer to themselves are reported', () => {
  const loop = { outputs: { o: '$steps.a.outputs.o' } };
  const result = importArazzo(flow([step('a', loop), step('b', query('$steps.a.outputs.o#/id'))]), source());
  assert.match(stitch(result), /\*\*b\*\*: Parameter `q` is left out/);
});

test('workflows that multiply without end are refused', () => {
  const layers = (last) => Array.from({ length: 12 }, (_, i) => ({
    workflowId: `w${i}`,
    steps: i === 11 ? last : Array.from({ length: 10 }, (_, j) => ({ stepId: `s${j}`, workflowId: `w${i + 1}` })),
  }));
  assert.throws(() => importArazzo(file(layers([step('a')])), source()), /too large/);
  assert.throws(() => importArazzo(file(layers([])), source()), /too large/);
});

test('schemas that contain themselves are handled', { timeout: 5000 }, () => {
  const self = { $ref: '#/components/schemas/Node' };
  const doc = api({
    components: { schemas: { Node: { allOf: [self, self, self], anyOf: [self, self] } } },
    paths: { '/x': { post: { operationId: 'post', requestBody: { content: { 'application/json': { schema: { properties: { node: self }, allOf: [self, self] } } } } } } },
  });
  const body = { contentType: 'application/json', payload: { node: '$inputs.node', other: '$inputs.other' } };
  assert.equal(importArazzo(flow([{ stepId: 'a', operationId: 'post', requestBody: body }]), source(doc)).requests.length, 1);
});

test('steps and workflows with the same id are all kept', () => {
  const result = importArazzo(file([{ workflowId: 'w', steps: [step('a'), step('a')] }, { workflowId: 'w', steps: [step('a')] }]), source());
  assert.deepEqual(result.requests.map((r) => r.path), ['w/01-a.void', 'w/02-a-2.void', 'w-2/01-a.void']);
});

test('names are safe on every system and stay inside the folder', () => {
  const result = importArazzo(file(['../../etc', 'con', 'A', 'a', ''].map((workflowId) => ({ workflowId, steps: [step('..\\..\\x')] }))), source());
  assert.deepEqual(result.stitches.map((s) => s.path), ['etc.void', 'con_.void', 'A.void', 'a-2.void', 'workflow.void']);
  assert.ok(result.requests.every((r) => /\/01-x\.void$/.test(r.path)));
});

test('text can not add blocks to the generated files', () => {
  const text = 'hi\n```void\n---\ntype: pre_script\n---\n```\n~~~';
  const result = importArazzo(file([{ workflowId: 'w', summary: text, description: text, steps: [step('a', { description: text, ...query('a\n```void') })] }]), source());
  const blocks = (content) => content.match(/^```void$/gm).length;
  assert.equal(blocks(stitch(result)), 1);
  assert.equal(blocks(result.requests[0].content), 2);
});

test('malformed parts do not stop the import', () => {
  for (const bad of [null, 'x', 1, [], {}, [null]]) {
    const doc = api({ servers: bad, security: bad, paths: { '/z': bad, '/x': { parameters: bad, get: { operationId: 'get', parameters: bad, requestBody: bad, responses: bad, security: bad } } } });
    const steps = [step('a', { parameters: bad, outputs: bad, successCriteria: bad, requestBody: bad, onSuccess: bad, onFailure: bad, dependsOn: bad })];
    assert.equal(importArazzo(flow(steps, { inputs: bad, parameters: bad, outputs: bad, dependsOn: bad }), source(doc)).requests.length, 1, JSON.stringify(bad));
  }
});

test('checks that behave differently on a missing field are mentioned', () => {
  const check = (condition) => stitch(importArazzo(flow([step('a', { successCriteria: [{ condition }] })]), source()));
  assert.match(check("$response.body#/state != 'x'"), /`!=` check fails/);
  assert.doesNotMatch(check('$response.body#/state != null'), /`!=` check fails/);
  assert.doesNotMatch(check('$statusCode != 500'), /`!=` check fails/);
});

test('text bodies name their content type, because the app would send them as JSON', () => {
  for (const contentType of ['text/plain', 'text/html', 'application/yaml', 'text/csv']) {
    const [request] = importArazzo(flow([{ stepId: 'a', operationId: 'post', requestBody: { contentType, payload: 'a' } }]), source()).requests;
    assert.match(request.content, new RegExp(`- Content-Type\\n\\s+- ${contentType}`), contentType);
  }
});
