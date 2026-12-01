/**
 * AES-CBC Encrypt & Decrypt Utility
 *
 * Strictly implements:
 * - AES-CBC (128, 192, 256-bit keys: 16, 24, or 32 UTF-8 bytes)
 * - PKCS#7 padding (16-byte block size)
 * - Cryptographically secure 16-byte random IV per encryption
 * - Standard RFC 4648 Base64 encoding/decoding
 * - DAT format: base64(ciphertext):base64(iv)
 *
 * Uses the browser Web Crypto API (SubtleCrypto) for 16-byte and 32-byte keys,
 * and a FIPS-197-compliant pure TypeScript AES-CBC fallback for 24-byte (AES-192)
 * keys (which Chromium Web Crypto does not support) or environments without SubtleCrypto.
 */

export type AesKeyBits = 128 | 192 | 256;

export type AesErrorCode =
  | "EMPTY_KEY"
  | "INVALID_KEY_LENGTH"
  | "EMPTY_PLAINTEXT"
  | "EMPTY_CIPHERTEXT"
  | "MISSING_DELIMITER"
  | "INVALID_BASE64_CIPHERTEXT"
  | "INVALID_BASE64_IV"
  | "EMPTY_CIPHERTEXT_BYTES"
  | "INVALID_IV_LENGTH"
  | "INVALID_CIPHERTEXT_LENGTH"
  | "INVALID_PADDING"
  | "INVALID_UTF8"
  | "DECRYPTION_FAILED"
  | "CRYPTO_UNAVAILABLE";

export class AesCryptoError extends Error {
  public readonly code: AesErrorCode;
  public readonly field: "key" | "input" | "general";

  constructor(code: AesErrorCode, message: string, field: "key" | "input" | "general" = "general") {
    super(message);
    this.name = "AesCryptoError";
    this.code = code;
    this.field = field;
  }
}

export const AES_BLOCK_SIZE = 16;
export const VALID_KEY_BYTE_LENGTHS = [16, 24, 32] as const;

const GENERIC_DECRYPT_FAILURE_MESSAGE = "Unable to decrypt. Check the AES key and ciphertext format.";

const textEncoder = new TextEncoder();
const textDecoderFatal = new TextDecoder("utf-8", { fatal: true });

// Standard Base64 strict validation:
// - Optional, multiple of 4 length
// - Standard alphabet [A-Za-z0-9+/] only (no whitespace, no URL-safe -/_)
// - Proper padding (= or == only at the end)
const STRICT_STANDARD_BASE64_REGEX =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})?$/;

/**
 * Returns the exact UTF-8 byte length of a string without altering or trimming it.
 */
export function getUtf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

/**
 * Maps key byte length (16, 24, 32) to AES bit strength label.
 */
export function getAesKeyBits(byteLength: number): AesKeyBits | null {
  if (byteLength === 16) return 128;
  if (byteLength === 24) return 192;
  if (byteLength === 32) return 256;
  return null;
}

/**
 * Validates the AES key without trimming or modifying it.
 */
export function validateAesKey(key: string): {
  keyBytes: Uint8Array;
  bits: AesKeyBits;
} {
  if (key.length === 0) {
    throw new AesCryptoError(
      "EMPTY_KEY",
      "AES secret key is required. Enter a key of 16, 24, or 32 UTF-8 bytes.",
      "key"
    );
  }

  const keyBytes = textEncoder.encode(key);
  const bits = getAesKeyBits(keyBytes.byteLength);

  if (!bits) {
    throw new AesCryptoError(
      "INVALID_KEY_LENGTH",
      `Invalid AES key length: got ${keyBytes.byteLength} UTF-8 bytes. Key must be exactly 16, 24, or 32 bytes.`,
      "key"
    );
  }

  return { keyBytes, bits };
}

/**
 * Generates a cryptographically secure random 16-byte IV.
 */
export function generateRandomIv(): Uint8Array {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new AesCryptoError(
      "CRYPTO_UNAVAILABLE",
      "Cryptographically secure random generator is not available in this browser.",
      "general"
    );
  }
  const iv = new Uint8Array(AES_BLOCK_SIZE);
  cryptoObj.getRandomValues(iv);
  return iv;
}

