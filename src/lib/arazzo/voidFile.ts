/** Builds `.void` file text in the shape the app saves and the CLI runner reads. */
import { stringify } from 'yaml';

export type VoidBlock = Record<string, any>;

const uid = () => crypto.randomUUID();

export function requestBlock(method: string, url: string): VoidBlock {
  return {
    type: 'request',
    attrs: { uid: uid() },
    content: [
      { type: 'method', attrs: { uid: uid(), method, visible: true }, content: method },
      { type: 'url', attrs: { uid: uid() }, content: url },
    ],
  };
}

/** An empty cell makes the editor drop the whole block, so it is written as a dash or left out. */
const cell = (text: string, placeholder: string) => (text.trim() === '' ? placeholder : text);

export function tableBlock(type: string, rows: Array<[string, string]>): VoidBlock {
  const columns = type === 'cookies-table'
    ? (key: string, value: string) => [key, value]
    : (key: string, value: string) => [key, value, '—'];
  return {
    type,
    attrs: { uid: uid() },
    content: [{ type: 'table', rows: rows.map(([key, value]) => ({ attrs: { disabled: false }, row: columns(key, value) })) }],
  };
}

export interface AssertionRow {
  description: string;
  field: string;
  operator: string;
  expected: string;
}

export function assertionsBlock(rows: AssertionRow[]): VoidBlock {
  return {
    type: 'assertions-table',
    attrs: { uid: uid() },
    content: [{
      type: 'table',
      rows: rows.map((r) => ({
        attrs: { disabled: false },
        row: [cell(r.description, r.field), r.field, r.operator, r.expected === '' ? null : r.expected],
      })),
    }],
  };
}

export function bodyBlock(type: 'json_body' | 'xml_body' | 'yml_body', contentType: string, body: string): VoidBlock {
  return { type, attrs: { uid: uid(), importedFrom: '', contentType, body } };
}

export function stitchBlock(attrs: Record<string, any>): VoidBlock {
  return { type: 'stitch', attrs: { uid: uid(), ...attrs } };
}

/** Imported text goes into the document as prose; a code fence in it could otherwise add a block of its own. */
export function prose(text: string): string {
  return text.replace(/```|~~~/g, "'''").replace(/\r\n/g, '\n').trim();
}

export const oneLine = (text: string) => prose(text).replace(/\s+/g, ' ');

/** Parts are blocks, or markdown text. */
export function voidFile(title: string, parts: Array<VoidBlock | string>): string {
  const head = [
    '---',
    'generatedBy: Voiden Extension',
    'note: This file is auto-generated',
    `generatedAt: ${new Date().toISOString()}`,
    '---',
    '',
    `# ${oneLine(title)}`,
  ].join('\n');
  const body = parts
    .filter((part) => part !== '')
    .map((part) => (typeof part === 'string'
      ? part
      : `\`\`\`void\n---\n${stringify(part, { lineWidth: 0 })}---\n\`\`\``));
  return `${[head, ...body].join('\n\n')}\n`;
}
