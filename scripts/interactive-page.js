(function () {
  "use strict";

  function revisionData() {
    var script = document.querySelector('script[src*="/revisions.js"]');
    return {
      user: script ? script.getAttribute("data-user") || "" : "",
      gistId: script ? script.getAttribute("data-gist") || "" : "",
      revision: script ? script.getAttribute("data-sha") || "" : "",
    };
  }

  function text(value, max) {
    return typeof value === "string" ? value.slice(0, max) : "";
  }

  function normalizeReply(reply) {
    return {
      id: text(reply && reply.id, 128),
      author: text(reply && (reply.authorUsername || reply.author_username || reply.author), 256),
      comment: text(reply && reply.comment, 10000),
      createdAt: text(reply && (reply.createdAt || reply.created_at), 64),
    };
  }

  function normalizeAnnotation(annotation) {
    return {
      id: text(annotation && annotation.id, 128),
      selectedText: text(annotation && (annotation.selectedText || annotation.selected_text), 10000),
      comment: text(annotation && annotation.comment, 10000),
      location: annotation && annotation.location && typeof annotation.location === "object"
        ? annotation.location
        : null,
      author: text(
        annotation && (annotation.authorUsername || annotation.author_username || annotation.author),
        256,
      ),
      createdAt: text(annotation && (annotation.createdAt || annotation.created_at), 64),
      replies: Array.isArray(annotation && annotation.replies)
        ? annotation.replies.slice(0, 100).map(normalizeReply)
        : [],
    };
  }

  function annotations() {
    var context = revisionData();
    if (!context.user || !context.gistId) return [];
    var previewId = context.user + "_" + context.gistId + "_" + (context.revision || "latest");
    try {
      var stored = localStorage.getItem("openclaw_annotations_" + previewId);
      var parsed = stored ? JSON.parse(stored) : [];
      return Array.isArray(parsed) ? parsed.slice(0, 100).map(normalizeAnnotation) : [];
    } catch (_error) {
      return [];
    }
  }

  async function submit(options) {
    var context = revisionData();
    var payload = {
      submissionId: options.submissionId || crypto.randomUUID(),
      gistId: options.gistId || context.gistId,
      revision: options.revision || context.revision || null,
      answers: options.answers || {},
    };
    if (options.includeAnnotations) payload.annotations = annotations();
    var response = await fetch(options.capabilityUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    var body = await response.json().catch(function () { return {}; });
    if (!response.ok) {
      throw new Error(body.error || ("PageDrop submission failed (" + response.status + ")"));
    }
    return body;
  }

  window.PagedropInteraction = { annotations: annotations, submit: submit };
})();

