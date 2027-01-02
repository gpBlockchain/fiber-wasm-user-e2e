import assert from "node:assert/strict";
import test from "node:test";

import { Fiber } from "@nervosnetwork/fiber-js";
import { parseDocument, Scalar } from "yaml";

// Regression tests for the @nervosnetwork/fiber-js README default-config workflow
// (nervosnetwork/fiber#1874, nervosnetwork/fiber#1916, nervosnetwork/acceptance-internal#1892).
// Fiber.prototype.getDefaultConfig does not access instance state, so it can be
// invoked directly in Node without instantiating browser Web Workers.

const TESTNET_RPC_URL = "https://testnet.ckbapp.dev/";
const MAINNET_RPC_URL = "https://mainnet.ckbapp.dev/";
const TYPE_ID_CODE_HASH =
  "0x00000000000000000000000000000000000000000000000000545950455f4944";
const README_BOOTNODE_ADDRS = [
  "/dns4/thrall.fiber.channel/tcp/443/wss/p2p/Qmes1EBD4yNo9Ywkfe6eRw9tG1nVNGLDmMud1xJMsoYFKy",
  "/dns4/onyxia.fiber.channel/tcp/443/wss/p2p/QmdyQWjPtbK4NWWsvy8s69NGJaQULwgeQDT5ZpNDrTNaeV"
];

const NETWORKS = [
  ["testnet", TESTNET_RPC_URL],
  ["mainnet", MAINNET_RPC_URL]
];

function getDefaultConfig(network, ckbRpcUrl) {
  return Fiber.prototype.getDefaultConfig(network, ckbRpcUrl);
}

