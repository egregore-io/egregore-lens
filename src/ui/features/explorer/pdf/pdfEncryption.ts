import {
  PDFArray,
  PDFBool,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFObjectCopier,
  PDFRawStream,
  PDFRef,
  PDFSecurity,
  PDFStream,
  PDFString,
  type EncryptionAlgorithm,
} from "@cantoo/pdf-lib";

type SupportedCfm = "AESV3" | "AESV2" | "V2" | "None";

export interface PreservedPdfEncryption {
  rawContext: PDFContext;
  encryptDict: PDFDict;
  fileIds: PDFArray;
  v: 1 | 2 | 4 | 5;
  r: number;
  keyBits: number;
  encryptionKey: Uint8Array;
  streamCfm: SupportedCfm;
  stringCfm: SupportedCfm;
  encryptMetadata: boolean;
}

const ZERO_IV = new Uint8Array(16);
const EMPTY_BYTES = new Uint8Array(0);
const PDF_PASSWORD_PADDING = new Uint8Array([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41,
  0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80,
  0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function encodeRevision6Password(password: string): Uint8Array {
  const encoded = new TextEncoder().encode(password);
  return encoded.subarray(0, Math.min(127, encoded.length));
}

function encodeLegacyPassword(password: string): Uint8Array {
  const out = new Uint8Array(password.length);
  for (let i = 0; i < password.length; i += 1) {
    out[i] = password.charCodeAt(i) & 0xff;
  }
  return out;
}

async function shaDigest(alg: "SHA-256" | "SHA-384" | "SHA-512", data: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto API is unavailable; cannot preserve PDF encryption.");
  }
  const digest = await subtle.digest(alg, toArrayBuffer(data));
  return new Uint8Array(digest);
}

async function aesCbcEncryptNoPad(keyBytes: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto API is unavailable; cannot preserve PDF encryption.");
  }
  const key = await subtle.importKey("raw", toArrayBuffer(keyBytes), { name: "AES-CBC" }, false, ["encrypt"]);
  const encrypted = new Uint8Array(
    await subtle.encrypt({ name: "AES-CBC", iv: toArrayBuffer(iv) }, key, toArrayBuffer(plaintext)),
  );
  // Plaintext is a multiple of 16 bytes; strip the trailing 16-byte PKCS#7 padding block.
  return encrypted.subarray(0, plaintext.length);
}

async function aes256CbcDecryptNoPad(keyBytes: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto API is unavailable; cannot preserve PDF encryption.");
  }
  const key = await subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    { name: "AES-CBC" },
    false,
    ["encrypt", "decrypt"],
  );
  // Synthesize a valid PKCS#7 padding block chained off the final ciphertext block so Web Crypto
  // AES-CBC decrypts the unpadded key wrap cleanly without padding errors.
  const lastBlock = ciphertext.subarray(ciphertext.length - 16);
  const padBlock = new Uint8Array(
    await subtle.encrypt({ name: "AES-CBC", iv: toArrayBuffer(lastBlock) }, key, new ArrayBuffer(0)),
  );
  const padded = concatBytes(ciphertext, padBlock);
  const plain = new Uint8Array(
    await subtle.decrypt({ name: "AES-CBC", iv: toArrayBuffer(iv) }, key, toArrayBuffer(padded)),
  );
  return plain.subarray(0, ciphertext.length);
}

/** ISO 32000-2 Algorithm 2.B (Revision 6 hardened password hash). */
async function pdf20Hash(password: Uint8Array, input: Uint8Array, userBytes: Uint8Array): Promise<Uint8Array> {
  let k = (await shaDigest("SHA-256", input)).subarray(0, 32);
  let e = new Uint8Array([0]);
  let i = 0;
  while (i < 64 || e[e.length - 1] > i - 32) {
    const combined = concatBytes(password, k, userBytes);
    const k1 = new Uint8Array(combined.length * 64);
    for (let j = 0, pos = 0; j < 64; j += 1, pos += combined.length) {
      k1.set(combined, pos);
    }
    e = await aesCbcEncryptNoPad(k.subarray(0, 16), k.subarray(16, 32), k1);
    let sum = 0;
    for (let idx = 0; idx < 16; idx += 1) sum += e[idx];
    const rem = sum % 3;
    const alg = rem === 0 ? "SHA-256" : rem === 1 ? "SHA-384" : "SHA-512";
    k = await shaDigest(alg, e);
    i += 1;
  }
  return k.subarray(0, 32);
}

