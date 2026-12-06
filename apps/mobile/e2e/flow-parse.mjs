/**
 * Strict, install-free parser for exactly the Maestro flow subset used by
 * `apps/mobile/e2e/flows/*.yaml`. NOT a YAML parser, and it must not grow into
 * one. Accepted shapes: document 0 = flat `appId`/`name` scalars; one `---` at
 * column 0; document 1 = a block sequence at column 0 of single-key command
 * maps (`- key:` / `- key: scalar`) with nested block maps at 4, 6, 8 and 10
 * spaces; scalars = quoted, plain, integer, true/false, null, empty.
 *
 * ONE list-in-a-command is allowed: `runFlow.commands`, the conditional
 * wrapper the deep-link chapters use. Its `- key:` items sit at 6 and their
 * option map at 10 (`runFlow` → `commands` → `tapOn` → `text`).
 *
 * Everything else fails closed with a line-numbered error: tabs, `[] {}`,
 * `& * !`, `| >`, inline comments, `key: a: b`, duplicate keys, odd indentation,
 * a list anywhere except `runFlow.commands`, `...`, and any document count other
 * than two. A flow that needs more YAML has to extend this file and its tests on
 * purpose.
 */

const HEADER_KEYS = new Set(['appId', 'name']);
const KEY_LINE = /^([A-Za-z][A-Za-z0-9_-]*):(?: +(.+))?$/;
/** The one nested list the flows contain: `runFlow`'s inline `commands`. */
const SEQUENCE_PARENT = 'runFlow';
const SEQUENCE_KEY = 'commands';
/** Deepest indent in use: `runFlow` 0 → `commands` 4 → `- tapOn` 6 → `text` 10. */
const MAX_INDENT = 10;

function fail(what, line) {
  throw new Error(`unsupported flow YAML at line ${line}: ${what}`);
}

