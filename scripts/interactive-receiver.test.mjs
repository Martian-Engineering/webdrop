#!/usr/bin/env node
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const script = new URL("./interactive-receiver.mjs", import.meta.url).pathname;
const root = await mkdtemp(join(tmpdir(), "pagedrop-receiver-test."));
const state = join(root, "state");
const mintFile = join(root, "mint.json");
const callLog = join(root, "gateway-call.json");
const fakeOpenClaw = join(root, "openclaw");
const port = 28000 + Math.floor(Math.random() * 1000);

async function command(args, env = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function mint(annotationMode, output, uses = "1") {
  const result = await command([
    "mint", "--state", state,
    "--base-url", `http://127.0.0.1:${port}`,
    "--gist", "test-gist", "--agent", "main", "--session", "agent:main:test",
    "--fields", "choice,comment", "--required", "choice", "--ttl", "1h",
    "--uses", uses, "--annotations", annotationMode, "--output", output,
  ]);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(await readFile(output, "utf8"));
}

async function post(capabilityUrl, body) {
  const response = await fetch(capabilityUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://pagedrop.ai" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

await writeFile(fakeOpenClaw, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(process.env.PAGEDROP_TEST_CALL_LOG, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ ok: true }));
`, { mode: 0o700 });
await chmod(fakeOpenClaw, 0o700);

const optional = await mint("optional", mintFile);
const serve = spawn(process.execPath, [script, "serve", "--state", state, "--port", String(port)], {
  stdio: ["ignore", "pipe", "pipe"],
});
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("receiver did not start")), 5000);
  serve.stdout.on("data", (chunk) => {
    if (String(chunk).includes("listening")) {
      clearTimeout(timer);
      resolve();
    }
  });
  serve.on("error", reject);
});

const payload = {
  submissionId: "submission-optional-1",
  gistId: "test-gist",
  revision: null,
  answers: { choice: "revise", comment: "tighten this" },
  annotations: [{
    id: "annotation-1", selectedText: "some prose", comment: "too vague",
    location: { section: "Summary" }, author: "eric", createdAt: new Date().toISOString(), replies: [],
  }],
};
assert.equal((await post(optional.capabilityUrl, payload)).status, 202);
const replay = await post(optional.capabilityUrl, payload);
assert.equal(replay.status, 200);
assert.equal(replay.body.duplicate, true);
assert.equal((await post(optional.capabilityUrl, { ...payload, submissionId: "submission-optional-2" })).status, 409);

const queued = await command(["next", "--state", state]);
const record = JSON.parse(queued.stdout);
assert.equal(record.annotations[0].comment, "too vague");

const delivered = await command(
  ["deliver", "--state", state, "--openclaw", fakeOpenClaw],
  { PAGEDROP_TEST_CALL_LOG: callLog },
);
assert.equal(delivered.code, 0, delivered.stderr);
const gatewayArgs = JSON.parse(await readFile(callLog, "utf8"));
assert.deepEqual(gatewayArgs.slice(0, 3), ["gateway", "call", "chat.send"]);
const params = JSON.parse(gatewayArgs[gatewayArgs.indexOf("--params") + 1]);
assert.equal(params.deliver, true);
assert.equal(params.sessionKey, "agent:main:test");
assert.equal(params.idempotencyKey, `pagedrop:${record.interactionId}:${record.submissionId}`);
assert.match(params.message, /annotations:/);
assert.deepEqual(JSON.parse((await command(["next", "--state", state])).stdout), { queue: null });

const noneFile = join(root, "none.json");
const none = await mint("none", noneFile);
assert.equal((await post(none.capabilityUrl, { ...payload, submissionId: "submission-none-1" })).status, 400);

const requiredFile = join(root, "required.json");
const required = await mint("required", requiredFile);
assert.equal((await post(required.capabilityUrl, {
  submissionId: "submission-required-1", gistId: "test-gist", revision: null,
  answers: { choice: "approve" }, annotations: [],
})).status, 400);
assert.equal((await post(required.capabilityUrl, {
  submissionId: "submission-required-2", gistId: "test-gist", revision: null,
  answers: { choice: "approve" }, annotations: [{}],
})).status, 400);

serve.kill("SIGTERM");
await new Promise((resolve) => serve.once("close", resolve));
process.stdout.write("interactive receiver tests passed\n");