/**
 * Encodes bytes into standard RFC 4648 Base64 (with '+' and '/' and '=' padding).
 */
export function bytesToStandardBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const CHUNK_SIZE = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.byteLength));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/**
 * Strictly decodes standard RFC 4648 Base64 into bytes.
 * Rejects URL-safe Base64, embedded whitespace, and malformed padding.
 */
export function strictStandardBase64ToBytes(
  b64: string,
  part: "ciphertext" | "iv"
): Uint8Array {
  const errCode: AesErrorCode =
    part === "ciphertext" ? "INVALID_BASE64_CIPHERTEXT" : "INVALID_BASE64_IV";
  const errMsg =
    part === "ciphertext"
      ? "Invalid Base64 encoding in ciphertext. Only standard Base64 (A-Z, a-z, 0-9, +, /, =) is supported."
      : "Invalid Base64 encoding in IV. Only standard Base64 (A-Z, a-z, 0-9, +, /, =) is supported.";

  if (b64.length === 0 || b64.length % 4 !== 0 || !STRICT_STANDARD_BASE64_REGEX.test(b64)) {
    throw new AesCryptoError(errCode, errMsg, "input");
  }

  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    throw new AesCryptoError(errCode, errMsg, "input");
  }
}

/**
 * Applies PKCS#7 padding with a 16-byte block size.
 * If input length is already a multiple of 16, appends a full 16-byte block of 0x10.
 */
export function pkcs7Pad(data: Uint8Array, blockSize: number = AES_BLOCK_SIZE): Uint8Array {
  const padLen = blockSize - (data.byteLength % blockSize);
  const padded = new Uint8Array(data.byteLength + padLen);
  padded.set(data, 0);
  padded.fill(padLen, data.byteLength);
  return padded;
}

/**
 * Validates and removes PKCS#7 padding with a 16-byte block size.
 */
export function pkcs7Unpad(data: Uint8Array, blockSize: number = AES_BLOCK_SIZE): Uint8Array {
  if (data.byteLength === 0 || data.byteLength % blockSize !== 0) {
    throw new AesCryptoError("INVALID_PADDING", GENERIC_DECRYPT_FAILURE_MESSAGE, "general");
  }

  const padLen = data[data.byteLength - 1];
  let validMask = 0;

  if (padLen < 1 || padLen > blockSize || padLen > data.byteLength) {
    throw new AesCryptoError("INVALID_PADDING", GENERIC_DECRYPT_FAILURE_MESSAGE, "general");
  }

  const start = data.byteLength - padLen;
  for (let i = data.byteLength - blockSize; i < data.byteLength; i++) {
    if (i >= start) {
      validMask |= data[i] ^ padLen;
    }
  }

  if (validMask !== 0) {
    throw new AesCryptoError("INVALID_PADDING", GENERIC_DECRYPT_FAILURE_MESSAGE, "general");
  }

  return data.subarray(0, start);
}

// ============================================================================
// FIPS-197 Pure TypeScript AES-128 / AES-192 / AES-256 + CBC Implementation
// Used seamlessly when SubtleCrypto rejects 192-bit (24-byte) keys (Chromium)
// or when SubtleCrypto is unavailable.
// ============================================================================

// prettier-ignore
const SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

