/**
 * ============================================================================
 * NEET RANKER v2 — Native Web Crypto End-to-End Encryption (E2EE) Engine
 * ============================================================================
 * Cryptographic Design (100% Native W3C Web Crypto API — Zero External Libs):
 * - Ephemeral Key Exchange: ECDH over NIST P-256 curve (non-extractable
 *   private key held strictly in volatile browser RAM).
 * - Key Derivation: HKDF-SHA-256 bound to the active Study Session ID.
 * - Authenticated Cipher: AES-256-GCM with fresh 96-bit CSPRNG IV per message
 *   and Session/Packet Authenticated Additional Data (AAD) against tampering.
 * - Zero disk/storage persistence; keys vanish completely on wipe or switch.
 * ============================================================================
 */

import { bytesToBase64, base64ToBytes } from './dom.js';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

// Volatile RAM key state (never exported, never saved)
let localIdentity = null;         // { sessionId, keyId, privateKey, publicJwk }
const derivedAesKeyCache = new Map(); // `${sessionId}:${myKeyId}:${peerKeyId}` -> CryptoKey

/**
 * Verifies Web Crypto availability (requires HTTPS or localhost).
 */
export function isWebCryptoAvailable() {
  return Boolean(
    typeof window !== 'undefined' &&
    window.crypto &&
    window.crypto.subtle &&
    typeof window.crypto.getRandomValues === 'function'
  );
}

/**
 * Generates a fresh non-extractable ECDH P-256 keypair in browser RAM
 * scoped to the active Study Session.
 */
export async function ensureSessionKeyPair(sessionId) {
  if (!isWebCryptoAvailable()) {
    throw new Error('End-to-End Encryption requires a secure HTTPS browser context (such as GitHub Pages).');
  }

  const normalizedSession = String(sessionId || '').trim().toUpperCase();
  if (!normalizedSession) {
    throw new Error('Cannot initialize E2EE without an active Study Session.');
  }

  if (localIdentity && localIdentity.sessionId === normalizedSession) {
    return {
      sessionId: localIdentity.sessionId,
      keyId: localIdentity.keyId,
      publicJwk: localIdentity.publicJwk
    };
  }

  // Wipe any prior session key material before creating a fresh pair
  wipeE2eeKeyMaterial();

  const keyPair = await window.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false, // Private key is strictly non-extractable
    ['deriveBits']
  );

  // Public key is exported solely as minimal public coordinates { kty, crv, x, y }
  const exported = await window.crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const publicJwk = {
    kty: exported.kty,
    crv: exported.crv,
    x: exported.x,
    y: exported.y
  };

  const keyId = `K_${generateRandomHex_(12)}`;

  localIdentity = {
    sessionId: normalizedSession,
    keyId,
    privateKey: keyPair.privateKey,
    publicJwk
  };

  return {
    sessionId: normalizedSession,
    keyId,
    publicJwk
  };
}

/**
 * Returns the active RAM key identifier if initialized.
 */
export function getLocalE2eeKeyId() {
  return localIdentity ? localIdentity.keyId : '';
}

/**
 * Derives a session-bound AES-256-GCM CryptoKey from our non-extractable
 * private key and a peer student's P-256 public JWK via ECDH + HKDF-SHA-256.
 */
async function deriveSharedAesKey_(sessionId, peerKeyId, peerPubJwk) {
  if (!localIdentity || localIdentity.sessionId !== sessionId) {
    throw new Error('Local E2EE session keys are not initialized.');
  }

  const cacheKey = `${sessionId}:${localIdentity.keyId}:${peerKeyId}`;
  if (derivedAesKeyCache.has(cacheKey)) {
    return derivedAesKeyCache.get(cacheKey);
  }

  if (!peerPubJwk || peerPubJwk.kty !== 'EC' || peerPubJwk.crv !== 'P-256' || !peerPubJwk.x || !peerPubJwk.y) {
    throw new Error('Invalid peer E2EE public key.');
  }

  const peerPublicKey = await window.crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: String(peerPubJwk.x),
      y: String(peerPubJwk.y),
      ext: true
    },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  // 1. ECDH shared secret bits (256 bits)
  const sharedBits = await window.crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    localIdentity.privateKey,
    256
  );

  // 2. HKDF-SHA-256 key derivation bound strictly to this Study Session ID
  const hkdfBaseKey = await window.crypto.subtle.importKey(
    'raw',
    sharedBits,
    { name: 'HKDF' },
    false,
    ['deriveKey']
  );

  const aesKey = await window.crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: TEXT_ENCODER.encode(`NEET_RANKER_E2EE_V2:${sessionId}`),
      info: TEXT_ENCODER.encode('EPHEMERAL_DOUBT_AES_256_GCM')
    },
    hkdfBaseKey,
    { name: 'AES-GCM', length: 256 },
    false, // Derived symmetric key is also strictly non-extractable
    ['encrypt', 'decrypt']
  );

  derivedAesKeyCache.set(cacheKey, aesKey);
  return aesKey;
}

/**
 * Encrypts a JSON payload for a specific peer student inside the Study Session.
 * Returns Base64 IV and Base64 ciphertext; plaintext never leaves the browser.
 */
export async function encryptE2eeMessage({
  sessionId,
  peerKeyId,
  peerPubJwk,
  kind,
  packetId,
  payloadObj
}) {
  const normalizedSession = String(sessionId || '').trim().toUpperCase();
  const aesKey = await deriveSharedAesKey_(normalizedSession, peerKeyId, peerPubJwk);

  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const plaintextBytes = TEXT_ENCODER.encode(JSON.stringify(payloadObj));
  const aad = TEXT_ENCODER.encode(`${normalizedSession}|${kind}|${packetId}`);

  const cipherBuffer = await window.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
      tagLength: 128
    },
    aesKey,
    plaintextBytes
  );

  return {
    senderKeyId: localIdentity.keyId,
    ivB64: bytesToBase64(iv),
    ciphertextB64: bytesToBase64(new Uint8Array(cipherBuffer))
  };
}

/**
 * Decrypts an incoming AES-256-GCM packet using the sender's public JWK.
 * Throws if tampered, replayed from another session, or encrypted for an old key.
 */
export async function decryptE2eeMessage({
  sessionId,
  senderKeyId,
  senderPubJwk,
  kind,
  packetId,
  ivB64,
  ciphertextB64
}) {
  const normalizedSession = String(sessionId || '').trim().toUpperCase();
  const aesKey = await deriveSharedAesKey_(normalizedSession, senderKeyId, senderPubJwk);

  const iv = base64ToBytes(ivB64);
  const cipherBytes = base64ToBytes(ciphertextB64);
  const aad = TEXT_ENCODER.encode(`${normalizedSession}|${kind}|${packetId}`);

  const plainBuffer = await window.crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: aad,
      tagLength: 128
    },
    aesKey,
    cipherBytes
  );

  return JSON.parse(TEXT_DECODER.decode(plainBuffer));
}

/**
 * Generates a cryptographically strong random packet/doubt ID.
 */
export function generateSecureId(prefix = 'PKT') {
  return `${prefix}_${generateRandomHex_(12)}`;
}

/**
 * Erases all private/derived keys from volatile RAM immediately.
 */
export function wipeE2eeKeyMaterial() {
  localIdentity = null;
  derivedAesKeyCache.clear();
}

function generateRandomHex_(byteCount) {
  const arr = new Uint8Array(byteCount);
  if (typeof window !== 'undefined' && window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < arr.length; i++) {
      arr[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}