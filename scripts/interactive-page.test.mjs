#!/usr/bin/env node
import assert from "node:assert/strict";

const revision = {
  "data-user": "pavonis-martian",
  "data-gist": "gist-123",
  "data-sha": "revision-456",
};
globalThis.window = {};
globalThis.document = {
  querySelector() {
    return { getAttribute(name) { return revision[name] || null; } };
  },
};
globalThis.localStorage = {
  getItem(key) {
    assert.equal(key, "openclaw_annotations_pavonis-martian_gist-123_revision-456");
    return JSON.stringify([{
      id: "annotation-1",
      selectedText: "selected prose",
      comment: "make this concrete",
      authorUsername: "eric",
      createdAt: "2026-08-02T21:00:00.000Z",
      replies: [],
    }]);
  },
};
let submitted;
globalThis.fetch = async (_url, options) => {
  submitted = JSON.parse(options.body);
  return { ok: true, json: async () => ({ accepted: true }) };
};

await import("./interactive-page.js");
const annotations = window.PagedropInteraction.annotations();
assert.equal(annotations[0].comment, "make this concrete");

await window.PagedropInteraction.submit({
  capabilityUrl: "https://receiver.example/c/token",
  answers: { choice: "revise" },
  includeAnnotations: true,
});
assert.equal(submitted.gistId, "gist-123");
assert.equal(submitted.revision, "revision-456");
assert.equal(submitted.answers.choice, "revise");
assert.equal(submitted.annotations[0].author, "eric");
process.stdout.write("interactive page tests passed\n");

