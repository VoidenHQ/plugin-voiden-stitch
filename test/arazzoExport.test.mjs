import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';

const { exportArazzo } = await load('src/lib/arazzo/exportArazzo.ts');

// Editor documents, as the app hands them to the export.
const text = (value) => ({ type: 'text', text: value });
const cell = (value) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: value ? [text(value)] : [] }] });
const table = (type, rows, attrs = {}) => ({
  type, attrs, content: [{ type: 'table', content: rows.map((row) => ({ type: 'tableRow', attrs: {}, content: row.map(cell) })) }],
});
const request = (method, url) => ({
  type: 'request', content: [{ type: 'method', content: [text(method)] }, { type: 'url', content: [text(url)] }],
});
const json = (body) => ({ type: 'json_body', attrs: { body } });

function run(files, options = {}) {
  const result = exportArazzo(
    files.map((content, i) => ({ path: `flow/0${i + 1}-step.void`, doc: { type: 'doc', content } })),
    { name: 'flow', fileName: 'flow', title: 'Flow', stopOnFailure: true, environment: {}, ...options },
  );
  return { ...result, workflow: result.arazzo.workflows[0], steps: result.arazzo.workflows[0].steps };
}
const server = (result, i = 0) => result.descriptions[i].document.servers[0].url;

test('an address without a scheme is http, as in Voiden', () => {
  assert.equal(server(run([[request('GET', 'localhost:3000/x')]])), 'http://localhost:3000');
  assert.equal(server(run([[request('GET', '{{host}}/x')]], { environment: { host: 'localhost:3000' } })), 'http://localhost:3000');
  assert.equal(server(run([[request('GET', 'https://{{host}}/x')]], { environment: { host: 'a.com' } })), 'https://a.com');
});

test('credentials written in the file are never exported', () => {
  const result = run([
    [
      request('GET', 'https://user:HIDDEN1@a.com/x?api_key=HIDDEN2'),
      table('query-table', [['access_token', 'HIDDEN3'], ['page', '2']]),
      table('headers-table', [['Authorization', 'Bearer HIDDEN4'], ['X-Api-Key', 'HIDDEN5']]),
      table('cookies-table', [['sid', 'HIDDEN6']]),
    ],
    [request('GET', 'https://a.com/y'), table('auth', [['token', 'HIDDEN7']], { authType: 'bearer' })],
    [request('GET', 'https://a.com/z'), table('auth', [['username', 'HIDDEN8'], ['password', 'HIDDEN9']], { authType: 'basic' })],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /HIDDEN/);
  assert.equal(result.steps[0].parameters.find((p) => p.name === 'page').value, '2');
  assert.ok(result.workflow.inputs.properties.api_key);
});

test('comments are left out of a JSON body that has to stay text', () => {
  const [step] = run([[request('POST', 'https://a.com/x'), json('{\n  // the id\n  "id": 12345678901234567890, "u": "http://b//c"\n}')]]).steps;
  assert.equal(typeof step.requestBody.payload, 'string');
  assert.doesNotMatch(step.requestBody.payload, /the id/);
  assert.match(step.requestBody.payload, /12345678901234567890, "u": "http:\/\/b\/\/c"/);
});

test('a dot in a variable name does not turn into a nested input', () => {
  const result = run([
    [request('GET', 'https://a.com/x?q={{user.name}}'), table('runtime-variables', [['a.b', '{{$res.body.id}}']])],
    [request('GET', 'https://a.com/x?q={{process.a.b}}')],
  ]);
  assert.equal(result.steps[0].parameters[0].value, '$inputs.user_name');
  assert.equal(result.steps[1].parameters[0].value, '$steps.step.outputs.a_b');
});
