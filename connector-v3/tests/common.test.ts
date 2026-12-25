import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalizeServerUrl,
  computeProfileId,
  computeSasCode,
  computeSasCommit,
  encodeCrockfordBase32,
  formatSasCode,
  generateInitialSortKeys,
  midpoint,
  normalizeProjectCwd,
  normalizeSasCode,
  resolveDataDir,
} from "../src/index.js";

test("Crockford Base32 encoding, formatting, and normalization", () => {
  const bytes = Uint8Array.from([0x00, 0xff, 0xaa, 0x55, 0x12]);
  const encoded = encodeCrockfordBase32(bytes, 8);
  assert.equal(encoded.length, 8);
  assert.match(encoded, /^[0-9A-HJKMNP-TV-Z]{8}$/);

  assert.equal(formatSasCode("o1il2345"), "0111-2345");
  assert.equal(normalizeSasCode(" k7m2-9p4x "), "K7M29P4X");
  assert.throws(() => normalizeSasCode("TOO-SH"), RangeError);
  assert.throws(() => normalizeSasCode("UUUU-UUUU"), RangeError);
});

test("SAS commit and code are deterministic and resist boundary collisions", () => {
  const clientPub = new Uint8Array(32).fill(0x11);
  const devicePub = new Uint8Array(32).fill(0x22);
  const nonceC = new Uint8Array(32).fill(0x33);
  const nonceD = new Uint8Array(32).fill(0x44);

  const commit1 = computeSasCommit({
    deviceId: "ab",
    pairingId: "cd",
    clientPub,
    nonceC,
  });
  const commit2 = computeSasCommit({
    deviceId: "a",
    pairingId: "bcd",
    clientPub,
    nonceC,
  });
  assert.equal(commit1.byteLength, 32);
  assert.notDeepEqual(commit1, commit2, "length prefix prevents field concatenation collision");

  const codeA = computeSasCode({
    deviceId: "dev-1",
    pairingId: "pair-1",
    clientPub,
    devicePub,
    nonceC,
    nonceD,
  });
  const codeB = computeSasCode({
    deviceId: "dev-1",
    pairingId: "pair-1",
    clientPub,
    devicePub,
    nonceC,
    nonceD,
  });
  assert.equal(codeA, codeB);
  assert.match(codeA, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

  const tamperedDevicePub = new Uint8Array(devicePub);
  tamperedDevicePub[0] = (tamperedDevicePub[0] ?? 0) ^ 0x01;
  const codeTampered = computeSasCode({
    deviceId: "dev-1",
    pairingId: "pair-1",
    clientPub,
    devicePub: tamperedDevicePub,
    nonceC,
    nonceD,
  });
  assert.notEqual(codeA, codeTampered);
});

test("fractional indexing maintains strict ASCII order across prepends, appends, and deep splits", () => {
  const keys = generateInitialSortKeys(10);
  for (let i = 1; i < keys.length; i += 1) {
    assert.ok(keys[i - 1]! < keys[i]!, `${keys[i - 1]} should be < ${keys[i]}`);
    assert.ok(!keys[i]!.endsWith("0"), "generated key must never end in 0");
  }

  // Bulk initial keys stay compact (<= 3 chars for 500 items) instead of growing into 80+ `'z'` strings.
  const bulk = generateInitialSortKeys(500);
  assert.equal(bulk.length, 500);
  for (let i = 0; i < bulk.length; i += 1) {
    assert.ok(bulk[i]!.length <= 3, `expected compact sort key, got ${bulk[i]}`);
    assert.ok(!bulk[i]!.endsWith("0"), "generated key must never end in 0");
    if (i > 0) assert.ok(bulk[i - 1]! < bulk[i]!, `${bulk[i - 1]} should be < ${bulk[i]}`);
  }

  // Repeated prepends
  let head = keys[0]!;
  for (let i = 0; i < 40; i += 1) {
    const nextHead = midpoint(null, head);
    assert.ok(nextHead < head, `${nextHead} < ${head}`);
    assert.ok(!nextHead.endsWith("0"));
    head = nextHead;
  }

  // Repeated appends
  let tail = keys[keys.length - 1]!;
  for (let i = 0; i < 40; i += 1) {
    const nextTail = midpoint(tail, null);
    assert.ok(tail < nextTail, `${tail} < ${nextTail}`);
    assert.ok(!nextTail.endsWith("0"));
    tail = nextTail;
  }

  // Deep bisection between two neighbors
  let left = keys[3]!;
  const right = keys[4]!;
  for (let i = 0; i < 60; i += 1) {
    const mid = midpoint(left, right);
    assert.ok(left < mid && mid < right, `expected ${left} < ${mid} < ${right}`);
    assert.ok(!mid.endsWith("0"));
    left = mid;
  }

  assert.throws(() => midpoint("V", "V"), RangeError);
  assert.throws(() => midpoint("z", "A"), RangeError);
});

test("path and profile ID canonicalization", () => {
  assert.equal(canonicalizeServerUrl("HTTPS://AA.Example.COM///"), "https://aa.example.com");
  assert.equal(
    computeProfileId("https://AA.example.com/", "user-1"),
    computeProfileId("https://aa.example.com", "user-1"),
  );
  assert.notEqual(
    computeProfileId("https://aa.example.com", "user-1"),
    computeProfileId("https://aa.example.com", "user-2"),
  );
  assert.equal(normalizeProjectCwd("/tmp/demo-dir/"), normalizeProjectCwd("/tmp/demo-dir"));
  assert.equal(resolveDataDir(undefined, { AA_CONNECTOR_DATA_DIR: "/tmp/custom-aa" }), normalizeProjectCwd("/tmp/custom-aa"));
});