// prettier-ignore
const INV_SBOX = new Uint8Array([
  0x52, 0x09, 0x6a, 0xd5, 0x30, 0x36, 0xa5, 0x38, 0xbf, 0x40, 0xa3, 0x9e, 0x81, 0xf3, 0xd7, 0xfb,
  0x7c, 0xe3, 0x39, 0x82, 0x9b, 0x2f, 0xff, 0x87, 0x34, 0x8e, 0x43, 0x44, 0xc4, 0xde, 0xe9, 0xcb,
  0x54, 0x7b, 0x94, 0x32, 0xa6, 0xc2, 0x23, 0x3d, 0xee, 0x4c, 0x95, 0x0b, 0x42, 0xfa, 0xc3, 0x4e,
  0x08, 0x2e, 0xa1, 0x66, 0x28, 0xd9, 0x24, 0xb2, 0x76, 0x5b, 0xa2, 0x49, 0x6d, 0x8b, 0xd1, 0x25,
  0x72, 0xf8, 0xf6, 0x64, 0x86, 0x68, 0x98, 0x16, 0xd4, 0xa4, 0x5c, 0xcc, 0x5d, 0x65, 0xb6, 0x92,
  0x6c, 0x70, 0x48, 0x50, 0xfd, 0xed, 0xb9, 0xda, 0x5e, 0x15, 0x46, 0x57, 0xa7, 0x8d, 0x9d, 0x84,
  0x90, 0xd8, 0xab, 0x00, 0x8c, 0xbc, 0xd3, 0x0a, 0xf7, 0xe4, 0x58, 0x05, 0xb8, 0xb3, 0x45, 0x06,
  0xd0, 0x2c, 0x1e, 0x8f, 0xca, 0x3f, 0x0f, 0x02, 0xc1, 0xaf, 0xbd, 0x03, 0x01, 0x13, 0x8a, 0x6b,
  0x3a, 0x91, 0x11, 0x41, 0x4f, 0x67, 0xdc, 0xea, 0x97, 0xf2, 0xcf, 0xce, 0xf0, 0xb4, 0xe6, 0x73,
  0x96, 0xac, 0x74, 0x22, 0xe7, 0xad, 0x35, 0x85, 0xe2, 0xf9, 0x37, 0xe8, 0x1c, 0x75, 0xdf, 0x6e,
  0x47, 0xf1, 0x1a, 0x71, 0x1d, 0x29, 0xc5, 0x89, 0x6f, 0xb7, 0x62, 0x0e, 0xaa, 0x18, 0xbe, 0x1b,
  0xfc, 0x56, 0x3e, 0x4b, 0xc6, 0xd2, 0x79, 0x20, 0x9a, 0xdb, 0xc0, 0xfe, 0x78, 0xcd, 0x5a, 0xf4,
  0x1f, 0xdd, 0xa8, 0x33, 0x88, 0x07, 0xc7, 0x31, 0xb1, 0x12, 0x10, 0x59, 0x27, 0x80, 0xec, 0x5f,
  0x60, 0x51, 0x7f, 0xa9, 0x19, 0xb5, 0x4a, 0x0d, 0x2d, 0xe5, 0x7a, 0x9f, 0x93, 0xc9, 0x9c, 0xef,
  0xa0, 0xe0, 0x3b, 0x4d, 0xae, 0x2a, 0xf5, 0xb0, 0xc8, 0xeb, 0xbb, 0x3c, 0x83, 0x53, 0x99, 0x61,
  0x17, 0x2b, 0x04, 0x7e, 0xba, 0x77, 0xd6, 0x26, 0xe1, 0x69, 0x14, 0x63, 0x55, 0x21, 0x0c, 0x7d,
]);

const RCON = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);

function xtime(a: number): number {
  return ((a << 1) ^ ((a & 0x80) !== 0 ? 0x1b : 0)) & 0xff;
}

function gfMul(a: number, b: number): number {
  let res = 0;
  let aa = a;
  let bb = b;
  for (let i = 0; i < 8; i++) {
    if ((bb & 1) !== 0) res ^= aa;
    const hiBit = aa & 0x80;
    aa = (aa << 1) & 0xff;
    if (hiBit !== 0) aa ^= 0x1b;
    bb >>= 1;
  }
  return res;
}

