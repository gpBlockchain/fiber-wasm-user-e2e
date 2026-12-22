const DEFAULT_CAPTURE_CONSOLE_TYPES = new Set(["error", "warning", "assert", "trace"]);
const DEFAULT_PANIC_PATTERN = /\b(panicked|panic|unreachable|RuntimeError|WebAssembly|abort)\b/i;
const SENSITIVE_ENV_KEY_PATTERN = /(SECRET|TOKEN|PASSWORD|PRIVATE_KEY|WEBHOOK)/i;
const LABELED_HEX_SECRET_PATTERN =
  /(\b(?:ci_)?(?:ckb|fiber)_?secret_?key\b|\bsecret_?key\b|\bprivate_?key\b|\bckbSecretKey\b|\bfiberSecretKey\b)(\s*[:=]\s*["']?)(?:0x)?[0-9a-fA-F]{64}(["']?)/gi;

export function collectSensitiveEnvValues(env = process.env) {
  const values = new Set();

  for (const explicitKey of ["CI_CKB_SECRET_KEY", "CI_FIBER_SECRET_KEY", "DISCORD_WEBHOOK_URL"]) {
    const value = env[explicitKey];
    if (typeof value === "string" && value.trim().length > 0) {
      values.add(value.trim());
    }
  }

  for (const [key, value] of Object.entries(env)) {
    if (!SENSITIVE_ENV_KEY_PATTERN.test(key)) {
      continue;
    }
    if (typeof value === "string" && value.trim().length >= 8) {
      values.add(value.trim());
    }
  }

  return Array.from(values);
}

export function createSecretRedactor(secrets = []) {
  const literalMatchers = [];
  const seenPatterns = new Set();

  const addPattern = (value, flags) => {
    const key = `${flags}:${value}`;
    if (seenPatterns.has(key)) {
      return;
    }
    seenPatterns.add(key);
    literalMatchers.push({
      length: value.length,
      regex: new RegExp(escapeRegExp(value), flags)
    });
  };

  for (const rawSecret of secrets) {
    if (typeof rawSecret !== "string") {
      continue;
    }
    const secret = rawSecret.trim();
    if (secret.length < 6) {
      continue;
    }

    if (/^(?:0x)?[0-9a-fA-F]{16,}$/.test(secret)) {
      const bareHex = secret.replace(/^0x/i, "");
      addPattern(`0x${bareHex}`, "gi");
      addPattern(bareHex, "gi");
    } else {
      addPattern(secret, "g");
    }
  }

  // Replace longer variants (e.g. 0x<hex>) before shorter substrings (<hex>).
  literalMatchers.sort((a, b) => b.length - a.length);

  return function redact(input) {
    let text = String(input ?? "");
    for (const matcher of literalMatchers) {
      text = text.replace(matcher.regex, "[REDACTED]");
    }
    text = text.replace(LABELED_HEX_SECRET_PATTERN, "$1$2[REDACTED]$3");
    return text;
  };
}

export function createBrowserDiagnostics(options = {}) {
  const maxEntries = Math.max(1, options.maxEntries ?? 200);
  const maxEntryChars = Math.max(32, options.maxEntryChars ?? 4_000);
  const maxTotalChars = Math.max(maxEntryChars, options.maxTotalChars ?? 64_000);
  const now = options.now ?? (() => new Date().toISOString());
  const captureConsoleTypes = options.captureConsoleTypes ?? DEFAULT_CAPTURE_CONSOLE_TYPES;
  const panicPattern = options.panicPattern ?? DEFAULT_PANIC_PATTERN;
  const redact = createSecretRedactor(options.secrets ?? []);

  const entries = [];
  const seenConsoleMessages = new WeakSet();
  let totalChars = 0;
  let droppedEntries = 0;

  function record({ source, kind, message, timestamp = now() }) {
    const safeSource = redact(source);
    const safeMessage = truncateText(redact(message), maxEntryChars);
    const entry = {
      timestamp,
      source: safeSource,
      kind,
      message: safeMessage
    };

    entries.push(entry);
    totalChars += entryCharSize(entry);

    while (entries.length > maxEntries || (entries.length > 1 && totalChars > maxTotalChars)) {
      const evicted = entries.shift();
      if (evicted) {
        totalChars -= entryCharSize(evicted);
        droppedEntries += 1;
      }
    }
  }

  function handleConsoleMessage(msg, fallbackSource) {
    if (msg && typeof msg === "object") {
      if (seenConsoleMessages.has(msg)) {
        return;
      }
      seenConsoleMessages.add(msg);
    }

    const type = String(msg?.type?.() ?? "log");
    const rawText = String(msg?.text?.() ?? "");
    if (!captureConsoleTypes.has(type) && !panicPattern.test(rawText)) {
      return;
    }

    const worker = msg?.worker?.();
    const source = worker
      ? formatWorkerSource(worker.url?.())
      : fallbackSource;
    const location = formatLocation(msg?.location?.());
    const text = rawText.length > 0 ? rawText : "(empty console message)";

    record({
      source,
      kind: `console.${type}`,
      message: location ? `${text} (${location})` : text
    });
  }

  function attachToPage(page) {
    page.on("console", (msg) => {
      handleConsoleMessage(msg, "page");
    });

    page.on("pageerror", (error) => {
      record({
        source: "page",
        kind: "pageerror",
        message: formatPageError(error)
      });
    });

    page.on("crash", () => {
      record({
        source: "page",
        kind: "crash",
        message: "Page crashed"
      });
    });

    page.on("worker", (worker) => {
      const workerUrl = worker?.url?.() || "unknown";
      const workerSource = formatWorkerSource(workerUrl);

      record({
        source: "worker",
        kind: "worker.created",
        message: workerUrl
      });

      worker?.on?.("console", (msg) => {
        handleConsoleMessage(msg, workerSource);
      });

      worker?.on?.("close", () => {
        record({
          source: "worker",
          kind: "worker.closed",
          message: workerUrl
        });
      });
    });
  }

  function formatReport(header = "Browser/Worker Diagnostics") {
    if (entries.length === 0 && droppedEntries === 0) {
      return `=== ${header} ===\n(no browser/worker diagnostic events captured)`;
    }

    const summary =
      droppedEntries > 0
        ? `${entries.length} entries, ${droppedEntries} earlier omitted`
        : `${entries.length} entries`;

    const lines = [`=== ${header} (${summary}) ===`];
    for (const entry of entries) {
      lines.push(`[${entry.timestamp}] [${entry.source}] [${entry.kind}] ${entry.message}`);
    }
    return lines.join("\n");
  }

  return {
    attachToPage,
    record,
    getEntries: () => [...entries],
    getDroppedCount: () => droppedEntries,
    formatReport
  };
}

function formatWorkerSource(url) {
  return url ? `worker:${url}` : "worker";
}

function formatLocation(location) {
  if (!location || !location.url) {
    return "";
  }
  const parts = [location.url];
  if (typeof location.lineNumber === "number") {
    parts.push(String(location.lineNumber));
    if (typeof location.columnNumber === "number") {
      parts.push(String(location.columnNumber));
    }
  }
  return parts.join(":");
}

function formatPageError(error) {
  if (error instanceof Error) {
    const header = error.message ? `${error.name}: ${error.message}` : error.name;
    if (error.stack) {
      return error.stack.includes(header) ? error.stack : `${header}\n${error.stack}`;
    }
    return header;
  }

  if (error && typeof error === "object") {
    const name = typeof error.name === "string" ? error.name : "Error";
    const message = typeof error.message === "string" ? error.message : String(error);
    const stack = typeof error.stack === "string" ? error.stack : "";
    const header = message ? `${name}: ${message}` : name;
    if (stack) {
      return stack.includes(header) ? stack : `${header}\n${stack}`;
    }
    return header;
  }

  return String(error ?? "Unknown page error");
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)} ... [truncated ${text.length - maxChars} chars]`;
}

function entryCharSize(entry) {
  return entry.timestamp.length + entry.source.length + entry.kind.length + entry.message.length;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
