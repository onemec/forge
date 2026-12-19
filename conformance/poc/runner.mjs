#!/usr/bin/env node
// Dependency-free conformance runner implementing conformance/RFC.md.

import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";

const TAGGED_KEYS = new Set(["$datetime", "$date", "$int64", "$bytes"]);

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    cases: null,
    client: null,
    skip: [],
    expectFail: null,
    writeFailures: null,
    timeoutMs: 10_000,
    token: "conformance-token",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      i++;
      if (i >= argv.length) {
        throw new Error(`missing value for ${arg}`);
      }
      return argv[i];
    };
    if (arg === "--cases") {
      opts.cases = next();
    } else if (arg === "--client") {
      opts.client = next();
    } else if (arg === "--skip") {
      opts.skip.push(next());
    } else if (arg === "--expect-fail") {
      opts.expectFail = next();
    } else if (arg === "--write-failures") {
      opts.writeFailures = next();
    } else if (arg === "--timeout") {
      const value = Number(next());
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error("--timeout must be a positive number of milliseconds");
      }
      opts.timeoutMs = value;
    } else if (arg === "--token") {
      opts.token = next();
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!opts.cases) {
    throw new Error("--cases is required");
  }
  if (!opts.client) {
    throw new Error("--client is required");
  }
  return opts;
}

function readCaseList(filePath) {
  const names = [];
  const text = readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    names.push(line);
  }
  return names;
}

function loadCaseFiles(target) {
  const abs = path.resolve(target);
  const stat = statSync(abs);
  if (stat.isFile()) {
    return [abs];
  }
  const files = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".yaml") || entry.name.endsWith(".yml")) {
        files.push(full);
      }
    }
  };
  walk(abs);
  return files;
}

// ---------------------------------------------------------------------------
// Minimal dependency-free YAML parser (RFC case subset)
// ---------------------------------------------------------------------------

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i++;
        } else {
          quote = null;
        }
      }
    } else if (quote === '"') {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function findUnquotedColon(text) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
        } else {
          quote = null;
        }
      }
    } else if (quote === '"') {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
    } else if (ch === ":" && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || /\s/.test(next)) {
        return i;
      }
    }
  }
  return -1;
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") {
    return null;
  }
  if (s === "true") {
    return true;
  }
  if (s === "false") {
    return false;
  }
  if (s.startsWith('"')) {
    return JSON.parse(s);
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?(?:0|[1-9]\d*)$/.test(s)) {
    const num = Number(s);
    if (Number.isSafeInteger(num)) {
      return num;
    }
    return BigInt(s);
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
    return Number(s);
  }
  return s;
}

class FlowParser {
  constructor(text, lineNum) {
    this.text = text;
    this.lineNum = lineNum;
    this.pos = 0;
  }

  skipWs() {
    while (this.pos < this.text.length && /\s/.test(this.text[this.pos])) {
      this.pos++;
    }
  }

  parseValue() {
    this.skipWs();
    const ch = this.text[this.pos];
    if (ch === "{") {
      return this.parseObject();
    }
    if (ch === "[") {
      return this.parseArray();
    }
    if (ch === '"') {
      return this.parseDoubleQuoted();
    }
    if (ch === "'") {
      return this.parseSingleQuoted();
    }
    const start = this.pos;
    while (this.pos < this.text.length && !",]}".includes(this.text[this.pos])) {
      this.pos++;
    }
    return parseScalar(this.text.slice(start, this.pos));
  }

