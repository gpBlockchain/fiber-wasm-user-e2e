import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import ts from "typescript";

const tempDir = await mkdtemp(path.join(tmpdir(), "fiber-client-test-"));
const { FiberClient } = await importFiberClient();

test.after(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

test("stopFiber rethrows stop errors while clearing fiber state so subsequent startFiber and stopFiber succeed", async () => {
  const previousWindow = globalThis.window;
  globalThis.window = {};

  try {
    const createdInstances = [];
    let attempt = 0;

    const client = new FiberClient("primary", undefined, () => {
      attempt += 1;
      const instanceId = attempt;
      let cachedStopPromise;
      const instance = {
        id: instanceId,
        startCalls: 0,
        stopCalls: 0,
        async start() {
          this.startCalls += 1;
        },
        stop() {
          this.stopCalls += 1;
          if (!cachedStopPromise) {
            cachedStopPromise =
              instanceId === 1
                ? Promise.reject(new Error("Uncaught RuntimeError: unreachable"))
                : Promise.resolve();
          }
          return cachedStopPromise;
        },
        async invokeCommand(name) {
          return { instanceId, name };
        }
      };
      createdInstances.push(instance);
      return instance;
    });

    const config = {
      configYaml: "fiber: {}",
      fiberSecretKeyHex: `0x${"11".repeat(32)}`,
      ckbSecretKeyHex: `0x${"22".repeat(32)}`,
      logLevel: "info",
      databasePrefix: "/wasm-test"
    };

    await client.startFiber(config);
    assert.equal(globalThis.window.fibers.primary, createdInstances[0]);

    await assert.rejects(() => client.stopFiber(), /Uncaught RuntimeError: unreachable/);
    assert.equal(globalThis.window.fibers.primary, undefined);
    assert.equal(createdInstances[0].stopCalls, 1);

    // A second stopFiber() must be a no-op instead of re-awaiting the rejected stopPromise.
    await client.stopFiber();
    assert.equal(createdInstances[0].stopCalls, 1);

    // A subsequent startFiber() must construct and start a fresh Fiber instance.
    await client.startFiber(config);
    assert.equal(createdInstances.length, 2);
    assert.equal(createdInstances[1].startCalls, 1);
    assert.equal(globalThis.window.fibers.primary, createdInstances[1]);

    const result = await client.nodeInfo();
    assert.deepEqual(result, { instanceId: 2, name: "node_info" });

    await client.stopFiber();
    assert.equal(createdInstances[1].stopCalls, 1);
    assert.equal(globalThis.window.fibers.primary, undefined);
  } finally {
    if (previousWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = previousWindow;
    }
  }
});

async function importFiberClient() {
  const paymentParamsPath = await transpileToTemp("src/paymentParams.ts", "paymentParams.mjs");
  const fiberJsUrl = pathToFileURL(
    path.resolve("node_modules/@nervosnetwork/fiber-js/dist/index.js")
  ).href;

  const fiberClientPath = await transpileToTemp("src/fiberClient.ts", "fiberClient.mjs", (code) =>
    code
      .replaceAll('"@nervosnetwork/fiber-js"', JSON.stringify(fiberJsUrl))
      .replaceAll('"./paymentParams"', JSON.stringify(pathToFileURL(paymentParamsPath).href))
  );

  return import(pathToFileURL(fiberClientPath).href);
}

async function transpileToTemp(sourcePath, outputFileName, transform = (code) => code) {
  const source = await readFile(path.resolve(sourcePath), "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022,
      strict: true
    }
  });
  const modulePath = path.join(tempDir, outputFileName);
  await writeFile(modulePath, transform(transpiled.outputText));
  return modulePath;
}