function expandAesKey(key: Uint8Array): { roundKeys: Uint8Array; rounds: number } {
  const nk = key.byteLength / 4; // 4, 6, or 8
  const nr = nk + 6; // 10, 12, or 14
  const totalBytes = (nr + 1) * 16;
  const w = new Uint8Array(totalBytes);
  w.set(key, 0);

  let bytesGenerated = nk * 4;
  let rconIdx = 0;
  const temp = new Uint8Array(4);

  while (bytesGenerated < totalBytes) {
    temp[0] = w[bytesGenerated - 4];
    temp[1] = w[bytesGenerated - 3];
    temp[2] = w[bytesGenerated - 2];
    temp[3] = w[bytesGenerated - 1];

    const wordIdx = bytesGenerated / 4;
    if (wordIdx % nk === 0) {
      // RotWord + SubWord + Rcon
      const t0 = temp[0];
      temp[0] = SBOX[temp[1]] ^ RCON[rconIdx++];
      temp[1] = SBOX[temp[2]];
      temp[2] = SBOX[temp[3]];
      temp[3] = SBOX[t0];
    } else if (nk === 8 && wordIdx % nk === 4) {
      temp[0] = SBOX[temp[0]];
      temp[1] = SBOX[temp[1]];
      temp[2] = SBOX[temp[2]];
      temp[3] = SBOX[temp[3]];
    }

    const prevOffset = bytesGenerated - nk * 4;
    w[bytesGenerated] = w[prevOffset] ^ temp[0];
    w[bytesGenerated + 1] = w[prevOffset + 1] ^ temp[1];
    w[bytesGenerated + 2] = w[prevOffset + 2] ^ temp[2];
    w[bytesGenerated + 3] = w[prevOffset + 3] ^ temp[3];
    bytesGenerated += 4;
  }

  return { roundKeys: w, rounds: nr };
}

function addRoundKey(state: Uint8Array, roundKeys: Uint8Array, round: number): void {
  const offset = round * 16;
  for (let i = 0; i < 16; i++) {
    state[i] ^= roundKeys[offset + i];
  }
}

function aesEncryptBlock(
  input: Uint8Array,
  inputOffset: number,
  output: Uint8Array,
  outputOffset: number,
  roundKeys: Uint8Array,
  rounds: number
): void {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    s[i] = input[inputOffset + i];
  }

  addRoundKey(s, roundKeys, 0);

  for (let round = 1; round < rounds; round++) {
    // SubBytes
    for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];

    // ShiftRows (column-major)
    let t = s[1];
    s[1] = s[5];
    s[5] = s[9];
    s[9] = s[13];
    s[13] = t;

    t = s[2];
    s[2] = s[10];
    s[10] = t;
    t = s[6];
    s[6] = s[14];
    s[14] = t;

    t = s[15];
    s[15] = s[11];
    s[11] = s[7];
    s[7] = s[3];
    s[3] = t;

    // MixColumns
    for (let c = 0; c < 4; c++) {
      const i = c * 4;
      const a0 = s[i];
      const a1 = s[i + 1];
      const a2 = s[i + 2];
      const a3 = s[i + 3];
      const xorAll = a0 ^ a1 ^ a2 ^ a3;
      s[i] = a0 ^ xorAll ^ xtime(a0 ^ a1);
      s[i + 1] = a1 ^ xorAll ^ xtime(a1 ^ a2);
      s[i + 2] = a2 ^ xorAll ^ xtime(a2 ^ a3);
      s[i + 3] = a3 ^ xorAll ^ xtime(a3 ^ a0);
    }

    addRoundKey(s, roundKeys, round);
  }

  // Final Round (no MixColumns)
  for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];

  let t = s[1];
  s[1] = s[5];
  s[5] = s[9];
  s[9] = s[13];
  s[13] = t;

  t = s[2];
  s[2] = s[10];
  s[10] = t;
  t = s[6];
  s[6] = s[14];
  s[14] = t;

  t = s[15];
  s[15] = s[11];
  s[11] = s[7];
  s[7] = s[3];
  s[3] = t;

  addRoundKey(s, roundKeys, rounds);

  for (let i = 0; i < 16; i++) {
    output[outputOffset + i] = s[i];
  }
}