  parseDoubleQuoted() {
    const start = this.pos;
    this.pos++;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "\\") {
        this.pos += 2;
      } else if (ch === '"') {
        this.pos++;
        return JSON.parse(this.text.slice(start, this.pos));
      } else {
        this.pos++;
      }
    }
    throw new Error(`unterminated double-quoted string at line ${this.lineNum}`);
  }

  parseSingleQuoted() {
    this.pos++;
    let out = "";
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos];
      if (ch === "'") {
        if (this.text[this.pos + 1] === "'") {
          out += "'";
          this.pos += 2;
        } else {
          this.pos++;
          return out;
        }
      } else {
        out += ch;
        this.pos++;
      }
    }
    throw new Error(`unterminated single-quoted string at line ${this.lineNum}`);
  }

  parseKey() {
    this.skipWs();
    const ch = this.text[this.pos];
    if (ch === '"') {
      return this.parseDoubleQuoted();
    }
    if (ch === "'") {
      return this.parseSingleQuoted();
    }
    const start = this.pos;
    while (this.pos < this.text.length) {
      const cur = this.text[this.pos];
      if (cur === ":" && (this.text[this.pos + 1] === undefined || /\s/.test(this.text[this.pos + 1]))) {
        break;
      }
      this.pos++;
    }
    return this.text.slice(start, this.pos).trim();
  }

  parseObject() {
    this.pos++; // {
    const obj = {};
    this.skipWs();
    if (this.text[this.pos] === "}") {
      this.pos++;
      return obj;
    }
    while (this.pos < this.text.length) {
      const key = this.parseKey();
      this.skipWs();
      if (this.text[this.pos] !== ":") {
        throw new Error(`expected ':' in flow mapping at line ${this.lineNum}`);
      }
      this.pos++;
      obj[key] = this.parseValue();
      this.skipWs();
      if (this.text[this.pos] === ",") {
        this.pos++;
        this.skipWs();
        if (this.text[this.pos] === "}") {
          this.pos++;
          return obj;
        }
      } else if (this.text[this.pos] === "}") {
        this.pos++;
        return obj;
      } else {
        throw new Error(`expected ',' or '}' in flow mapping at line ${this.lineNum}`);
      }
    }
    throw new Error(`unterminated flow mapping at line ${this.lineNum}`);
  }

  parseArray() {
    this.pos++; // [
    const arr = [];
    this.skipWs();
    if (this.text[this.pos] === "]") {
      this.pos++;
      return arr;
    }
    while (this.pos < this.text.length) {
      arr.push(this.parseValue());
      this.skipWs();
      if (this.text[this.pos] === ",") {
        this.pos++;
        this.skipWs();
        if (this.text[this.pos] === "]") {
          this.pos++;
          return arr;
        }
      } else if (this.text[this.pos] === "]") {
        this.pos++;
        return arr;
      } else {
        throw new Error(`expected ',' or ']' in flow sequence at line ${this.lineNum}`);
      }
    }
    throw new Error(`unterminated flow sequence at line ${this.lineNum}`);
  }
}

function parseInlineValue(raw, lineNum) {
  const s = raw.trim();
  if (s.startsWith("{") || s.startsWith("[")) {
    const parser = new FlowParser(s, lineNum);
    const val = parser.parseValue();
    parser.skipWs();
    if (parser.pos !== s.length) {
      throw new Error(`unexpected trailing characters in flow value at line ${lineNum}: ${s}`);
    }
    return val;
  }
  return parseScalar(s);
}

