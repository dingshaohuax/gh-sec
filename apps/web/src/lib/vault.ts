import { secretPrefix, splitSecret } from '../../../../shared/github'

export type VaultKey = CryptoKey

const LIMIT = 48 * 1024
const INVALID = '密钥不匹配或密文已损坏，请检查当前账号、配置仓库和 SESSION_SECRET。'
const TOO_LARGE = '加密后的内容超过 GitHub 单个变量的 48 KB 上限。'
const encoder = new TextEncoder()

function requireCrypto() {
  if (!globalThis.crypto?.subtle) throw new Error('请通过 HTTPS 或 localhost 使用浏览器加密功能。')
}

function base64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
}

function decode(text: string) {
  const raw = atob(text)
  if (btoa(raw) !== text) throw new Error(INVALID)
  return Uint8Array.from(raw, char => char.charCodeAt(0))
}

export async function importVaultKey(key: string): Promise<VaultKey> {
  requireCrypto()
  let bytes: Uint8Array<ArrayBuffer> | undefined
  try {
    if (typeof key !== 'string' || key.length !== 44) throw new Error(INVALID)
    bytes = decode(key)
    if (bytes.length !== 32) throw new Error(INVALID)
    return await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
  } catch {
    throw new Error('无法加载加密密钥，请检查服务端配置。')
  } finally {
    bytes?.fill(0)
  }
}

function params(name: string, iv: Uint8Array<ArrayBuffer>) {
  return { name: 'AES-GCM', iv, additionalData: encoder.encode(secretPrefix + name), tagLength: 128 }
}

export async function sealValue(vault: VaultKey, name: string, plaintext: string): Promise<string> {
  requireCrypto()
  if (!plaintext.length) throw new Error('请填写密钥内容。')
  if (plaintext.length > LIMIT) throw new Error(TOO_LARGE)
  return sealBytes(vault, name, encoder.encode(plaintext))
}

// Renaming changes the authenticated name. Keep the plaintext in a disposable byte buffer.
export async function resealValue(vault: VaultKey, oldName: string, newName: string, ciphertext: string): Promise<string> {
  return sealBytes(vault, newName, await decrypt(vault, oldName, ciphertext))
}

async function sealBytes(vault: VaultKey, name: string, bytes: Uint8Array<ArrayBuffer>) {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const header = `${secretPrefix}${base64(iv)}:`
    // Include the 16-byte GCM tag and Base64 padding in the GitHub variable size.
    if (header.length + 4 * Math.ceil((bytes.length + 16) / 3) > LIMIT) throw new Error(TOO_LARGE)
    const ciphertext = await crypto.subtle.encrypt(params(name, iv), vault, bytes)
      .catch(() => { throw new Error('加密失败，请检查加密密钥。') })
    return header + base64(new Uint8Array(ciphertext))
  } finally {
    bytes.fill(0)
  }
}

async function decrypt(vault: VaultKey, name: string, ciphertext: string) {
  requireCrypto()
  try {
    if (ciphertext.length > LIMIT) throw new Error(INVALID)
    const sealed = splitSecret(ciphertext)
    if (!sealed) throw new Error(INVALID)
    const iv = decode(sealed.iv)
    const encrypted = decode(sealed.payload)
    if (iv.length !== 12 || encrypted.length <= 16) throw new Error(INVALID)
    return new Uint8Array(await crypto.subtle.decrypt(params(name, iv), vault, encrypted))
  } catch {
    throw new Error(INVALID)
  }
}

export async function verifyValue(vault: VaultKey, name: string, ciphertext: string): Promise<void> {
  const bytes = await decrypt(vault, name, ciphertext)
  bytes.fill(0)
}

export async function openValue(vault: VaultKey, name: string, ciphertext: string): Promise<string> {
  const bytes = await decrypt(vault, name, ciphertext)
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error(INVALID)
  } finally {
    bytes.fill(0)
  }
}