function aesDecryptBlock(
  input: Uint8Array,
  inputOffset: number,
  output: Uint8Array,
  outputOffset: number,
  roundKeys: Uint8Array,
  rounds: number
): void {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    s[i] = input[inputOffset + i];
  }

  addRoundKey(s, roundKeys, rounds);

  for (let round = rounds - 1; round >= 1; round--) {
    // InvShiftRows
    let t = s[13];
    s[13] = s[9];
    s[9] = s[5];
    s[5] = s[1];
    s[1] = t;

    t = s[2];
    s[2] = s[10];
    s[10] = t;
    t = s[6];
    s[6] = s[14];
    s[14] = t;

    t = s[3];
    s[3] = s[7];
    s[7] = s[11];
    s[11] = s[15];
    s[15] = t;

    // InvSubBytes
    for (let i = 0; i < 16; i++) s[i] = INV_SBOX[s[i]];

    addRoundKey(s, roundKeys, round);

    // InvMixColumns
    for (let c = 0; c < 4; c++) {
      const i = c * 4;
      const a0 = s[i];
      const a1 = s[i + 1];
      const a2 = s[i + 2];
      const a3 = s[i + 3];
      s[i] = gfMul(0x0e, a0) ^ gfMul(0x0b, a1) ^ gfMul(0x0d, a2) ^ gfMul(0x09, a3);
      s[i + 1] = gfMul(0x09, a0) ^ gfMul(0x0e, a1) ^ gfMul(0x0b, a2) ^ gfMul(0x0d, a3);
      s[i + 2] = gfMul(0x0d, a0) ^ gfMul(0x09, a1) ^ gfMul(0x0e, a2) ^ gfMul(0x0b, a3);
      s[i + 3] = gfMul(0x0b, a0) ^ gfMul(0x0d, a1) ^ gfMul(0x09, a2) ^ gfMul(0x0e, a3);
    }
  }

  // Final InvShiftRows + InvSubBytes + AddRoundKey(0)
  let t = s[13];
  s[13] = s[9];
  s[9] = s[5];
  s[5] = s[1];
  s[1] = t;

  t = s[2];
  s[2] = s[10];
  s[10] = t;
  t = s[6];
  s[6] = s[14];
  s[14] = t;

  t = s[3];
  s[3] = s[7];
  s[7] = s[11];
  s[11] = s[15];
  s[15] = t;

  for (let i = 0; i < 16; i++) s[i] = INV_SBOX[s[i]];
  addRoundKey(s, roundKeys, 0);

  for (let i = 0; i < 16; i++) {
    output[outputOffset + i] = s[i];
  }
}

export function aesCbcEncryptPureTs(
  plaintextBytes: Uint8Array,
  keyBytes: Uint8Array,
  iv: Uint8Array
): Uint8Array {
  const { roundKeys, rounds } = expandAesKey(keyBytes);
  const padded = pkcs7Pad(plaintextBytes, AES_BLOCK_SIZE);
  const ciphertext = new Uint8Array(padded.byteLength);
  const blockInput = new Uint8Array(AES_BLOCK_SIZE);
  let prev = iv;

  for (let offset = 0; offset < padded.byteLength; offset += AES_BLOCK_SIZE) {
    for (let i = 0; i < AES_BLOCK_SIZE; i++) {
      blockInput[i] = padded[offset + i] ^ prev[i];
    }
    aesEncryptBlock(blockInput, 0, ciphertext, offset, roundKeys, rounds);
    prev = ciphertext.subarray(offset, offset + AES_BLOCK_SIZE);
  }

  return ciphertext;
}

export function aesCbcDecryptPureTs(
  ciphertextBytes: Uint8Array,
  keyBytes: Uint8Array,
  iv: Uint8Array
): Uint8Array {
  if (ciphertextBytes.byteLength === 0 || ciphertextBytes.byteLength % AES_BLOCK_SIZE !== 0) {
    throw new AesCryptoError("INVALID_CIPHERTEXT_LENGTH", GENERIC_DECRYPT_FAILURE_MESSAGE, "input");
  }

  const { roundKeys, rounds } = expandAesKey(keyBytes);
  const paddedPlaintext = new Uint8Array(ciphertextBytes.byteLength);
  const decryptedBlock = new Uint8Array(AES_BLOCK_SIZE);
  let prev = iv;

  for (let offset = 0; offset < ciphertextBytes.byteLength; offset += AES_BLOCK_SIZE) {
    aesDecryptBlock(ciphertextBytes, offset, decryptedBlock, 0, roundKeys, rounds);
    for (let i = 0; i < AES_BLOCK_SIZE; i++) {
      paddedPlaintext[offset + i] = decryptedBlock[i] ^ prev[i];
    }
    prev = ciphertextBytes.subarray(offset, offset + AES_BLOCK_SIZE);
  }

  return pkcs7Unpad(paddedPlaintext, AES_BLOCK_SIZE);
}

function toArrayBufferViewSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

async function tryWebCryptoEncrypt(
  plaintextBytes: Uint8Array,
  keyBytes: Uint8Array,
  iv: Uint8Array
): Promise<Uint8Array | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;

  try {
    const cryptoKey = await subtle.importKey(
      "raw",
      toArrayBufferViewSource(keyBytes),
      { name: "AES-CBC" },
      false,
      ["encrypt"]
    );
    const cipherBuf = await subtle.encrypt(
      { name: "AES-CBC", iv: toArrayBufferViewSource(iv) },
      cryptoKey,
      toArrayBufferViewSource(plaintextBytes)
    );
    return new Uint8Array(cipherBuf);
  } catch (err: unknown) {
    // Chromium throws NotSupportedError for 192-bit (24-byte) AES keys
    if (err instanceof DOMException && err.name === "NotSupportedError") {
      return null;
    }
    if (err instanceof Error && /not supported|192/i.test(err.message)) {
      return null;
    }
    throw err;
  }
}

async function tryWebCryptoDecrypt(
  ciphertextBytes: Uint8Array,
  keyBytes: Uint8Array,
  iv: Uint8Array
): Promise<Uint8Array | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await subtle.importKey(
      "raw",
      toArrayBufferViewSource(keyBytes),
      { name: "AES-CBC" },
      false,
      ["decrypt"]
    );
  } catch (err: unknown) {
    // Chromium throws NotSupportedError for 192-bit (24-byte) AES keys
    if (err instanceof DOMException && err.name === "NotSupportedError") {
      return null;
    }
    if (err instanceof Error && /not supported|192/i.test(err.message)) {
      return null;
    }
    throw err;
  }

  try {
    const plainBuf = await subtle.decrypt(
      { name: "AES-CBC", iv: toArrayBufferViewSource(iv) },
      cryptoKey,
      toArrayBufferViewSource(ciphertextBytes)
    );
    return new Uint8Array(plainBuf);
  } catch {
    throw new AesCryptoError("INVALID_PADDING", GENERIC_DECRYPT_FAILURE_MESSAGE, "general");
  }
}

export interface EncryptOptions {
  /** Allow encrypting empty string "" (pads to one 16-byte PKCS#7 block). Default false for interactive UI. */
  allowEmptyPlaintext?: boolean;
  /** Optional explicit 16-byte IV (used only for deterministic test vectors). */
  ivOverride?: Uint8Array;
  /** Force pure-TS FIPS-197 implementation (used for dual-path testing). */
  forcePureTs?: boolean;
}

/**
 * Encrypts UTF-8 plaintext using AES-CBC with PKCS#7 padding and returns
 * standard Base64 ciphertext and IV in `base64(ciphertext):base64(iv)` format.
 */
export async function encryptAesCbc(
  plaintext: string,
  key: string,
  options: EncryptOptions = {}
): Promise<string> {
  const { allowEmptyPlaintext = false, ivOverride, forcePureTs = false } = options;

  if (!allowEmptyPlaintext && plaintext.length === 0) {
    throw new AesCryptoError(
      "EMPTY_PLAINTEXT",
      "Plaintext is required. Enter text to encrypt.",
      "input"
    );
  }

  const { keyBytes } = validateAesKey(key);
  const plaintextBytes = textEncoder.encode(plaintext);

  const iv = ivOverride ?? generateRandomIv();
  if (iv.byteLength !== AES_BLOCK_SIZE) {
    throw new AesCryptoError(
      "INVALID_IV_LENGTH",
      `IV must be exactly ${AES_BLOCK_SIZE} bytes.`,
      "general"
    );
  }

  let ciphertextBytes: Uint8Array | null = null;
  if (!forcePureTs) {
    ciphertextBytes = await tryWebCryptoEncrypt(plaintextBytes, keyBytes, iv);
  }
  if (!ciphertextBytes) {
    ciphertextBytes = aesCbcEncryptPureTs(plaintextBytes, keyBytes, iv);
  }

  return `${bytesToStandardBase64(ciphertextBytes)}:${bytesToStandardBase64(iv)}`;
}