function parseYamlCases(filePath) {
  const text = readFileSync(filePath, "utf8");
  const lines = [];
  const rawLines = text.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const stripped = stripComment(rawLines[i]).trimEnd();
    if (stripped.trim() === "") {
      continue;
    }
    const indent = stripped.match(/^ */)[0].length;
    lines.push({ indent, text: stripped.slice(indent), lineNum: i + 1 });
  }

  let idx = 0;
  const itemLines = [];

  function parseBlock(minIndent) {
    if (idx >= lines.length || lines[idx].indent < minIndent) {
      return null;
    }
    const line = lines[idx];
    if (line.text === "-" || line.text.startsWith("- ")) {
      return parseSequence(line.indent, minIndent === 0);
    }
    if (findUnquotedColon(line.text) !== -1) {
      return parseMapping(line.indent);
    }
    idx++;
    return parseInlineValue(line.text, line.lineNum);
  }

  function parseSequence(indent, trackTopLevel) {
    const arr = [];
    while (idx < lines.length && lines[idx].indent === indent) {
      const line = lines[idx];
      if (!(line.text === "-" || line.text.startsWith("- "))) {
        break;
      }
      if (trackTopLevel) {
        itemLines.push(line.lineNum);
      }
      const rest = line.text === "-" ? "" : line.text.slice(2);
      idx++;
      if (rest.trim() === "") {
        arr.push(parseBlock(indent + 1));
      } else {
        const colonIdx = findUnquotedColon(rest);
        if (colonIdx !== -1 && !rest.trim().startsWith("{") && !rest.trim().startsWith("[")) {
          const itemIndent = indent + 2;
          const obj = {};
          const key = parseScalar(rest.slice(0, colonIdx));
          const valPart = rest.slice(colonIdx + 1).trim();
          if (valPart === "") {
            obj[String(key)] = parseBlock(itemIndent + 1);
          } else {
            obj[String(key)] = parseInlineValue(valPart, line.lineNum);
          }
          // Parse any subsequent sibling keys at itemIndent.
          while (idx < lines.length && lines[idx].indent === itemIndent) {
            const sub = lines[idx];
            const subColon = findUnquotedColon(sub.text);
            if (subColon === -1) {
              throw new Error(`expected mapping entry at ${filePath}:${sub.lineNum}`);
            }
            const subKey = parseScalar(sub.text.slice(0, subColon));
            const subVal = sub.text.slice(subColon + 1).trim();
            idx++;
            if (subVal === "") {
              obj[String(subKey)] = parseBlock(itemIndent + 1);
            } else {
              obj[String(subKey)] = parseInlineValue(subVal, sub.lineNum);
            }
          }
          arr.push(obj);
        } else {
          arr.push(parseInlineValue(rest, line.lineNum));
        }
      }
    }
    return arr;
  }

  function parseMapping(indent) {
    const obj = {};
    while (idx < lines.length && lines[idx].indent === indent) {
      const line = lines[idx];
      const colonIdx = findUnquotedColon(line.text);
      if (colonIdx === -1) {
        break;
      }
      const key = parseScalar(line.text.slice(0, colonIdx));
      const valPart = line.text.slice(colonIdx + 1).trim();
      idx++;
      if (valPart === "") {
        obj[String(key)] = parseBlock(indent + 1);
      } else {
        obj[String(key)] = parseInlineValue(valPart, line.lineNum);
      }
    }
    return obj;
  }

  if (lines.length === 0) {
    return [];
  }
  const root = parseBlock(0);
  if (idx !== lines.length) {
    const left = lines[idx];
    throw new Error(`unexpected content at ${filePath}:${left.lineNum}: ${left.text}`);
  }
  if (!Array.isArray(root)) {
    throw new Error(`case file ${filePath} must be a YAML list of cases`);
  }
  return root.map((data, i) => ({
    file: filePath,
    line: itemLines[i] ?? 1,
    data,
  }));
}

// ---------------------------------------------------------------------------
// JSON helpers preserving unsafe integers (int64)
// ---------------------------------------------------------------------------

const RAW_INT_KEY = "$__rawInt";

function parseJsonPreservingBigInt(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (
      typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      context?.source !== undefined &&
      /^-?\d+$/.test(context.source)
    ) {
      return BigInt(context.source);
    }
    return value;
  });
}

function stringifyWithBigInt(value) {
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === "bigint") {
      if (typeof JSON.rawJSON === "function") {
        return JSON.rawJSON(v.toString());
      }
      return { [RAW_INT_KEY]: v.toString() };
    }
    return v;
  });
}

