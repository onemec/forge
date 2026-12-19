#!/usr/bin/env node
// Conformance client program wrapping the Forge-generated TypeScript SDK.
// Runs directly on Node >= 26 using native type stripping + registerHooks.

import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const genDir = path.join(here, "gen-ts");

// Forge's TS output uses `.js` relative specifiers; map them to `.ts` for
// direct execution under Node's native TypeScript stripping.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file:")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const tsPath = path.resolve(parentDir, specifier.slice(0, -3) + ".ts");
      if (existsSync(tsPath)) {
        return { url: pathToFileURL(tsPath).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const sdkUrl = pathToFileURL(path.join(genDir, "index.ts")).href;
const { ApiError, createClient } = await import(sdkUrl);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeValue(value) {
  if (Array.isArray(value)) {
    return value.map(encodeValue);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const keys = Object.keys(value);
  if (keys.length === 1) {
    const key = keys[0];
    if (key === "$datetime") {
      return Temporal.Instant.from(value.$datetime);
    }
    if (key === "$date") {
      return Temporal.PlainDate.from(value.$date);
    }
    if (key === "$int64") {
      return BigInt(value.$int64);
    }
    if (key === "$bytes") {
      return new Uint8Array(Buffer.from(value.$bytes, "base64"));
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = encodeValue(v);
  }
  return out;
}

function decodeValue(value) {
  if (value === null || value === undefined) {
    return value;
  }
  if (value instanceof Temporal.Instant) {
    return { $datetime: value.toString() };
  }
  if (value instanceof Temporal.PlainDate) {
    return { $date: value.toString() };
  }
  if (typeof value === "bigint") {
    return { $int64: value.toString() };
  }
  if (value instanceof Uint8Array) {
    return { $bytes: Buffer.from(value).toString("base64") };
  }
  if (Array.isArray(value)) {
    return value.map(decodeValue);
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = decodeValue(v);
      }
    }
    return out;
  }
  return value;
}

function resolveOrgId(callPath, variables) {
  return encodeValue(callPath?.orgId ?? variables?.orgId);
}

// One handler per method in the suite API, written as a user of the SDK calls it.
const handlers = {
  "health": (client) => client.health(),

  "projects.create": (client, call, variables) =>
    client.projects.create({
      orgId: resolveOrgId(call.path, variables),
      ...encodeValue(call.body ?? {}),
    }),

  "projects.get": (client, call, variables) =>
    client.projects.get({
      orgId: resolveOrgId(call.path, variables),
      projectId: encodeValue(call.path?.projectId),
    }),

  "projects.update": (client, call, variables) => {
    const request = {
      orgId: resolveOrgId(call.path, variables),
      projectId: encodeValue(call.path?.projectId),
      body: encodeValue(call.body ?? {}),
    };
    if (call.query?.tag !== undefined) {
      request.tag = encodeValue(call.query.tag);
    }
    if (call.query?.mode !== undefined) {
      request.mode = encodeValue(call.query.mode);
    }
    // Note: filterStatus (filter[status]) and idempotencyKey (X-Idempotency-Key)
    // are intentionally not forwarded through RequestOptions because Forge's
    // generated UpdateRequest does not expose them.
    return client.projects.update(request);
  },

  "projects.delete": (client, call, variables) =>
    client.projects.delete({
      orgId: resolveOrgId(call.path, variables),
      projectId: encodeValue(call.path?.projectId),
    }),

  "projects.archive": (client, call, variables) =>
    client.projects.archive({
      orgId: resolveOrgId(call.path, variables),
      projectId: encodeValue(call.path?.projectId),
    }),

  "projects.archive.restore": (client, call, variables) =>
    client.projects.archive.restore({
      orgId: resolveOrgId(call.path, variables),
      projectId: encodeValue(call.path?.projectId),
    }),

  "projects.members.replace": (client, call, variables) =>
    client.projects.members.replace({
      orgId: resolveOrgId(call.path, variables),
      projectId: encodeValue(call.path?.projectId),
      body: encodeValue(call.body ?? []),
    }),

  "dnsRecords.getById": (client, call) =>
    client.dnsRecords.getById({
      zoneId: encodeValue(call.path?.zoneId),
      recordId: encodeValue(call.path?.recordId),
      ...encodeValue(call.body ?? {}),
    }),
};

async function runCase(msg) {
  const key = msg.call.group ? `${msg.call.group}.${msg.call.method}` : msg.call.method;
  const handler = handlers[key];
  if (!handler) {
    return { kind: "unexpected", message: `no handler for method "${key}"` };
  }
  try {
    const client = createClient({
      baseUrl: msg.baseUrl,
      token: msg.token,
    });
    const value = await handler(client, msg.call, msg.variables ?? {});
    if (value === undefined) {
      return { kind: "response" };
    }
    return { kind: "response", value: decodeValue(value) };
  } catch (err) {
    if (err instanceof ApiError) {
      const result = {
        kind: "api",
        status: err.status,
        message: err.message,
      };
      if (err.details !== undefined) {
        result.details = decodeValue(err.details);
      }
      return result;
    }
    return {
      kind: "unexpected",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim() === "") {
    continue;
  }
  const msg = JSON.parse(line);
  const result = await runCase(msg);
  process.stdout.write(`${JSON.stringify({ id: msg.id, result })}\n`);
}
