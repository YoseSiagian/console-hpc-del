"use strict";

const { parseAllDocuments } = require("yaml");

// Returns null when the text is fine, or { message, line } for the first mistake.
function findSyntaxError(filename, content) {
  const name = String(filename).toLowerCase();

  if (name.endsWith(".yml") || name.endsWith(".yaml")) {
    for (const doc of parseAllDocuments(content, { uniqueKeys: false, logLevel: "silent" })) {
      const err = doc.errors?.[0];
      if (err) {
        return { message: err.message.split("\n")[0], line: err.linePos?.[0]?.line ?? null };
      }
    }
    return null;
  }

  if (name.endsWith(".json") || name.endsWith(".mcmeta")) {
    if (!content.trim()) return null;
    try {
      JSON.parse(content);
      return null;
    } catch (err) {
      const position = Number(err.message.match(/position (\d+)/)?.[1]);
      return {
        message: err.message,
        line: Number.isFinite(position) ? content.slice(0, position).split("\n").length : null,
      };
    }
  }

  return null;
}

// Throws unless the caller chose to save anyway.
function assertValidSyntax(filename, content, force) {
  if (force) return;
  const problem = findSyntaxError(filename, content);
  if (!problem) return;
  const err = new Error(
    `${filename} has a mistake${problem.line ? ` on line ${problem.line}` : ""}: ${problem.message}`
  );
  err.statusCode = 422;
  err.details = { code: "INVALID_SYNTAX", line: problem.line };
  throw err;
}

module.exports = { findSyntaxError, assertValidSyntax };