function formatValue(value) {
  if (value === undefined) {
    return "undefined";
  }
  if (typeof value === "bigint") {
    return `${value.toString()}n`;
  }
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v.toString()}n` : v));
}

// ---------------------------------------------------------------------------
// Comparison helpers (tagged values, query, headers, JSON)
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function getTag(v) {
  if (!isPlainObject(v)) {
    return null;
  }
  const keys = Object.keys(v);
  if (keys.length === 1 && TAGGED_KEYS.has(keys[0])) {
    return [keys[0], v[keys[0]]];
  }
  return null;
}

function compareTagged(tag, expected, actual, pathLabel, diffs) {
  if (tag === "$datetime") {
    if (typeof expected !== "string" || typeof actual !== "string") {
      diffs.push(`${pathLabel}: expected ${formatValue({ [tag]: expected })}, got ${formatValue({ [tag]: actual })}`);
      return;
    }
    try {
      const a = Temporal.Instant.from(expected);
      const b = Temporal.Instant.from(actual);
      if (!a.equals(b)) {
        diffs.push(`${pathLabel}: datetime mismatch: expected ${expected}, got ${actual}`);
      }
    } catch {
      if (Date.parse(expected) !== Date.parse(actual)) {
        diffs.push(`${pathLabel}: datetime mismatch: expected ${expected}, got ${actual}`);
      }
    }
    return;
  }
  if (tag === "$date") {
    if (expected !== actual) {
      diffs.push(`${pathLabel}: date mismatch: expected ${formatValue(expected)}, got ${formatValue(actual)}`);
    }
    return;
  }
  if (tag === "$int64") {
    try {
      if (BigInt(expected) !== BigInt(actual)) {
        diffs.push(`${pathLabel}: int64 mismatch: expected ${expected}, got ${actual}`);
      }
    } catch {
      diffs.push(`${pathLabel}: int64 mismatch: expected ${formatValue(expected)}, got ${formatValue(actual)}`);
    }
    return;
  }
  if (tag === "$bytes") {
    if (typeof expected !== "string" || typeof actual !== "string") {
      diffs.push(`${pathLabel}: bytes mismatch: expected ${formatValue(expected)}, got ${formatValue(actual)}`);
      return;
    }
    const bufA = Buffer.from(expected, "base64");
    const bufB = Buffer.from(actual, "base64");
    if (!bufA.equals(bufB)) {
      diffs.push(`${pathLabel}: bytes mismatch: expected ${expected}, got ${actual}`);
    }
  }
}

function diffValues(expected, actual, pathLabel, diffs, allowTagged = true) {
  if (allowTagged) {
    const expTag = getTag(expected);
    const actTag = getTag(actual);
    if (expTag !== null || actTag !== null) {
      if (expTag === null || actTag === null || expTag[0] !== actTag[0]) {
        diffs.push(`${pathLabel}: expected ${formatValue(expected)}, got ${formatValue(actual)}`);
        return;
      }
      compareTagged(expTag[0], expTag[1], actTag[1], pathLabel, diffs);
      return;
    }
  }
  if (typeof expected === "bigint" || typeof actual === "bigint") {
    if (typeof expected === "bigint" && typeof actual === "bigint") {
      if (expected !== actual) {
        diffs.push(`${pathLabel}: expected ${expected.toString()}, got ${actual.toString()}`);
      }
      return;
    }
    diffs.push(`${pathLabel}: expected ${formatValue(expected)}, got ${formatValue(actual)}`);
    return;
  }
  if (expected === actual) {
    return;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) {
      diffs.push(`${pathLabel}: array length expected ${expected.length}, got ${actual.length}`);
      return;
    }
    for (let i = 0; i < expected.length; i++) {
      diffValues(expected[i], actual[i], `${pathLabel}[${i}]`, diffs, allowTagged);
    }
    return;
  }
  if (isPlainObject(expected) && isPlainObject(actual)) {
    const expKeys = Object.keys(expected).sort();
    const actKeys = Object.keys(actual).sort();
    for (const k of expKeys) {
      if (!Object.hasOwn(actual, k)) {
        diffs.push(`${pathLabel}.${k}: missing (expected ${formatValue(expected[k])})`);
      }
    }
    for (const k of actKeys) {
      if (!Object.hasOwn(expected, k)) {
        diffs.push(`${pathLabel}.${k}: unexpected key with value ${formatValue(actual[k])}`);
      }
    }
    for (const k of expKeys) {
      if (Object.hasOwn(actual, k)) {
        diffValues(expected[k], actual[k], `${pathLabel}.${k}`, diffs, allowTagged);
      }
    }
    return;
  }
  diffs.push(`${pathLabel}: expected ${formatValue(expected)}, got ${formatValue(actual)}`);
}

function parseQueryString(rawQuery) {
  const map = new Map();
  if (!rawQuery) {
    return map;
  }
  for (const pair of rawQuery.split("&")) {
    if (pair === "") {
      continue;
    }
    const eq = pair.indexOf("=");
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawVal = eq === -1 ? "" : pair.slice(eq + 1);
    const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
    const val = decodeURIComponent(rawVal.replace(/\+/g, " "));
    const list = map.get(key) ?? [];
    list.push(val);
    map.set(key, list);
  }
  return map;
}

function parseRawHeaders(rawHeaders) {
  const map = new Map();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    const value = rawHeaders[i + 1];
    const list = map.get(name) ?? [];
    list.push(value);
    map.set(name, list);
  }
  return map;
}

function toArray(v) {
  return Array.isArray(v) ? v.map(String) : [String(v)];
}

function checkExchange(expect, reqInfo) {
  const diffs = [];
  if (reqInfo.method !== expect.method) {
    diffs.push(`request.method: expected ${expect.method}, got ${reqInfo.method}`);
  }
  if (reqInfo.path !== expect.path) {
    diffs.push(`request.path: expected ${expect.path}, got ${reqInfo.path}`);
  }

  // Query parameters: exact map match, single string or repeated array in order.
  const expectedQuery = expect.query ?? {};
  const expQueryKeys = Object.keys(expectedQuery).sort();
  const actQueryKeys = Array.from(reqInfo.query.keys()).sort();
  for (const k of expQueryKeys) {
    const expArr = toArray(expectedQuery[k]);
    const actArr = reqInfo.query.get(k);
    if (actArr === undefined) {
      diffs.push(`request.query["${k}"]: missing (expected ${formatValue(expectedQuery[k])})`);
    } else if (expArr.length !== actArr.length || expArr.some((v, i) => v !== actArr[i])) {
      const actDisplay = actArr.length === 1 ? actArr[0] : actArr;
      diffs.push(`request.query["${k}"]: expected ${formatValue(expectedQuery[k])}, got ${formatValue(actDisplay)}`);
    }
  }
  for (const k of actQueryKeys) {
    if (!Object.hasOwn(expectedQuery, k)) {
      const actArr = reqInfo.query.get(k);
      const actDisplay = actArr.length === 1 ? actArr[0] : actArr;
      diffs.push(`request.query["${k}"]: unexpected query param with value ${formatValue(actDisplay)}`);
    }
  }

  // Headers: only listed headers are checked; names are case-insensitive;
  // multi-line header matches joined with ", ".
  const expectedHeaders = expect.headers ?? {};
  for (const [rawName, expectedVal] of Object.entries(expectedHeaders)) {
    const name = rawName.toLowerCase();
    const actArr = reqInfo.headers.get(name);
    if (actArr === undefined) {
      diffs.push(`request.headers["${rawName}"]: missing (expected ${formatValue(expectedVal)})`);
      continue;
    }
    const expArr = toArray(expectedVal);
    const exactMatch = expArr.length === actArr.length && expArr.every((v, i) => v === actArr[i]);
    const joinedMatch = expArr.join(", ") === actArr.join(", ");
    if (!exactMatch && !joinedMatch) {
      const actDisplay = actArr.length === 1 ? actArr[0] : actArr;
      diffs.push(`request.headers["${rawName}"]: expected ${formatValue(expectedVal)}, got ${formatValue(actDisplay)}`);
    }
  }

  // Body
  if (Object.hasOwn(expect, "body")) {
    if (reqInfo.bodyText === "") {
      diffs.push(`request.body: expected ${formatValue(expect.body)}, got empty body`);
    } else {
      let actualBody;
      try {
        actualBody = parseJsonPreservingBigInt(reqInfo.bodyText);
      } catch (err) {
        diffs.push(`request.body: invalid JSON (${err.message})`);
        return diffs;
      }
      diffValues(expect.body, actualBody, "request.body", diffs, false);
    }
  }

  return diffs;
}

function checkResult(expected, actual) {
  const diffs = [];
  if (!isPlainObject(actual)) {
    diffs.push(`result: expected object, got ${formatValue(actual)}`);
    return diffs;
  }
  if (actual.kind === "unexpected") {
    diffs.push(`result: unexpected error: ${actual.message ?? "(no message)"}`);
    return diffs;
  }
  if (actual.kind !== expected.kind) {
    diffs.push(`result.kind: expected ${expected.kind}, got ${formatValue(actual.kind)}`);
    return diffs;
  }
  if (expected.kind === "response") {
    const expHasValue = Object.hasOwn(expected, "value") && expected.value !== undefined;
    const actHasValue = Object.hasOwn(actual, "value") && actual.value !== undefined;
    if (!expHasValue && actHasValue) {
      diffs.push(`result.value: expected no value, got ${formatValue(actual.value)}`);
    } else if (expHasValue && !actHasValue) {
      diffs.push(`result.value: expected ${formatValue(expected.value)}, got no value`);
    } else if (expHasValue && actHasValue) {
      diffValues(expected.value, actual.value, "result.value", diffs, true);
    }
    return diffs;
  }
  if (expected.kind === "api") {
    if (actual.status !== expected.status) {
      diffs.push(`result.status: expected ${expected.status}, got ${formatValue(actual.status)}`);
    }
    if (Object.hasOwn(expected, "message") && actual.message !== expected.message) {
      diffs.push(`result.message: expected ${formatValue(expected.message)}, got ${formatValue(actual.message)}`);
    }
    if (Object.hasOwn(expected, "details")) {
      diffValues(expected.details, actual.details, "result.details", diffs, true);
    }
  }
  return diffs;
}

function caseId(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// ---------------------------------------------------------------------------
// Runner orchestration
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const files = loadCaseFiles(opts.cases);
  const allCases = [];
  const seenNames = new Set();

  for (const file of files) {
    for (const entry of parseYamlCases(file)) {
      const name = entry.data?.name;
      if (typeof name !== "string" || name === "") {
        throw new Error(`${entry.file}:${entry.line}: case is missing a string name`);
      }
      if (seenNames.has(name)) {
        throw new Error(`${entry.file}:${entry.line}: duplicate case name "${name}"`);
      }
      seenNames.add(name);
      allCases.push(entry);
    }
  }

  const skipSet = new Set();
  for (const item of opts.skip) {
    if (item.startsWith("@")) {
      for (const name of readCaseList(item.slice(1))) {
        skipSet.add(name);
      }
    } else {
      skipSet.add(item);
    }
  }

  const expectFailList = opts.expectFail ? readCaseList(opts.expectFail) : [];
  const expectFailSet = new Set(expectFailList);
  const unknownExpectFail = expectFailList.filter((name) => !seenNames.has(name));

  let active = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const rawUrl = req.url ?? "/";
      const qIdx = rawUrl.indexOf("?");
      const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
      const rawQuery = qIdx === -1 ? "" : rawUrl.slice(qIdx + 1);

      if (active === null) {
        res.statusCode = 500;
        res.end("no active conformance case");
        return;
      }

      active.requestCount++;
      if (active.requestCount > 1) {
        active.diffs.push(`unexpected extra request: ${req.method} ${rawUrl}`);
      } else {
        const reqInfo = {
          method: req.method ?? "",
          path: rawPath,
          query: parseQueryString(rawQuery),
          headers: parseRawHeaders(req.rawHeaders),
          bodyText,
        };
        active.diffs.push(...checkExchange(active.exchange.expect, reqInfo));
      }

      const respond = active.exchange.respond;
      res.statusCode = respond.status;
      const respHeaders = respond.headers ?? {};
      let hasContentType = false;
      for (const [k, v] of Object.entries(respHeaders)) {
        if (k.toLowerCase() === "content-type") {
          hasContentType = true;
        }
        res.setHeader(k, v);
      }
      if (Object.hasOwn(respond, "text")) {
        if (!hasContentType) {
          res.setHeader("content-type", "text/plain; charset=utf-8");
        }
        res.end(respond.text);
      } else if (Object.hasOwn(respond, "body")) {
        if (!hasContentType) {
          res.setHeader("content-type", "application/json");
        }
        res.end(stringifyWithBigInt(respond.body));
      } else {
        res.end();
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/`;

  const child = spawn(opts.client, {
    shell: true,
    stdio: ["pipe", "pipe", "inherit"],
  });

  const pending = new Map();
  const buffered = new Map();
  let childExited = null;
  let childError = null;

  child.on("error", (err) => {
    childError = err;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  });

  child.on("exit", (code, signal) => {
    childExited = { code, signal };
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`client exited early (code=${code}, signal=${signal})`));
    }
    pending.clear();
  });

  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    if (line.trim() === "") {
      return;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`invalid JSON line from client: ${err.message}: ${line}`));
      }
      pending.clear();
      return;
    }
    const waiter = pending.get(msg.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      pending.delete(msg.id);
      waiter.resolve(msg.result);
    } else {
      buffered.set(msg.id, msg.result);
    }
  });

  function sendCase(payload) {
    if (childError) {
      return Promise.reject(childError);
    }
    if (childExited) {
      return Promise.reject(new Error(`client already exited (code=${childExited.code})`));
    }
    if (buffered.has(payload.id)) {
      const value = buffered.get(payload.id);
      buffered.delete(payload.id);
      return Promise.resolve(value);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(payload.id);
        reject(new Error(`timed out after ${opts.timeoutMs}ms waiting for result`));
      }, opts.timeoutMs);
      pending.set(payload.id, { resolve, reject, timer });
      child.stdin.write(`${stringifyWithBigInt(payload)}\n`);
    });
  }

  let passed = 0;
  let skipped = 0;
  const failures = [];
  const expectedFailures = [];
  const unexpectedPasses = [];

  for (const entry of allCases) {
    const c = entry.data;
    if (skipSet.has(c.name)) {
      skipped++;
      continue;
    }
    const id = caseId(c.name);
    active = {
      exchange: c.exchange,
      requestCount: 0,
      diffs: [],
    };
    const payload = {
      id,
      baseUrl,
      token: opts.token,
      variables: c.variables ?? {},
      call: c.call,
    };

    let result;
    try {
      result = await sendCase(payload);
    } catch (err) {
      active.diffs.push(err.message);
    }

    if (active.requestCount === 0) {
      active.diffs.push("no HTTP request received");
    }
    if (result !== undefined) {
      active.diffs.push(...checkResult(c.result, result));
    }

    const diffs = active.diffs;
    active = null;
    const isExpectedFail = expectFailSet.has(c.name);
    const relFile = path.relative(process.cwd(), entry.file);

    if (diffs.length === 0) {
      if (isExpectedFail) {
        unexpectedPasses.push({ file: relFile, line: entry.line, name: c.name });
      } else {
        passed++;
      }
    } else if (isExpectedFail) {
      expectedFailures.push({ file: relFile, line: entry.line, name: c.name, diffs });
    } else {
      failures.push({ file: relFile, line: entry.line, name: c.name, diffs });
    }
  }

  child.stdin.end();
  rl.close();
  await new Promise((resolve) => {
    if (childExited !== null || childError !== null) {
      resolve();
    } else {
      child.once("exit", resolve);
    }
  });
  await new Promise((resolve) => server.close(resolve));

  if (opts.writeFailures) {
    const allFailed = [...failures, ...expectedFailures];
    mkdirSync(path.dirname(path.resolve(opts.writeFailures)), { recursive: true });
    const linesOut = allFailed.map((f) => `# ${f.diffs[0]}\n${f.name}\n`);
    writeFileSync(opts.writeFailures, linesOut.join("\n"), "utf8");
  }

  for (const f of failures) {
    console.log(`FAIL ${f.file}:${f.line}: ${f.name}`);
    for (const d of f.diffs) {
      console.log(`  - ${d}`);
    }
  }
  for (const f of expectedFailures) {
    console.log(`XFAIL ${f.file}:${f.line}: ${f.name}`);
    for (const d of f.diffs) {
      console.log(`  - ${d}`);
    }
  }
  for (const p of unexpectedPasses) {
    console.log(`XPASS ${p.file}:${p.line}: ${p.name} (listed in --expect-fail but passed)`);
  }
  for (const name of unknownExpectFail) {
    console.log(`UNKNOWN --expect-fail entry: ${name}`);
  }

  console.log(
    `summary: ${passed} passed, ${failures.length} failed, ${expectedFailures.length} expected failures, ${unexpectedPasses.length} unexpected passes, ${skipped} skipped`,
  );

  const ok =
    failures.length === 0 &&
    unexpectedPasses.length === 0 &&
    unknownExpectFail.length === 0;
  process.exitCode = ok ? 0 : 1;
}

main().catch((err) => {
  console.error(`forge-conformance: ${err.message}`);
  process.exitCode = 1;
});