/** One scalar, or a clear refusal. Quoted values keep their inner bytes. */
function scalar(raw, line) {
  const value = raw.trim();
  if (value === '') return null;
  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(value)) fail('unterminated single-quoted scalar', line);
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(value)) fail('unterminated double-quoted scalar', line);
    const inner = value.slice(1, -1);
    if (/\\[^"\\]/.test(inner)) fail('unsupported double-quoted escape', line);
    return inner.replace(/\\(["\\])/g, '$1');
  }
  if (/^[&*!|>[{%@`]/.test(value)) fail(`unsupported YAML syntax ${JSON.stringify(value[0])}`, line);
  if (value.includes('#')) fail('inline comment after a value', line);
  if (value.includes(': ')) fail('nested inline mapping', line);
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

/** Structural lines of one document, comments and blank lines dropped. */
function lines(docLines) {
  return docLines
    .filter(({ text, line }) => {
      if (/^\s*$/.test(text) || /^\s*#/.test(text)) return false;
      if (text.includes('\t')) fail('tab character', line);
      if (/^(\.\.\.|---)/.test(text)) fail('document marker inside a document', line);
      return true;
    })
    .map(({ text, line }) => {
      const indent = text.length - text.trimStart().length;
      if (indent % 2 !== 0) fail('odd indentation', line);
      if (indent > MAX_INDENT) fail(`deeper than the supported ${MAX_INDENT} spaces`, line);
      return { line, indent, text: text.slice(indent) };
    });
}

/**
 * A block map at `indent`; a key without a value opens an `indent + 2` block,
 * which is a map — or, for `runFlow.commands` only, a list (`parentKey`).
 */
function mapping(entries, start, indent, parentKey = null) {
  const map = {};
  let index = start;
  while (index < entries.length && entries[index].indent === indent) {
    const entry = entries[index];
    const match = KEY_LINE.exec(entry.text);
    if (match === null) fail(`expected "key: value", found ${JSON.stringify(entry.text)}`, entry.line);
    const [, key, inline] = match;
    if (Object.hasOwn(map, key)) fail(`duplicate key "${key}"`, entry.line);
    if (inline === undefined) {
      const next = entries[index + 1];
      if (next === undefined || next.indent !== indent + 2) fail(`"${key}" needs a nested block of its own`, entry.line);
      let child;
      let after;
      if (next.text.startsWith('- ')) {
        if (parentKey !== SEQUENCE_PARENT || key !== SEQUENCE_KEY) {
          fail(`"${key}" does not take a list (only ${SEQUENCE_PARENT}.${SEQUENCE_KEY} does)`, next.line);
        }
        [child, after] = sequence(entries, index + 1, indent + 2);
      } else {
        [child, after] = mapping(entries, index + 1, indent + 2, key);
      }
      map[key] = child;
      index = after;
    } else {
      map[key] = scalar(inline, entry.line);
      index += 1;
    }
  }
  if (index < entries.length && entries[index].indent > indent) fail('unexpected indentation', entries[index].line);
  return [map, index];
}

/**
 * A block sequence of single-key command maps at `indent`. An item's nested map
 * sits at `indent + 4` because the item's key starts two columns in after "- ".
 */
function sequence(entries, start, indent) {
  const list = [];
  let index = start;
  while (index < entries.length && entries[index].indent === indent && entries[index].text.startsWith('- ')) {
    const entry = entries[index];
    const body = entry.text.slice(2).trim();
    const match = KEY_LINE.exec(body);
    if (match === null) fail(`expected "key: value" after "- ", found ${JSON.stringify(body)}`, entry.line);
    const [, key, inline] = match;
    const item = {};
    if (inline === undefined) {
      const next = entries[index + 1];
      if (next === undefined || next.indent !== indent + 4) fail(`command "${key}" needs a nested block at ${indent + 4} spaces`, entry.line);
      const [child, after] = mapping(entries, index + 1, indent + 4, key);
      item[key] = child;
      index = after;
    } else {
      item[key] = scalar(inline, entry.line);
      index += 1;
    }
    list.push(item);
  }
  if (index < entries.length && entries[index].indent > indent) fail('unexpected indentation', entries[index].line);
  return [list, index];
}

/** The commands document: one block sequence of single-key command maps. */
function commands(entries) {
  if (entries.length === 0 || entries[0].indent !== 0 || !entries[0].text.startsWith('- ')) {
    fail(`a command must be a "- key:" item at column 0, found ${JSON.stringify(entries[0]?.text ?? '')}`, entries[0]?.line ?? 1);
  }
  const [list, after] = sequence(entries, 0, 0);
  if (after !== entries.length) fail('the command document must be one list of commands', entries[after].line);
  if (list.length === 0) fail('a flow needs at least one command', 1);
  return list;
}

/**
 * `raw` → `{ documents, header, commands }`.
 * The header is the flat `appId`/`name` document; `commands` is document 1.
 */
export function parseFlow(raw) {
  const source = String(raw ?? '');
  if (source.includes('\r')) fail('carriage return (the flows are LF-only)', 1);
  const blocks = [[]];
  source.split('\n').forEach((text, index) => {
    if (text === '---') {
      blocks.push([]);
      return;
    }
    if (/^\s*---\s*$/.test(text)) fail('indented or padded document separator', index + 1);
    blocks[blocks.length - 1].push({ text, line: index + 1 });
  });
  if (blocks.length !== 2) fail(`exactly two documents are expected, found ${blocks.length}`, 1);

  const headerEntries = lines(blocks[0]);
  if (headerEntries.length === 0) fail('the appId/name document is empty', 1);
  const [header, headerEnd] = mapping(headerEntries, 0, 0);
  if (headerEnd !== headerEntries.length) fail('only appId/name belong in the first document', 1);
  for (const key of Object.keys(header)) {
    if (!HEADER_KEYS.has(key)) fail(`unsupported header key "${key}"`, 1);
    if (typeof header[key] !== 'string' || header[key].trim() === '') fail(`header "${key}" must be a non-empty string`, 1);
  }
  if (header.appId === undefined || header.name === undefined) fail('the first document needs appId and name', 1);

  const commandEntries = lines(blocks[1]);
  const parsed = commands(commandEntries);
  return { documents: [header, parsed], header, commands: parsed };
}