function extractHex32HashLines(yamlText) {
  return yamlText
    .split("\n")
    .map((line) => line.replace(/\s+#.*$/, "").trim())
    .filter((line) => /\b0x[0-9a-fA-F]{64}\b/.test(line));
}

function findKeyLine(yamlText, key) {
  return yamlText
    .split("\n")
    .find((line) => line.trimStart().startsWith(`${key}:`));
}

for (const [network, rpcUrl] of NETWORKS) {
  test(`README failsafe flow updates ${network} config with string "false" and preserves all 0x hashes verbatim`, () => {
    const defaultConfig = getDefaultConfig(network, rpcUrl);
    const originalHashLines = extractHex32HashLines(defaultConfig);

    assert.ok(
      originalHashLines.length >= 12,
      `Expected at least 12 32-byte 0x hash lines in ${network} default config, got ${originalHashLines.length}`
    );
    assert.ok(
      originalHashLines.some((line) => line.includes(TYPE_ID_CODE_HASH)),
      `Expected ${network} default config to include leading-zero TYPE_ID code_hash`
    );

    const config = parseDocument(defaultConfig, { schema: "failsafe" });
    assert.equal(config.errors.length, 0);

    config.setIn(["fiber", "listening_addr"], "/ip4/127.0.0.1/tcp/8228");
    config.setIn(["fiber", "bootnode_addrs"], README_BOOTNODE_ADDRS);
    config.setIn(["fiber", "announce_listening_addr"], "false");

    const serialized = config.toString({ lineWidth: 0 });
    const serializedDefaultWidth = config.toString();

    assert.equal(findKeyLine(serialized, "announce_listening_addr"), "  announce_listening_addr: false");
    assert.equal(findKeyLine(serialized, "listening_addr"), '  listening_addr: "/ip4/127.0.0.1/tcp/8228"');
    assert.equal(findKeyLine(serialized, "rpc_url"), `  rpc_url: ${JSON.stringify(rpcUrl)}`);
    assert.ok(serialized.includes(README_BOOTNODE_ADDRS[0]));
    assert.ok(serialized.includes(README_BOOTNODE_ADDRS[1]));
    assert.equal(serializedDefaultWidth, serialized);

    // Every 32-byte 0x hash must survive editing without IEEE-754 rounding or leading-zero stripping.
    assert.deepEqual(extractHex32HashLines(serialized), originalHashLines);
  });

  test(`non-failsafe schemas corrupt ${network} 0x hashes (why failsafe is mandatory)`, () => {
    const defaultConfig = getDefaultConfig(network, rpcUrl);
    const originalHashLines = extractHex32HashLines(defaultConfig);

    // Default YAML 1.2 "core" schema parses unquoted 0x... scalars as IEEE-754 JS Numbers.
    const coreDoc = parseDocument(defaultConfig);
    const coreSerialized = coreDoc.toString({ lineWidth: 0 });
    assert.notDeepEqual(extractHex32HashLines(coreSerialized), originalHashLines);
    assert.ok(
      !coreSerialized.includes(TYPE_ID_CODE_HASH),
      `Expected core schema to strip leading zeros from ${network} TYPE_ID code_hash`
    );
    assert.ok(
      coreSerialized.includes("0x545950455f4944"),
      `Expected core schema to shorten ${network} TYPE_ID code_hash to 0x545950455f4944`
    );

    // Even { intAsBigInt: true } still strips leading zeros from TYPE_ID code_hash.
    const bigIntDoc = parseDocument(defaultConfig, { intAsBigInt: true });
    const bigIntSerialized = bigIntDoc.toString({ lineWidth: 0 });
    assert.ok(
      !bigIntSerialized.includes(TYPE_ID_CODE_HASH),
      `Expected intAsBigInt to still strip leading zeros from ${network} TYPE_ID code_hash`
    );
    assert.ok(bigIntSerialized.includes("0x545950455f4944"));

    // "json" schema rejects unquoted YAML keys and cannot stringify the document.
    const jsonDoc = parseDocument(defaultConfig, { schema: "json" });
    assert.ok(jsonDoc.errors.length > 0);
    assert.throws(() => jsonDoc.toString({ lineWidth: 0 }), /Document with errors cannot be stringified/);
  });
}

test("failsafe schema rejects non-string JS scalars passed to setIn (nervosnetwork/fiber#1874)", () => {
  const defaultConfig = getDefaultConfig("testnet", TESTNET_RPC_URL);

  const nonStringCases = [
    ["boolean false", ["fiber", "announce_listening_addr"], false, /Tag not resolved for Boolean value/],
    ["boolean true", ["fiber", "announce_listening_addr"], true, /Tag not resolved for Boolean value/],
    ["number 10", ["fiber", "max_inbound_peers"], 10, /Tag not resolved for Number value/],
    ["number 0", ["fiber", "max_inbound_peers"], 0, /Tag not resolved for Number value/],
    ["null", ["fiber", "announced_node_name"], null, /Tag not resolved for null value/],
    ["undefined", ["fiber", "announced_node_name"], undefined, /Tag not resolved for null value/]
  ];

  for (const [label, keyPath, value, expectedError] of nonStringCases) {
    const config = parseDocument(defaultConfig, { schema: "failsafe" });
    config.setIn(keyPath, value);

    assert.throws(
      () => config.toString({ lineWidth: 0 }),
      expectedError,
      `Expected failsafe toString({ lineWidth: 0 }) to reject ${label}`
    );
    assert.throws(
      () => config.toString(),
      expectedError,
      `Expected failsafe toString() to reject ${label}`
    );
  }
});

test("failsafe schema scalar boundary serialization (int strings, YAML-special strings, quoted vs plain null)", () => {
  const defaultConfig = getDefaultConfig("testnet", TESTNET_RPC_URL);

  const withScalar = (keyPath, value) => {
    const config = parseDocument(defaultConfig, { schema: "failsafe" });
    config.setIn(keyPath, value);
    return findKeyLine(config.toString({ lineWidth: 0 }), keyPath[keyPath.length - 1]);
  };

  // Boolean and integer strings emit as unquoted YAML scalars for Rust serde_yaml.
  assert.equal(withScalar(["fiber", "announce_listening_addr"], "true"), "  announce_listening_addr: true");
  assert.equal(withScalar(["fiber", "max_inbound_peers"], "10"), "  max_inbound_peers: 10");
  assert.equal(withScalar(["fiber", "max_inbound_peers"], "0"), "  max_inbound_peers: 0");

  // Numeric/boolean-looking strings on newly inserted keys emit as plain scalars.
  assert.equal(withScalar(["fiber", "announced_node_name"], "12345"), "  announced_node_name: 12345");
  assert.equal(withScalar(["fiber", "announced_node_name"], "true"), "  announced_node_name: true");

  // Strings with YAML syntax tokens are automatically quoted.
  assert.equal(withScalar(["fiber", "announced_node_name"], "a: b"), '  announced_node_name: "a: b"');
  assert.equal(withScalar(["fiber", "announced_node_name"], "#comment"), '  announced_node_name: "#comment"');

  // Plain "null" and "" emit YAML null/empty scalars; explicit Scalar.QUOTE_DOUBLE preserves literal strings.
  assert.equal(withScalar(["fiber", "announced_node_name"], "null"), "  announced_node_name: null");
  assert.equal(withScalar(["fiber", "announced_node_name"], ""), "  announced_node_name:");

  const quotedNull = new Scalar("null");
  quotedNull.type = Scalar.QUOTE_DOUBLE;
  assert.equal(withScalar(["fiber", "announced_node_name"], quotedNull), '  announced_node_name: "null"');

  const quotedEmpty = new Scalar("");
  quotedEmpty.type = Scalar.QUOTE_DOUBLE;
  assert.equal(withScalar(["fiber", "announced_node_name"], quotedEmpty), '  announced_node_name: ""');

  // Updating an already-quoted existing key preserves its double quotes.
  assert.equal(withScalar(["fiber", "listening_addr"], "true"), '  listening_addr: "true"');

  // Sequences and mappings remain supported under failsafe.
  assert.equal(withScalar(["fiber", "announced_addrs"], []), "  announced_addrs: []");
});

test("getDefaultConfig preserves special URL characters in ckb.rpc_url without mutating 0x hashes", () => {
  const specialRpcUrl = 'https://example.com/rpc?token=a:#"$&';
  const baselineHashes = extractHex32HashLines(getDefaultConfig("testnet", TESTNET_RPC_URL));
  const customConfig = getDefaultConfig("testnet", specialRpcUrl);

  assert.equal(findKeyLine(customConfig, "rpc_url"), `  rpc_url: ${JSON.stringify(specialRpcUrl)}`);
  assert.deepEqual(extractHex32HashLines(customConfig), baselineHashes);
});
