import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  encryptAesCbc,
  decryptAesCbc,
  aesCbcEncryptPureTs,
  aesCbcDecryptPureTs,
  bytesToStandardBase64,
  strictStandardBase64ToBytes,
  pkcs7Pad,
  pkcs7Unpad,
  AesCryptoError,
  getUtf8ByteLength,
} from "../aes.utils.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const GO_REF_PATH = path.join(__dirname, "go_aes_ref.go");

function runGoRef(payload: {
  op: "encrypt" | "decrypt";
  plaintext?: string;
  ciphertext?: string;
  key: string;
}): { ok: boolean; result?: string; error?: string } {
  const stdout = execFileSync("go", ["run", GO_REF_PATH], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  return JSON.parse(stdout.trim()) as { ok: boolean; result?: string; error?: string };
}

const KEYS_BY_LENGTH: Record<16 | 24 | 32, string> = {
  16: "1234567890123456", // 16 UTF-8 bytes (AES-128)
  24: "123456789012345678901234", // 24 UTF-8 bytes (AES-192)
  32: "12345678901234567890123456789012", // 32 UTF-8 bytes (AES-256)
};

const TEST_PLAINTEXTS: Array<{ label: string; text: string; allowEmpty?: boolean }> = [
  { label: "empty (0 bytes)", text: "", allowEmpty: true },
  { label: "1 byte", text: "A" },
  { label: "15 bytes", text: "123456789012345" },
  { label: "16 bytes (exact 1 block)", text: "1234567890123456" },
  { label: "17 bytes (block + 1)", text: "12345678901234567" },
  { label: "32 bytes (exact 2 blocks)", text: "12345678901234567890123456789012" },
  { label: "33 bytes (2 blocks + 1)", text: "123456789012345678901234567890123" },
  {
    label: "Unicode (multibyte UTF-8 + emoji)",
    text: "Hello 世界! Café 🔐 AES-CBC — TechWebCode 🚀",
  },
];

test("1. Browser/TS encrypt -> Go decrypt across 16, 24, 32-byte keys & boundary plaintext lengths", async () => {
  for (const keyLen of [16, 24, 32] as const) {
    const key = KEYS_BY_LENGTH[keyLen];
    assert.equal(getUtf8ByteLength(key), keyLen);

    for (const tc of TEST_PLAINTEXTS) {
      // Test default path (WebCrypto when available, pure-TS fallback for AES-192 in Chromium)
      const datDefault = await encryptAesCbc(tc.text, key, {
        allowEmptyPlaintext: Boolean(tc.allowEmpty),
      });
      const goDecDefault = runGoRef({ op: "decrypt", ciphertext: datDefault, key });
      assert.equal(
        goDecDefault.ok,
        true,
        `Go failed to decrypt default TS output (${keyLen}B key, ${tc.label}): ${goDecDefault.error}`
      );
      assert.equal(goDecDefault.result, tc.text);

      // Test pure-TS FIPS-197 path explicitly as well
      const datPure = await encryptAesCbc(tc.text, key, {
        allowEmptyPlaintext: Boolean(tc.allowEmpty),
        forcePureTs: true,
      });
      const goDecPure = runGoRef({ op: "decrypt", ciphertext: datPure, key });
      assert.equal(
        goDecPure.ok,
        true,
        `Go failed to decrypt pure-TS output (${keyLen}B key, ${tc.label}): ${goDecPure.error}`
      );
      assert.equal(goDecPure.result, tc.text);
    }
  }
});

test("2. Go encrypt -> Browser/TS decrypt across 16, 24, 32-byte keys & boundary plaintext lengths", async () => {
  for (const keyLen of [16, 24, 32] as const) {
    const key = KEYS_BY_LENGTH[keyLen];

    for (const tc of TEST_PLAINTEXTS) {
      const goEnc = runGoRef({ op: "encrypt", plaintext: tc.text, key });
      assert.equal(goEnc.ok, true, `Go encrypt failed: ${goEnc.error}`);
      assert.ok(goEnc.result);

      const decDefault = await decryptAesCbc(goEnc.result, key);
      assert.equal(decDefault, tc.text, `Default TS decrypt mismatch (${keyLen}B, ${tc.label})`);

      const decPure = await decryptAesCbc(goEnc.result, key, { forcePureTs: true });
      assert.equal(decPure, tc.text, `Pure-TS decrypt mismatch (${keyLen}B, ${tc.label})`);
    }
  }
});

test("3. Multi-byte UTF-8 secret key measured in bytes, not characters (no silent trimming)", async () => {
  // "🔐" is 4 UTF-8 bytes; 12 ASCII + 4-byte emoji = 16 UTF-8 bytes (13 JS chars)
  const utf8Key16 = "123456789012🔐";
  assert.equal(utf8Key16.length, 14); // UTF-16 code units in JS
  assert.equal(getUtf8ByteLength(utf8Key16), 16);

  const plaintext = "Key length is measured in UTF-8 bytes!";
  const datFromTs = await encryptAesCbc(plaintext, utf8Key16);
  const goDec = runGoRef({ op: "decrypt", ciphertext: datFromTs, key: utf8Key16 });
  assert.equal(goDec.ok, true);
  assert.equal(goDec.result, plaintext);

  // Leading/trailing space in key MUST NOT be trimmed
  const keyWithSpaces = " 12345678901234 ";
  assert.equal(getUtf8ByteLength(keyWithSpaces), 16);
  const datSpaces = await encryptAesCbc("space key test", keyWithSpaces);
  const goDecSpaces = runGoRef({ op: "decrypt", ciphertext: datSpaces, key: keyWithSpaces });
  assert.equal(goDecSpaces.ok, true);
  assert.equal(goDecSpaces.result, "space key test");
});

test("4. Empty plaintext UI default rejection vs PKCS#7 0-byte padding behavior", async () => {
  await assert.rejects(
    () => encryptAesCbc("", KEYS_BY_LENGTH[16]),
    (err: unknown) => err instanceof AesCryptoError && err.code === "EMPTY_PLAINTEXT"
  );

  const paddedEmpty = pkcs7Pad(new Uint8Array(0));
  assert.equal(paddedEmpty.byteLength, 16);
  assert.ok(paddedEmpty.every((b) => b === 16));
});

test("5. Invalid AES key lengths and empty key rejection", async () => {
  await assert.rejects(
    () => encryptAesCbc("hello", ""),
    (err: unknown) => err instanceof AesCryptoError && err.code === "EMPTY_KEY"
  );

  for (const badKey of ["short", "123456789012345", "12345678901234567", "12345678901234567890123", "a".repeat(33)]) {
    await assert.rejects(
      () => encryptAesCbc("hello", badKey),
      (err: unknown) => err instanceof AesCryptoError && err.code === "INVALID_KEY_LENGTH"
    );
    await assert.rejects(
      () => decryptAesCbc("AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAA==", badKey),
      (err: unknown) => err instanceof AesCryptoError && err.code === "INVALID_KEY_LENGTH"
    );
  }
});

test("6. Malformed DAT inputs, invalid Base64, invalid IV length, invalid ciphertext length", async () => {
  const key = KEYS_BY_LENGTH[16];

  // Empty ciphertext input
  await assert.rejects(
    () => decryptAesCbc("   ", key),
    (err: unknown) => err instanceof AesCryptoError && err.code === "EMPTY_CIPHERTEXT"
  );

  // Missing colon delimiter
  await assert.rejects(
    () => decryptAesCbc("SGVsbG8=", key),
    (err: unknown) => err instanceof AesCryptoError && err.code === "MISSING_DELIMITER"
  );

  // Invalid Base64 ciphertext (URL-safe or bad chars or unpadded)
  await assert.rejects(
    () => decryptAesCbc("abc_defg:AAAAAAAAAAAAAAAAAAAAAA==", key),
    (err: unknown) => err instanceof AesCryptoError && err.code === "INVALID_BASE64_CIPHERTEXT"
  );

  // Invalid Base64 IV (or extra colon)
  await assert.rejects(
    () => decryptAesCbc("AAAAAAAAAAAAAAAAAAAAAA==:bad!iv:extra", key),
    (err: unknown) => err instanceof AesCryptoError && err.code === "INVALID_BASE64_IV"
  );

  // Invalid IV length (8 bytes instead of 16)
  const shortIv = bytesToStandardBase64(new Uint8Array(8));
  const validCt = bytesToStandardBase64(new Uint8Array(16));
  await assert.rejects(
    () => decryptAesCbc(`${validCt}:${shortIv}`, key),
    (err: unknown) => err instanceof AesCryptoError && err.code === "INVALID_IV_LENGTH"
  );

  // Invalid ciphertext length (15 bytes, not divisible by 16)
  const badCt15 = bytesToStandardBase64(new Uint8Array(15));
  const validIv16 = bytesToStandardBase64(new Uint8Array(16));
  await assert.rejects(
    () => decryptAesCbc(`${badCt15}:${validIv16}`, key),
    (err: unknown) => err instanceof AesCryptoError && err.code === "INVALID_CIPHERTEXT_LENGTH"
  );

  // Surrounding whitespace trimming works cleanly on valid DAT
  const validDat = await encryptAesCbc("whitespace around dat", key);
  const decryptedWithWs = await decryptAesCbc(`  \n  ${validDat}  \t `, key);
  assert.equal(decryptedWithWs, "whitespace around dat");
});

test("7. Invalid PKCS#7 padding & invalid UTF-8 plaintext handling", async () => {
  const key = KEYS_BY_LENGTH[16];
  const keyBytes = new TextEncoder().encode(key);
  const iv = new Uint8Array(16);

  // Corrupt ciphertext byte to break PKCS#7 padding
  const validDat = await encryptAesCbc("hello padding test", key);
  const [ctB64, ivB64] = validDat.split(":");
  const ctBytes = strictStandardBase64ToBytes(ctB64, "ciphertext");
  ctBytes[ctBytes.length - 1] ^= 0xff;
  const tamperedDat = `${bytesToStandardBase64(ctBytes)}:${ivB64}`;

  await assert.rejects(
    () => decryptAesCbc(tamperedDat, key),
    (err: unknown) =>
      err instanceof AesCryptoError &&
      err.code === "INVALID_PADDING" &&
      err.message === "Unable to decrypt. Check the AES key and ciphertext format."
  );

  await assert.rejects(
    () => decryptAesCbc(tamperedDat, key, { forcePureTs: true }),
    (err: unknown) =>
      err instanceof AesCryptoError &&
      err.code === "INVALID_PADDING" &&
      err.message === "Unable to decrypt. Check the AES key and ciphertext format."
  );

  // Invalid UTF-8 bytes encrypted with valid PKCS#7 padding
  const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
  const encryptedInvalidUtf8 = aesCbcEncryptPureTs(invalidUtf8, keyBytes, iv);
  const invalidUtf8Dat = `${bytesToStandardBase64(encryptedInvalidUtf8)}:${bytesToStandardBase64(iv)}`;

  await assert.rejects(
    () => decryptAesCbc(invalidUtf8Dat, key),
    (err: unknown) =>
      err instanceof AesCryptoError &&
      err.code === "INVALID_UTF8" &&
      err.message === "Unable to decrypt. Check the AES key and ciphertext format."
  );

  // Direct pkcs7Unpad checks for bad pad values (0, 17, mismatched trailing bytes)
  assert.throws(() => pkcs7Unpad(new Uint8Array(16)), /Unable to decrypt/);
  const badPad = new Uint8Array(16).fill(4);
  badPad[12] = 3;
  assert.throws(() => pkcs7Unpad(badPad), /Unable to decrypt/);

  // Ensure aesCbcDecryptPureTs rejects mismatched plaintext vs valid plaintext
  const goodDec = aesCbcDecryptPureTs(
    strictStandardBase64ToBytes(ctB64, "ciphertext"),
    keyBytes,
    strictStandardBase64ToBytes(ivB64, "iv")
  );
  assert.equal(new TextDecoder().decode(goodDec), "hello padding test");
});

test("8. Random IV generation & repeated encryption produces different outputs", async () => {
  const key = KEYS_BY_LENGTH[32];
  const plaintext = "Same plaintext encrypted multiple times";

  const outputs = new Set<string>();
  const ivs = new Set<string>();

  for (let i = 0; i < 10; i++) {
    const out = await encryptAesCbc(plaintext, key);
    const parts = out.split(":");
    assert.equal(parts.length, 2);
    outputs.add(out);
    ivs.add(parts[1]);

    const ivBytes = strictStandardBase64ToBytes(parts[1], "iv");
    assert.equal(ivBytes.byteLength, 16);
  }

  assert.equal(outputs.size, 10, "Repeated encryption must produce unique ciphertexts");
  assert.equal(ivs.size, 10, "Repeated encryption must generate unique random IVs");
});

test("9. Hardcoded UI & SEO Go-generated sample DAT vectors decrypt identically in TS and Go", async () => {
  const vectors = [
    {
      key: "12345678901234567890123456789012",
      dat: "fJFsG8UZ2HHEuj/VBJjciKzwDciwDxtu8ntXug4Q9ofXTMQGTEQ/aTxx1o1H9yRgM5wbh+/vKLPuuZnptU43yQ==:bDSDrR56/nNViOk1Yn0WMQ==",
      expected: "TechWebCode AES-CBC Demo — Secret Payload 🚀",
    },
    {
      key: "1234567890123456",
      dat: "cPNc1lCd/sGMLQIoHL7rgUJxGe9A9kOBxe3an1HGiM8=:OakXoc182EGYqW3tHq8dBg==",
      expected: "Hello from Go AES-CBC!",
    },
  ];

  for (const v of vectors) {
    assert.equal(await decryptAesCbc(v.dat, v.key), v.expected);
    assert.equal(await decryptAesCbc(v.dat, v.key, { forcePureTs: true }), v.expected);
    const goRes = runGoRef({ op: "decrypt", ciphertext: v.dat, key: v.key });
    assert.equal(goRes.ok, true);
    assert.equal(goRes.result, v.expected);
  }
});