export interface DecryptOptions {
  /** Force pure-TS FIPS-197 implementation (used for dual-path testing). */
  forcePureTs?: boolean;
}

/**
 * Decrypts a DAT-formatted `base64(ciphertext):base64(iv)` payload using AES-CBC
 * with PKCS#7 unpadding and strict UTF-8 decoding.
 */
export async function decryptAesCbc(
  datInput: string,
  key: string,
  options: DecryptOptions = {}
): Promise<string> {
  const { forcePureTs = false } = options;

  // 1. Trim surrounding whitespace from the input
  const trimmed = datInput.trim();
  if (trimmed.length === 0) {
    throw new AesCryptoError(
      "EMPTY_CIPHERTEXT",
      "Ciphertext is required. Enter ciphertext in base64(ciphertext):base64(iv) format.",
      "input"
    );
  }

  // 2. Split into exactly two logical parts using the first colon
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) {
    throw new AesCryptoError(
      "MISSING_DELIMITER",
      "Invalid ciphertext format: missing ':' delimiter. Expected base64(ciphertext):base64(iv).",
      "input"
    );
  }

  const ciphertextB64 = trimmed.slice(0, colonIdx);
  const ivB64 = trimmed.slice(colonIdx + 1);

  // 3. Decode the ciphertext from standard Base64
  if (ciphertextB64.length === 0) {
    throw new AesCryptoError(
      "EMPTY_CIPHERTEXT_BYTES",
      "Ciphertext cannot be empty before the ':' delimiter.",
      "input"
    );
  }
  const ciphertextBytes = strictStandardBase64ToBytes(ciphertextB64, "ciphertext");

  // 4. Decode the IV from standard Base64
  if (ivB64.length === 0) {
    throw new AesCryptoError(
      "INVALID_IV_LENGTH",
      "IV cannot be empty after the ':' delimiter. Expected a 16-byte Base64-encoded IV.",
      "input"
    );
  }
  const ivBytes = strictStandardBase64ToBytes(ivB64, "iv");

  // 5. Validate the AES key length
  const { keyBytes } = validateAesKey(key);

  // 6. Validate that the IV is exactly 16 bytes
  if (ivBytes.byteLength !== AES_BLOCK_SIZE) {
    throw new AesCryptoError(
      "INVALID_IV_LENGTH",
      `Invalid IV length: decoded IV must be exactly 16 bytes (got ${ivBytes.byteLength} bytes).`,
      "input"
    );
  }

  // 7. Validate that ciphertext is not empty
  if (ciphertextBytes.byteLength === 0) {
    throw new AesCryptoError(
      "EMPTY_CIPHERTEXT_BYTES",
      "Decoded ciphertext is empty.",
      "input"
    );
  }

  // 8. Validate that ciphertext length is a multiple of 16 bytes
  if (ciphertextBytes.byteLength % AES_BLOCK_SIZE !== 0) {
    throw new AesCryptoError(
      "INVALID_CIPHERTEXT_LENGTH",
      `Invalid ciphertext length: decoded ciphertext must be a multiple of 16 bytes (got ${ciphertextBytes.byteLength} bytes).`,
      "input"
    );
  }

  // 9 & 10. Decrypt using AES-CBC and validate/remove PKCS#7 padding
  let plaintextBytes: Uint8Array | null = null;
  if (!forcePureTs) {
    plaintextBytes = await tryWebCryptoDecrypt(ciphertextBytes, keyBytes, ivBytes);
  }
  if (!plaintextBytes) {
    plaintextBytes = aesCbcDecryptPureTs(ciphertextBytes, keyBytes, ivBytes);
  }

  // 11. Decode resulting plaintext strictly as UTF-8
  try {
    return textDecoderFatal.decode(plaintextBytes);
  } catch {
    throw new AesCryptoError("INVALID_UTF8", GENERIC_DECRYPT_FAILURE_MESSAGE, "general");
  }
}
