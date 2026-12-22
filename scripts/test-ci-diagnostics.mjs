import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  collectSensitiveEnvValues,
  createBrowserDiagnostics,
  createSecretRedactor
} from "./ci-diagnostics.mjs";

test("captures console errors, warnings, pageerrors, and worker lifecycle without duplicating shared worker console messages", () => {
  const page = new EventEmitter();
  const worker = new EventEmitter();
  worker.url = () => "blob:http://127.0.0.1:5173/fiber-worker";

  let tick = 0;
  const diagnostics = createBrowserDiagnostics({
    now: () => `2026-12-22T00:00:0${tick++}.000Z`
  });
  diagnostics.attachToPage(page);

  page.emit("console", mockConsoleMessage("log", "routine startup info"));
  page.emit("console", mockConsoleMessage("warning", "slow rpc response"));
  page.emit("worker", worker);

  // Playwright 1.59 emits the same ConsoleMessage object on both worker and page.
  const panicMessage = mockConsoleMessage(
    "error",
    "panicked at fiber/src/node.rs:42:5:\nassertion failed",
    {
      worker,
      location: { url: worker.url(), lineNumber: 10, columnNumber: 4 }
    }
  );
  worker.emit("console", panicMessage);
  page.emit("console", panicMessage);

  // Panic keywords logged at info level are still captured.
  page.emit("console", mockConsoleMessage("info", "WebAssembly RuntimeError: unreachable", { worker }));

  const wasmError = new Error("unreachable");
  wasmError.name = "RuntimeError";
  wasmError.stack = "RuntimeError: unreachable\n    at wasm://wasm/001:wasm-function[0]:0x21";
  page.emit("pageerror", wasmError);

  worker.emit("close");

  const entries = diagnostics.getEntries();
  assert.equal(entries.length, 6);
  assert.deepEqual(
    entries.map((entry) => [entry.source, entry.kind]),
    [
      ["page", "console.warning"],
      ["worker", "worker.created"],
      ["worker:blob:http://127.0.0.1:5173/fiber-worker", "console.error"],
      ["worker:blob:http://127.0.0.1:5173/fiber-worker", "console.info"],
      ["page", "pageerror"],
      ["worker", "worker.closed"]
    ]
  );

  const formatted = diagnostics.formatReport();
  assert.match(formatted, /=== Browser\/Worker Diagnostics \(6 entries\) ===/);
  assert.match(formatted, /panicked at fiber\/src\/node\.rs:42:5:/);
  assert.match(formatted, /RuntimeError: unreachable/);
  assert.match(formatted, /wasm:\/\/wasm\/001:wasm-function\[0\]:0x21/);
  assert.doesNotMatch(formatted, /routine startup info/);
});

test("redacts CI secret keys with or without 0x prefix while preserving non-secret hashes", () => {
  const ckbSecretHex = "11".repeat(32);
  const fiberSecretHex = "ab".repeat(32);
  const txHash = `0x${"cd".repeat(32)}`;
  const labeledSecret = `0x${"ef".repeat(32)}`;

  const secrets = collectSensitiveEnvValues({
    CI_CKB_SECRET_KEY: `0x${ckbSecretHex}`,
    CI_FIBER_SECRET_KEY: fiberSecretHex,
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123456/super-secret-token",
    CI_SCENARIO: "testnet-single"
  });

  const redact = createSecretRedactor(secrets);
  const input = [
    `ckb=0x${ckbSecretHex.toUpperCase()}`,
    `bare=${ckbSecretHex}`,
    `fiber=0x${fiberSecretHex}`,
    `webhook=https://discord.com/api/webhooks/123456/super-secret-token`,
    `private_key=${labeledSecret}`,
    `tx_hash=${txHash}`
  ].join(" | ");

  const output = redact(input);
  assert.doesNotMatch(output, new RegExp(ckbSecretHex, "i"));
  assert.doesNotMatch(output, new RegExp(fiberSecretHex, "i"));
  assert.doesNotMatch(output, /super-secret-token/);
  assert.doesNotMatch(output, new RegExp("ef".repeat(32), "i"));
  assert.match(output, new RegExp(`tx_hash=${txHash}`));
  assert.match(output, /ckb=\[REDACTED\]/);
  assert.match(output, /bare=\[REDACTED\]/);
  assert.match(output, /fiber=\[REDACTED\]/);
  assert.match(output, /private_key=\[REDACTED\]/);
});

test("redacts secrets captured through page events and bounds memory by entry count and char size", () => {
  const ckbSecret = `0x${"9a".repeat(32)}`;
  const page = new EventEmitter();
  const diagnostics = createBrowserDiagnostics({
    maxEntries: 3,
    maxEntryChars: 40,
    maxTotalChars: 2_000,
    secrets: [ckbSecret],
    now: () => "2026-12-22T00:00:00.000Z"
  });
  diagnostics.attachToPage(page);

  for (let i = 1; i <= 5; i += 1) {
    page.emit("console", mockConsoleMessage("error", `entry-${i} secret=${ckbSecret} ${"x".repeat(80)}`));
  }

  const entries = diagnostics.getEntries();
  assert.equal(entries.length, 3);
  assert.equal(diagnostics.getDroppedCount(), 2);
  assert.deepEqual(
    entries.map((entry) => entry.message.slice(0, 7)),
    ["entry-3", "entry-4", "entry-5"]
  );

  for (const entry of entries) {
    assert.doesNotMatch(entry.message, /9a9a9a/i);
    assert.match(entry.message, /\[REDACTED\]/);
    assert.match(entry.message, /\.\.\. \[truncated \d+ chars\]$/);
  }

  const report = diagnostics.formatReport();
  assert.match(report, /3 entries, 2 earlier omitted/);
});

test("evicts oldest entries when total character budget is exceeded", () => {
  const diagnostics = createBrowserDiagnostics({
    maxEntries: 50,
    maxEntryChars: 200,
    maxTotalChars: 220,
    now: () => "2026-12-22T00:00:00.000Z"
  });

  for (let i = 1; i <= 4; i += 1) {
    diagnostics.record({
      source: "page",
      kind: "console.error",
      message: `msg-${i} ${"z".repeat(60)}`
    });
  }

  const entries = diagnostics.getEntries();
  assert.equal(entries.length, 2);
  assert.equal(diagnostics.getDroppedCount(), 2);
  assert.deepEqual(
    entries.map((entry) => entry.message.slice(0, 5)),
    ["msg-3", "msg-4"]
  );
});

test("formats empty diagnostics clearly when no errors were captured", () => {
  const diagnostics = createBrowserDiagnostics();
  assert.equal(
    diagnostics.formatReport(),
    "=== Browser/Worker Diagnostics ===\n(no browser/worker diagnostic events captured)"
  );
});

function mockConsoleMessage(type, text, { worker = null, location = { url: "", lineNumber: 0, columnNumber: 0 } } = {}) {
  return {
    type: () => type,
    text: () => text,
    worker: () => worker,
    location: () => location
  };
}
