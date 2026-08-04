#!/usr/bin/env node
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const argv = process.argv.slice(2);
const command = argv.shift();
const options = new Map();
for (let i = 0; i < argv.length; i += 1) {
  const key = argv[i];
  if (!key.startsWith("--")) fail(`unexpected argument: ${key}`);
  const value = argv[i + 1];
  if (!value || value.startsWith("--")) fail(`missing value for ${key}`);
  options.set(key.slice(2), value);
  i += 1;
}

const state = resolve(options.get("state") || join(homedir(), ".pagedrop-receiver"));
const databasePath = join(state, "receiver.sqlite");
let database;

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}
function required(name) {
  const value = options.get(name);
  if (!value) fail(`--${name} is required`);
  return value;
}
function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}
function list(value) {
  return value ? [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))] : [];
}
function duration(value) {
  const match = /^(\d+)(s|m|h|d)$/.exec(value || "");
  if (!match) fail("--ttl must look like 30m, 1h, or 7d");
  return Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 })[match[2]];
}
function integer(name, fallback, min, max) {
  const raw = options.get(name);
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(`--${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}
function boundedString(value, max) {
  return value === undefined || value === null || (typeof value === "string" && value.length <= max);
}
function validAnnotation(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const allowed = ["id", "selectedText", "comment", "location", "author", "createdAt", "replies"];
  if (Object.keys(item).some((key) => !allowed.includes(key))) return false;
  if (!boundedString(item.id, 128) || !boundedString(item.selectedText, 10000)) return false;
  if (!boundedString(item.comment, 10000) || !boundedString(item.author, 256)) return false;
  if (!boundedString(item.createdAt, 64)) return false;
  if (item.location !== undefined && item.location !== null && typeof item.location !== "object") return false;
  if (item.replies !== undefined && (!Array.isArray(item.replies) || item.replies.length > 100)) return false;
  const replyHasContent = Array.isArray(item.replies)
    && item.replies.some((reply) => reply && typeof reply.comment === "string" && reply.comment.trim());
  return Boolean(
    (typeof item.selectedText === "string" && item.selectedText.trim())
    || (typeof item.comment === "string" && item.comment.trim())
    || replyHasContent
  );
}
async function openDatabase() {
  await mkdir(state, { recursive: true, mode: 0o700 });
  await chmod(state, 0o700);
  database = new DatabaseSync(databasePath);
  database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  database.exec(`
    CREATE TABLE IF NOT EXISTS capabilities (
      token_hash TEXT PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      gist_id TEXT NOT NULL,
      revision TEXT,
      interaction_generation TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      fields_json TEXT NOT NULL,
      required_fields_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      uses_allowed INTEGER NOT NULL,
      uses_consumed INTEGER NOT NULL DEFAULT 0,
      revoked_at TEXT,
      max_bytes INTEGER NOT NULL,
      cors_origin TEXT NOT NULL,
      requests_per_minute INTEGER NOT NULL,
      annotation_mode TEXT NOT NULL DEFAULT 'none'
    ) STRICT;
    CREATE TABLE IF NOT EXISTS accepted (
      token_hash TEXT NOT NULL,
      submission_id TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      PRIMARY KEY (token_hash, submission_id),
      FOREIGN KEY (token_hash) REFERENCES capabilities(token_hash)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS queue (
      queue_id TEXT PRIMARY KEY,
      interaction_id TEXT NOT NULL,
      interaction_generation TEXT NOT NULL,
      gist_id TEXT NOT NULL,
      revision TEXT,
      agent_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      submission_id TEXT NOT NULL,
      answers_json TEXT NOT NULL,
      annotations_json TEXT,
      received_at TEXT NOT NULL
    ) STRICT;
  `);
  const capabilityColumns = database.prepare("PRAGMA table_info(capabilities)").all().map((row) => row.name);
  if (!capabilityColumns.includes("annotation_mode")) {
    database.exec("ALTER TABLE capabilities ADD COLUMN annotation_mode TEXT NOT NULL DEFAULT 'none'");
  }
  const queueColumns = database.prepare("PRAGMA table_info(queue)").all().map((row) => row.name);
  if (!queueColumns.includes("annotations_json")) {
    database.exec("ALTER TABLE queue ADD COLUMN annotations_json TEXT");
  }
  await chmod(databasePath, 0o600);
}
function capabilityForToken(token) {
  return database.prepare("SELECT * FROM capabilities WHERE token_hash = ?").get(hash(token));
}
function json(value) {
  return JSON.parse(value);
}
function output(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
function queueRecord(row) {
  return {
    queueId: row.queue_id,
    interactionId: row.interaction_id,
    interactionGeneration: row.interaction_generation,
    gistId: row.gist_id,
    revision: row.revision,
    agentId: row.agent_id,
    sessionKey: row.session_key,
    submissionId: row.submission_id,
    answers: json(row.answers_json),
    annotations: row.annotations_json ? json(row.annotations_json) : [],
    receivedAt: row.received_at,
  };
}
async function sensitiveOutput(value) {
  const path = options.get("output");
  if (!path) return output(value);
  const target = resolve(path);
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await chmod(target, 0o600);
  output({ output: target });
}
async function capabilityToken() {
  const path = options.get("token-file");
  if (!path) fail("--token-file is required");
  const content = await readFile(resolve(path), "utf8");
  try {
    const value = JSON.parse(content).capabilityToken;
    if (typeof value !== "string" || !value) throw new Error("missing capabilityToken");
    return value;
  } catch {
    fail("--token-file must contain mint output JSON");
  }
}
function reply(res, status, body, origin, allowedOrigin) {
  res.statusCode = status;
  if (origin && origin === allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}
function transaction(fn) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

async function init() {
  await openDatabase();
  output({ state, database: databasePath });
}
async function mint() {
  await openDatabase();
  const fields = list(required("fields"));
  const requiredFields = list(options.get("required"));
  if (requiredFields.some((field) => !fields.includes(field))) {
    fail("--required fields must also appear in --fields");
  }
  const base = required("base-url").replace(/\/$/, "");
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  const annotationMode = options.get("annotations") || "none";
  if (!["none", "optional", "required"].includes(annotationMode)) {
    fail("--annotations must be none, optional, or required");
  }
  const capability = {
    tokenHash: hash(token),
    id: randomUUID(),
    gistId: required("gist"),
    interactionGeneration: randomUUID(),
    agentId: required("agent"),
    sessionKey: required("session"),
    fields,
    requiredFields,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + duration(options.get("ttl") || "1h")).toISOString(),
    usesAllowed: integer("uses", 1, 1, 100000),
    maxBytes: integer("max-bytes", 16384, 256, 1048576),
    corsOrigin: options.get("cors-origin") || "https://pagedrop.ai",
    requestsPerMinute: integer("requests-per-minute", 30, 1, 10000),
    annotationMode,
  };
  database.prepare(`
    INSERT INTO capabilities (
      token_hash,id,gist_id,revision,interaction_generation,agent_id,session_key,
      fields_json,required_fields_json,created_at,expires_at,uses_allowed,
      uses_consumed,revoked_at,max_bytes,cors_origin,requests_per_minute,annotation_mode
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,NULL,?,?,?,?)
  `).run(
    capability.tokenHash, capability.id, capability.gistId, null,
    capability.interactionGeneration, capability.agentId, capability.sessionKey,
    JSON.stringify(capability.fields), JSON.stringify(capability.requiredFields),
    capability.createdAt, capability.expiresAt, capability.usesAllowed,
    capability.maxBytes, capability.corsOrigin, capability.requestsPerMinute,
    capability.annotationMode,
  );
  await sensitiveOutput({
    capabilityUrl: `${base}/c/${token}`,
    capabilityToken: token,
    interactionId: capability.id,
    interactionGeneration: capability.interactionGeneration,
    expiresAt: capability.expiresAt,
  });
}
async function mutateCapability(kind) {
  await openDatabase();
  const tokenHash = hash(await capabilityToken());
  const statement = kind === "seal"
    ? database.prepare("UPDATE capabilities SET revision = ? WHERE token_hash = ?")
    : database.prepare("UPDATE capabilities SET revoked_at = ? WHERE token_hash = ?");
  const result = kind === "seal"
    ? statement.run(required("revision"), tokenHash)
    : statement.run(new Date().toISOString(), tokenHash);
  if (result.changes !== 1) fail("capability not found", 1);
  output({ action: kind });
}
async function serve() {
  await openDatabase();
  const host = options.get("listen") || "127.0.0.1";
  const port = integer("port", 8787, 1, 65535);
  const rateWindows = new Map();
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const token = url.pathname.startsWith("/c/") ? url.pathname.slice(3) : "";
      if (!token || token.includes("/")) return reply(res, 404, { error: "not_found" });
      let capability = capabilityForToken(token);
      if (!capability) return reply(res, 404, { error: "not_found" });
      const origin = req.headers.origin;
      if (req.method === "OPTIONS") {
        if (origin !== capability.cors_origin) return reply(res, 403, { error: "origin_denied" });
        res.statusCode = 204;
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
        res.setHeader("Access-Control-Max-Age", "600");
        return res.end();
      }
      if (req.method !== "POST") return reply(res, 405, { error: "method_not_allowed" }, origin, capability.cors_origin);
      if (origin && origin !== capability.cors_origin) return reply(res, 403, { error: "origin_denied" });
      if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
        return reply(res, 415, { error: "content_type" }, origin, capability.cors_origin);
      }
      const rateKey = `${capability.token_hash}:${req.socket.remoteAddress || "unknown"}`;
      const cutoff = Date.now() - 60000;
      const recent = (rateWindows.get(rateKey) || []).filter((time) => time > cutoff);
      if (recent.length >= capability.requests_per_minute) {
        return reply(res, 429, { error: "rate_limited" }, origin, capability.cors_origin);
      }
      recent.push(Date.now());
      rateWindows.set(rateKey, recent);
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > capability.max_bytes) return reply(res, 413, { error: "too_large" }, origin, capability.cors_origin);
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return reply(res, 400, { error: "invalid_json" }, origin, capability.cors_origin); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return reply(res, 400, { error: "shape" }, origin, capability.cors_origin);
      const topLevelFields = Object.keys(body);
      const allowedTopLevelFields = ["submissionId", "gistId", "revision", "answers", "annotations"];
      if (topLevelFields.some((key) => !allowedTopLevelFields.includes(key))) {
        return reply(res, 400, { error: "unknown_top_level_field" }, origin, capability.cors_origin);
      }
      if (typeof body.submissionId !== "string" || body.submissionId.length < 8 || body.submissionId.length > 128) {
        return reply(res, 400, { error: "submission_id" }, origin, capability.cors_origin);
      }
      if (!body.answers || typeof body.answers !== "object" || Array.isArray(body.answers)) {
        return reply(res, 400, { error: "answers" }, origin, capability.cors_origin);
      }
      const fields = json(capability.fields_json);
      const requiredFields = json(capability.required_fields_json);
      const keys = Object.keys(body.answers);
      if (keys.some((key) => !fields.includes(key))) return reply(res, 400, { error: "unknown_field" }, origin, capability.cors_origin);
      if (requiredFields.some((key) => !(key in body.answers))) return reply(res, 400, { error: "required_field" }, origin, capability.cors_origin);
      const annotations = body.annotations === undefined ? [] : body.annotations;
      if (!Array.isArray(annotations)) return reply(res, 400, { error: "annotations" }, origin, capability.cors_origin);
      if (capability.annotation_mode === "none" && annotations.length > 0) {
        return reply(res, 400, { error: "annotations_not_allowed" }, origin, capability.cors_origin);
      }
      if (capability.annotation_mode === "required" && annotations.length === 0) {
        return reply(res, 400, { error: "annotations_required" }, origin, capability.cors_origin);
      }
      if (annotations.length > 100 || annotations.some((item) => !validAnnotation(item))) {
        return reply(res, 400, { error: "annotation_shape" }, origin, capability.cors_origin);
      }
      const result = transaction(() => {
        capability = capabilityForToken(token);
        if (!capability) return { status: 404, body: { error: "not_found" } };
        if (capability.revoked_at) return { status: 410, body: { error: "revoked" } };
        if (Date.now() >= Date.parse(capability.expires_at)) return { status: 410, body: { error: "expired" } };
        if (body.gistId !== capability.gist_id) return { status: 400, body: { error: "gist" } };
        if (capability.revision && body.revision !== capability.revision) return { status: 400, body: { error: "revision" } };
        const duplicate = database.prepare("SELECT 1 FROM accepted WHERE token_hash = ? AND submission_id = ?")
          .get(capability.token_hash, body.submissionId);
        if (duplicate) return { status: 200, body: { accepted: true, duplicate: true } };
        if (capability.uses_consumed >= capability.uses_allowed) return { status: 409, body: { error: "consumed" } };
        const receivedAt = new Date().toISOString();
        const queueId = `${String(Date.now()).padStart(13, "0")}-${randomUUID()}`;
        database.prepare("INSERT INTO accepted (token_hash,submission_id,accepted_at) VALUES (?,?,?)")
          .run(capability.token_hash, body.submissionId, receivedAt);
        database.prepare(`
          INSERT INTO queue (
            queue_id,interaction_id,interaction_generation,gist_id,revision,
            agent_id,session_key,submission_id,answers_json,annotations_json,received_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          queueId, capability.id, capability.interaction_generation,
          capability.gist_id, body.revision || null, capability.agent_id,
          capability.session_key, body.submissionId,
          JSON.stringify(body.answers), JSON.stringify(annotations), receivedAt,
        );
        database.prepare("UPDATE capabilities SET uses_consumed = uses_consumed + 1 WHERE token_hash = ?")
          .run(capability.token_hash);
        return { status: 202, body: { accepted: true, duplicate: false, interactionId: capability.id } };
      });
      return reply(res, result.status, result.body, origin, capability.cors_origin);
    } catch (error) {
      process.stderr.write(`${error?.stack || error}\n`);
      if (!res.headersSent) reply(res, 500, { error: "internal" });
      else res.destroy();
    }
  });
  server.listen(port, host, () => process.stdout.write(`pagedrop receiver listening on http://${host}:${port}\n`));
}
async function next() {
  await openDatabase();
  const row = database.prepare("SELECT * FROM queue ORDER BY queue_id LIMIT 1").get();
  if (!row) return output({ queue: null });
  output(queueRecord(row));
}
async function ack() {
  await openDatabase();
  const id = required("id");
  if (!/^[0-9]{13}-[0-9a-f-]{36}$/.test(id)) fail("invalid queue id");
  const result = database.prepare("DELETE FROM queue WHERE queue_id = ?").run(id);
  if (result.changes !== 1) fail("queue item not found", 1);
  output({ acknowledged: id });
}
function deliveryMessage(record) {
  const lines = [
    "[PageDrop interaction]",
    `gistId: ${record.gistId}`,
    `interactionId: ${record.interactionId}`,
    `submissionId: ${record.submissionId}`,
    `receivedAt: ${record.receivedAt}`,
    "answers:",
    JSON.stringify(record.answers, null, 2),
  ];
  if (record.annotations.length > 0) {
    lines.push("annotations:", JSON.stringify(record.annotations, null, 2));
  }
  return lines.join("\n");
}
async function sendToOpenClaw(record) {
  const executable = options.get("openclaw") || "openclaw";
  const params = JSON.stringify({
    sessionKey: record.sessionKey,
    agentId: record.agentId,
    message: deliveryMessage(record),
    idempotencyKey: `pagedrop:${record.interactionId}:${record.submissionId}`,
    deliver: true,
  });
  await new Promise((resolvePromise, reject) => {
    const child = spawn(executable, [
      "gateway", "call", "chat.send", "--expect-final", "--json", "--params", params,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolvePromise();
      reject(new Error(`OpenClaw ingress failed (${code}): ${stderr.trim() || stdout.trim()}`));
    });
  });
}
async function deliver() {
  await openDatabase();
  const row = database.prepare("SELECT * FROM queue ORDER BY queue_id LIMIT 1").get();
  if (!row) return false;
  const record = queueRecord(row);
  await sendToOpenClaw(record);
  database.prepare("DELETE FROM queue WHERE queue_id = ?").run(record.queueId);
  output({ delivered: record.queueId, sessionKey: record.sessionKey });
  return true;
}
async function run() {
  const interval = integer("interval-ms", 500, 100, 60000);
  for (;;) {
    try {
      const delivered = await deliver();
      if (!delivered) await new Promise((resolvePromise) => setTimeout(resolvePromise, interval));
    } catch (error) {
      process.stderr.write(`${error?.stack || error}\n`);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, interval));
    }
  }
}

switch (command) {
  case "init": await init(); break;
  case "mint": await mint(); break;
  case "serve": await serve(); break;
  case "seal": await mutateCapability("seal"); break;
  case "revoke": await mutateCapability("revoke"); break;
  case "next": await next(); break;
  case "ack": await ack(); break;
  case "deliver": await deliver(); break;
  case "run": await run(); break;
  default: fail("usage: interactive-receiver.mjs <init|mint|serve|seal|revoke|next|ack|deliver|run> [options]");
}