/** Pure-TS MD5 for legacy PDF V=1/2/4 key recovery (ISO 32000-1 §7.6.3.3). */
const MD5_S = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);
const MD5_K = new Int32Array([
  -680876936, -389564586, 606105819, -1044525330, -176418897, 1200080426,
  -1473231341, -45705983, 1770035416, -1958414417, -42063, -1990404162,
  1804603682, -40341101, -1502002290, 1236535329, -165796510, -1069501632,
  643717713, -373897302, -701558691, 38016083, -660478335, -405537848,
  568446438, -1019803690, -187363961, 1163531501, -1444681467, -51403784,
  1735328473, -1926607734, -378558, -2022574463, 1839030562, -35309556,
  -1530992060, 1272893353, -155497632, -1094730640, 681279174, -358537222,
  -722521979, 76029189, -640364487, -421815835, 530742520, -995338651,
  -198630844, 1126891415, -1416354905, -57434055, 1700485571, -1894986606,
  -1051523, -2054922799, 1873313359, -30611744, -1560198380, 1309151649,
  -145523070, -1120210379, 718787259, -343485551,
]);

function md5(data: Uint8Array): Uint8Array {
  let h0 = 1732584193;
  let h1 = -271733879;
  let h2 = -1732584194;
  let h3 = 271733878;
  const len = data.length;
  const paddedLen = (len + 72) & ~63;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;
  const bitPos = paddedLen - 8;
  padded[bitPos] = (len << 3) & 0xff;
  padded[bitPos + 1] = (len >> 5) & 0xff;
  padded[bitPos + 2] = (len >> 13) & 0xff;
  padded[bitPos + 3] = (len >> 21) & 0xff;
  padded[bitPos + 4] = (len >>> 29) & 0xff;

  const w = new Int32Array(16);
  for (let i = 0; i < paddedLen; ) {
    for (let j = 0; j < 16; j += 1, i += 4) {
      w[j] = padded[i] | (padded[i + 1] << 8) | (padded[i + 2] << 16) | (padded[i + 3] << 24);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    for (let j = 0; j < 64; j += 1) {
      let f: number;
      let g: number;
      if (j < 16) {
        f = (b & c) | (~b & d);
        g = j;
      } else if (j < 32) {
        f = (d & b) | (~d & c);
        g = (5 * j + 1) & 15;
      } else if (j < 48) {
        f = b ^ c ^ d;
        g = (3 * j + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * j) & 15;
      }
      const tmp = d;
      const rotArg = (a + f + MD5_K[j] + w[g]) | 0;
      const r = MD5_S[j];
      d = c;
      c = b;
      b = (b + ((rotArg << r) | (rotArg >>> (32 - r)))) | 0;
      a = tmp;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
  }
  const out = new Uint8Array(16);
  const hs = [h0, h1, h2, h3];
  for (let i = 0; i < 4; i += 1) {
    out[i * 4] = hs[i] & 0xff;
    out[i * 4 + 1] = (hs[i] >> 8) & 0xff;
    out[i * 4 + 2] = (hs[i] >> 16) & 0xff;
    out[i * 4 + 3] = (hs[i] >>> 24) & 0xff;
  }
  return out;
}

function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  for (let i = 0, j = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = new Uint8Array(data.length);
  for (let i = 0, a = 0, b = 0; i < data.length; i += 1) {
    a = (a + 1) & 0xff;
    b = (b + s[a]) & 0xff;
    const tmp = s[a];
    s[a] = s[b];
    s[b] = tmp;
    out[i] = data[i] ^ s[(s[a] + s[b]) & 0xff];
  }
  return out;
}

function padLegacyPassword(passwordBytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);
  const n = Math.min(32, passwordBytes.length);
  out.set(passwordBytes.subarray(0, n), 0);
  if (n < 32) {
    out.set(PDF_PASSWORD_PADDING.subarray(0, 32 - n), n);
  }
  return out;
}

function recoverLegacyKeyWithUserPassword(
  fileId: Uint8Array,
  passwordBytes: Uint8Array,
  ownerPassword: Uint8Array,
  userPassword: Uint8Array,
  flags: number,
  revision: number,
  keyBits: number,
  encryptMetadata: boolean,
): Uint8Array | null {
  const padded = padLegacyPassword(passwordBytes);
  const pBytes = new Uint8Array([
    flags & 0xff,
    (flags >> 8) & 0xff,
    (flags >> 16) & 0xff,
    (flags >>> 24) & 0xff,
  ]);
  const parts = [padded, ownerPassword, pBytes, fileId];
  if (revision >= 4 && !encryptMetadata) {
    parts.push(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
  }
  let hash = md5(concatBytes(...parts));
  const keyLen = keyBits >> 3;
  if (revision >= 3) {
    for (let j = 0; j < 50; j += 1) {
      hash = md5(hash.subarray(0, keyLen));
    }
  }
  const encryptionKey = hash.subarray(0, keyLen);
  if (revision >= 3) {
    let checkData = rc4(encryptionKey, md5(concatBytes(PDF_PASSWORD_PADDING, fileId)));
    const derived = new Uint8Array(keyLen);
    for (let j = 1; j <= 19; j += 1) {
      for (let k = 0; k < keyLen; k += 1) derived[k] = encryptionKey[k] ^ j;
      checkData = rc4(derived, checkData);
    }
    return bytesEqual(checkData, userPassword.subarray(0, 16)) ? encryptionKey : null;
  }
  const checkData = rc4(encryptionKey, PDF_PASSWORD_PADDING);
  return bytesEqual(checkData, userPassword.subarray(0, 32)) ? encryptionKey : null;
}

function decodeLegacyUserPasswordFromOwner(
  passwordBytes: Uint8Array,
  ownerPassword: Uint8Array,
  revision: number,
  keyBits: number,
): Uint8Array {
  let hash = md5(padLegacyPassword(passwordBytes));
  const keyLen = keyBits >> 3;
  if (revision >= 3) {
    for (let j = 0; j < 50; j += 1) {
      hash = md5(hash);
    }
    let decoded = ownerPassword;
    const derived = new Uint8Array(keyLen);
    for (let j = 19; j >= 0; j -= 1) {
      for (let k = 0; k < keyLen; k += 1) derived[k] = hash[k] ^ j;
      decoded = rc4(derived, decoded);
    }
    return decoded;
  }
  return rc4(hash.subarray(0, keyLen), ownerPassword);
}

function readBytesFromPdfString(obj: PDFObject | undefined): Uint8Array | null {
  if (obj instanceof PDFHexString || obj instanceof PDFString) {
    return obj.asBytes();
  }
  return null;
}

function resolveCryptFilterMethod(dict: PDFDict, filterNameObj: PDFObject | undefined): SupportedCfm | null {
  if (!filterNameObj) return "None";
  if (!(filterNameObj instanceof PDFName)) return null;
  const name = filterNameObj.asString();
  if (name === "/Identity") return "None";
  const cf = dict.lookupMaybe(PDFName.of("CF"), PDFDict);
  if (!cf) return null;
  const filterDict = cf.lookupMaybe(filterNameObj, PDFDict);
  if (!filterDict) return null;
  const cfm = filterDict.lookupMaybe(PDFName.of("CFM"), PDFName);
  if (!cfm) return "None";
  const cfmStr = cfm.asString();
  if (cfmStr === "/None") return "None";
  if (cfmStr === "/V2") return "V2";
  if (cfmStr === "/AESV2") return "AESV2";
  if (cfmStr === "/AESV3") return "AESV3";
  return null;
}

async function recoverStandardEncryptionKey(
  encryptDict: PDFDict,
  fileId: Uint8Array,
  v: 1 | 2 | 4 | 5,
  r: number,
  keyBits: number,
  encryptMetadata: boolean,
  password: string,
): Promise<Uint8Array | null> {
  const oBytes = readBytesFromPdfString(encryptDict.lookup(PDFName.of("O")));
  const uBytes = readBytesFromPdfString(encryptDict.lookup(PDFName.of("U")));
  const pNum = encryptDict.lookupMaybe(PDFName.of("P"), PDFNumber)?.asNumber();
  if (!oBytes || !uBytes || pNum === undefined) return null;

  if (v === 5) {
    if (oBytes.length < 48 || uBytes.length < 48) return null;
    const oeBytes = readBytesFromPdfString(encryptDict.lookup(PDFName.of("OE")));
    const ueBytes = readBytesFromPdfString(encryptDict.lookup(PDFName.of("UE")));
    if (!oeBytes || !ueBytes || oeBytes.length < 32 || ueBytes.length < 32) return null;
    const pwBytes = encodeRevision6Password(password);
    const uHash = uBytes.subarray(0, 32);
    const uValSalt = uBytes.subarray(32, 40);
    const uKeySalt = uBytes.subarray(40, 48);
    const uPrefix = uBytes.subarray(0, 48);
    const oHash = oBytes.subarray(0, 32);
    const oValSalt = oBytes.subarray(32, 40);
    const oKeySalt = oBytes.subarray(40, 48);

    const hashFn =
      r === 6
        ? (input: Uint8Array, userSlice: Uint8Array) => pdf20Hash(pwBytes, input, userSlice)
        : (input: Uint8Array) => shaDigest("SHA-256", input);

    // Check user password
    const userCheck = await hashFn(concatBytes(pwBytes, uValSalt), EMPTY_BYTES);
    if (bytesEqual(userCheck, uHash)) {
      const wrapKey = await hashFn(concatBytes(pwBytes, uKeySalt), EMPTY_BYTES);
      return aes256CbcDecryptNoPad(wrapKey, ZERO_IV, ueBytes.subarray(0, 32));
    }
    // Check owner password
    if (pwBytes.length > 0) {
      const ownerCheck = await hashFn(concatBytes(pwBytes, oValSalt, uPrefix), uPrefix);
      if (bytesEqual(ownerCheck, oHash)) {
        const wrapKey = await hashFn(concatBytes(pwBytes, oKeySalt, uPrefix), uPrefix);
        return aes256CbcDecryptNoPad(wrapKey, ZERO_IV, oeBytes.subarray(0, 32));
      }
    }
    return null;
  }

  // V = 1, 2, 4 (R = 2, 3, 4)
  const ownerSlice = oBytes.subarray(0, 32);
  const userSlice = uBytes.subarray(0, 32);
  const pwBytes = encodeLegacyPassword(password);
  const byUser = recoverLegacyKeyWithUserPassword(
    fileId,
    pwBytes,
    ownerSlice,
    userSlice,
    pNum,
    r,
    keyBits,
    encryptMetadata,
  );
  if (byUser) return byUser;
  if (pwBytes.length > 0) {
    const decodedUser = decodeLegacyUserPasswordFromOwner(pwBytes, ownerSlice, r, keyBits);
    return recoverLegacyKeyWithUserPassword(
      fileId,
      decodedUser,
      ownerSlice,
      userSlice,
      pNum,
      r,
      keyBits,
      encryptMetadata,
    );
  }
  return null;
}

/**
 * Load a PDF document for editing, preserving its exact encryption metadata and recovered
 * file encryption key when the input is encrypted. Refuses fail-closed if the input is
 * encrypted with an unsupported handler or invalid/missing password so an unprotected copy
 * is never silently written.
 */
export async function loadPdfForEditWithEncryptionPreservation(
  baseBytes: Uint8Array,
  password?: string,
): Promise<{ doc: PDFDocument; encryption: PreservedPdfEncryption | null }> {
  const rawDoc = await PDFDocument.load(baseBytes, { ignoreEncryption: true });
  if (!rawDoc.isEncrypted) {
    return { doc: rawDoc, encryption: null };
  }

  const encryptRef = rawDoc.context.trailerInfo.Encrypt;
  const encryptDict = rawDoc.context.lookupMaybe(encryptRef, PDFDict);
  const fileIds = rawDoc.context.lookupMaybe(rawDoc.context.trailerInfo.ID, PDFArray);
  const id0 = fileIds && fileIds.size() > 0 ? readBytesFromPdfString(fileIds.get(0)) : null;
  if (!encryptDict || !fileIds || !id0) {
    throw new Error("Cannot preserve PDF password protection: missing encryption dictionary or document ID.");
  }

  const filter = encryptDict.lookupMaybe(PDFName.of("Filter"), PDFName)?.asString();
  if (filter !== "/Standard") {
    throw new Error(`Unsupported PDF encryption handler (${filter ?? "unknown"}); refusing to save an unprotected copy.`);
  }

  const vRaw = encryptDict.lookupMaybe(PDFName.of("V"), PDFNumber)?.asNumber();
  const rRaw = encryptDict.lookupMaybe(PDFName.of("R"), PDFNumber)?.asNumber();
  if (vRaw !== 1 && vRaw !== 2 && vRaw !== 4 && vRaw !== 5) {
    throw new Error(`Unsupported PDF encryption version (V=${String(vRaw)}); refusing to save an unprotected copy.`);
  }
  if (rRaw === undefined || (vRaw === 5 && rRaw !== 5 && rRaw !== 6)) {
    throw new Error(`Unsupported PDF encryption revision (R=${String(rRaw)}); refusing to save an unprotected copy.`);
  }

  const defaultKeyBits = vRaw === 1 ? 40 : vRaw === 5 ? 256 : 128;
  const keyBits = encryptDict.lookupMaybe(PDFName.of("Length"), PDFNumber)?.asNumber() ?? defaultKeyBits;
  if (keyBits < 40 || keyBits % 8 !== 0) {
    throw new Error(`Unsupported PDF encryption key length (${keyBits}); refusing to save an unprotected copy.`);
  }

  let streamCfm: SupportedCfm;
  let stringCfm: SupportedCfm;
  if (vRaw === 4 || vRaw === 5) {
    const resolvedStm = resolveCryptFilterMethod(encryptDict, encryptDict.lookup(PDFName.of("StmF")));
    const resolvedStr = resolveCryptFilterMethod(encryptDict, encryptDict.lookup(PDFName.of("StrF")));
    if (!resolvedStm || !resolvedStr) {
      throw new Error("Unsupported PDF crypt filter; refusing to save an unprotected copy.");
    }
    streamCfm = resolvedStm;
    stringCfm = resolvedStr;
  } else {
    streamCfm = "V2";
    stringCfm = "V2";
  }

  const encryptMetadataObj = encryptDict.lookupMaybe(PDFName.of("EncryptMetadata"), PDFBool);
  const encryptMetadata = (vRaw === 4 || vRaw === 5) ? (encryptMetadataObj?.asBoolean() !== false) : true;

  const effectivePassword = password ?? "";
  const encryptionKey = await recoverStandardEncryptionKey(
    encryptDict,
    id0,
    vRaw,
    rRaw,
    keyBits,
    encryptMetadata,
    effectivePassword,
  );
  if (!encryptionKey) {
    throw new Error(
      password !== undefined
        ? "Incorrect password for encrypted PDF; refusing to save."
        : "This PDF is password-protected; unlock it with the password before saving.",
    );
  }

  const decryptedDoc = await PDFDocument.load(baseBytes, { password: effectivePassword });
  // @cantoo/pdf-lib's PDFObjectParser decrypts all streams unconditionally, even when
  // /EncryptMetadata is false (ISO 32000-1 §7.6.1). Restore clear metadata streams verbatim
  // from the unencrypted raw parse so XMP XML is not corrupted on load.
  if (!encryptMetadata) {
    const clearMetaRefs = new Set<PDFRef>(collectClearMetadataStreamRefs(rawDoc.context).refs);
    for (const ref of collectClearMetadataStreamRefs(decryptedDoc.context).refs) {
      clearMetaRefs.add(ref);
    }
    if (clearMetaRefs.size > 0) {
      for (const ref of clearMetaRefs) {
        const rawObj = rawDoc.context.lookup(ref);
        if (!(rawObj instanceof PDFStream)) continue;
        const decObj = decryptedDoc.context.lookup(ref);
        if (decObj instanceof PDFStream) {
          // Preserve decrypted dictionary & indirect reference identities (e.g. /DecodeParms
          // decoded from an encrypted ObjStm); restore only the clear stream payload.
          decryptedDoc.context.assign(ref, PDFRawStream.of(decObj.dict, rawObj.getContents().slice()));
        } else {
          const restoredDict = cloneClearMetadataDict(rawObj.dict, decryptedDoc.context);
          decryptedDoc.context.assign(ref, PDFRawStream.of(restoredDict, rawObj.getContents().slice()));
        }
      }
    }
  }
  return {
    doc: decryptedDoc,
    encryption: {
      rawContext: rawDoc.context,
      encryptDict,
      fileIds,
      v: vRaw,
      r: rRaw,
      keyBits,
      encryptionKey,
      streamCfm,
      stringCfm,
      encryptMetadata,
    },
  };
}

function buildSecurityForCfm(
  context: PDFContext,
  cfm: SupportedCfm,
  keyBits: number,
  encryptionKey: Uint8Array,
): PDFSecurity | null {
  if (cfm === "None") return null;
  let algorithm: EncryptionAlgorithm;
  let allowWeakCryptography = false;
  if (cfm === "AESV3") {
    algorithm = "AES-256";
  } else if (cfm === "AESV2") {
    algorithm = "AES-128";
  } else {
    algorithm = keyBits <= 40 ? "RC4-40" : "RC4-128";
    allowWeakCryptography = true;
  }
  const security = PDFSecurity.create(context, {
    ownerPassword: "_",
    algorithm,
    allowWeakCryptography,
  });
  const mutable = security as unknown as { encryptionKey: Uint8Array; keyBits: number };
  mutable.encryptionKey = encryptionKey;
  mutable.keyBits = keyBits;
  return security;
}

function encryptStringsInObject(
  obj: PDFObject,
  encryptFn: (bytes: Uint8Array) => Uint8Array,
  visited: Set<PDFObject>,
): PDFObject {
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    return PDFHexString.fromBytes(encryptFn(obj.asBytes()));
  }
  if (visited.has(obj)) return obj;
  if (obj instanceof PDFArray) {
    visited.add(obj);
    for (let i = 0; i < obj.size(); i += 1) {
      const item = obj.get(i);
      if (item instanceof PDFRef) continue;
      const replaced = encryptStringsInObject(item, encryptFn, visited);
      if (replaced !== item) obj.set(i, replaced);
    }
    return obj;
  }
  if (obj instanceof PDFDict) {
    visited.add(obj);
    for (const [key, val] of obj.entries()) {
      if (val instanceof PDFRef) continue;
      const replaced = encryptStringsInObject(val, encryptFn, visited);
      if (replaced !== val) obj.set(key, replaced);
    }
    return obj;
  }
  if (obj instanceof PDFStream) {
    visited.add(obj);
    encryptStringsInObject(obj.dict, encryptFn, visited);
    return obj;
  }
  return obj;
}

function collectReferencedIndirectRefs(
  root: PDFObject,
  context: PDFContext,
  out: Set<PDFRef>,
  visited: Set<PDFObject> = new Set(),
): void {
  if (root instanceof PDFRef) {
    if (out.has(root)) return;
    out.add(root);
    const resolved = context.lookup(root);
    if (resolved) collectReferencedIndirectRefs(resolved, context, out, visited);
    return;
  }
  if (visited.has(root)) return;
  if (root instanceof PDFArray) {
    visited.add(root);
    for (let i = 0; i < root.size(); i += 1) {
      collectReferencedIndirectRefs(root.get(i), context, out, visited);
    }
  } else if (root instanceof PDFDict) {
    visited.add(root);
    for (const [, val] of root.entries()) {
      collectReferencedIndirectRefs(val, context, out, visited);
    }
  }
}

function cloneClearMetadataDict(
  dict: PDFDict,
  targetContext: PDFContext,
  visited: Set<PDFObject> = new Set(),
): PDFDict {
  const out = PDFDict.withContext(targetContext);
  visited.add(dict);
  const copyValue = (val: PDFObject): PDFObject => {
    if (val instanceof PDFRef) {
      const nested = new Set<PDFRef>();
      collectReferencedIndirectRefs(val, targetContext, nested);
      for (const r of nested) {
        if (!targetContext.lookup(r)) {
          throw new Error(
            `Cannot preserve cleartext PDF metadata: unresolved indirect reference ${r.toString()} in metadata dictionary.`,
          );
        }
      }
      return val;
    }
    if (visited.has(val)) return val;
    if (val instanceof PDFDict) {
      return cloneClearMetadataDict(val, targetContext, visited);
    }
    if (val instanceof PDFArray) {
      visited.add(val);
      const arr = PDFArray.withContext(targetContext);
      for (let i = 0; i < val.size(); i += 1) {
        arr.push(copyValue(val.get(i)));
      }
      return arr;
    }
    return val.clone(targetContext);
  };
  for (const [key, val] of dict.entries()) {
    out.set(key, copyValue(val));
  }
  return out;
}

function collectClearMetadataStreamRefs(
  context: PDFContext,
): { refs: Set<PDFRef>; keys: Set<string> } {
  const refs = new Set<PDFRef>();
  const keys = new Set<string>();
  const addRef = (ref: PDFRef) => {
    refs.add(ref);
    keys.add(`${ref.objectNumber}:${ref.generationNumber}`);
  };
  const indirectObjects = context.enumerateIndirectObjects();
  for (const [ref, object] of indirectObjects) {
    if (
      object instanceof PDFStream &&
      object.dict.lookupMaybe(PDFName.of("Type"), PDFName)?.asString() === "/Metadata"
    ) {
      addRef(ref);
    }
    const dict = object instanceof PDFDict ? object : object instanceof PDFStream ? object.dict : null;
    if (dict) {
      const metaEntry = dict.get(PDFName.of("Metadata"));
      if (metaEntry instanceof PDFRef && context.lookup(metaEntry) instanceof PDFStream) {
        addRef(metaEntry);
      }
    }
  }
  return { refs, keys };
}

/**
 * Serialize ``doc`` to bytes, re-applying the exact original encryption dictionary, document ID,
 * and file encryption key when ``encryption`` is present so both original user and owner passwords
 * continue to protect the saved file.
 */
export async function savePdfWithEncryptionPreservation(
  doc: PDFDocument,
  encryption: PreservedPdfEncryption | null,
): Promise<Uint8Array> {
  if (!encryption) {
    const saved = await doc.save({
      useObjectStreams: false,
      addDefaultPage: false,
      updateFieldAppearances: false,
    });
    return new Uint8Array(saved);
  }

  // Materialize all pending fonts/images/objects into doc.context before encrypting.
  await doc.flush();

  const copier = PDFObjectCopier.for(encryption.rawContext, doc.context);
  const copiedEncryptDict = copier.copy(encryption.encryptDict);
  const copiedFileIds = copier.copy(encryption.fileIds);
  const encryptRef = doc.context.register(copiedEncryptDict);
  doc.context.trailerInfo.Encrypt = encryptRef;
  doc.context.trailerInfo.ID = copiedFileIds;

  const skipRefs = new Set<PDFRef>([encryptRef]);
  collectReferencedIndirectRefs(copiedEncryptDict, doc.context, skipRefs);

  const clearMeta = encryption.encryptMetadata
    ? { refs: new Set<PDFRef>(), keys: new Set<string>() }
    : collectClearMetadataStreamRefs(doc.context);

  const streamSecurity = buildSecurityForCfm(
    doc.context,
    encryption.streamCfm,
    encryption.keyBits,
    encryption.encryptionKey,
  );
  const stringSecurity = buildSecurityForCfm(
    doc.context,
    encryption.stringCfm,
    encryption.keyBits,
    encryption.encryptionKey,
  );

  // Encrypt all indirect strings before PDFWriter serializes uncompressed indirect objects.
  if (stringSecurity) {
    const indirectObjects = doc.context.enumerateIndirectObjects();
    for (const [ref, object] of indirectObjects) {
      if (skipRefs.has(ref) || clearMeta.refs.has(ref)) continue;
      const encryptFn = stringSecurity.getEncryptFn(ref.objectNumber, ref.generationNumber);
      if (object instanceof PDFString || object instanceof PDFHexString) {
        doc.context.assign(ref, PDFHexString.fromBytes(encryptFn(object.asBytes())));
      } else {
        encryptStringsInObject(object, encryptFn, new Set<PDFObject>());
      }
    }
  }

  // Attach stream security so PDFWriter encrypts PDFStreams during serialization, while
  // honoring the per-stream cleartext exception for /Metadata streams when /EncryptMetadata is false.
  if (streamSecurity) {
    if (clearMeta.keys.size > 0) {
      const baseGetEncryptFn = streamSecurity.getEncryptFn.bind(streamSecurity);
      streamSecurity.getEncryptFn = (objectNumber: number, generationNumber: number) => {
        if (clearMeta.keys.has(`${objectNumber}:${generationNumber}`)) {
          return (bytes: Uint8Array) => bytes;
        }
        return baseGetEncryptFn(objectNumber, generationNumber);
      };
    }
    (doc.context as unknown as { security?: PDFSecurity }).security = streamSecurity;
  }

  const saved = await doc.save({
    useObjectStreams: false,
    addDefaultPage: false,
    updateFieldAppearances: false,
  });
  return new Uint8Array(saved);
}
