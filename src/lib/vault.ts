export type VaultKey = Readonly<{ key: CryptoKey; salt: string }>

// v1 fixes the KDF parameters. Nothing read from a repository controls its cost.
const VERSION = 'ghsec:v1'
const LIMIT = 48 * 1024
const INVALID = '主密码错误，或加密配置已损坏。'
const TOO_LARGE = '加密后的内容超过 GitHub 单个变量的 48 KB 上限。'
const encoder = new TextEncoder()

function base64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
}

function decode(text: string) {
  const bytes = Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
  if (base64(bytes) !== text) throw new Error(INVALID)
  return bytes
}

function parse(value: string) {
  if (value.length > LIMIT || !value.startsWith(`${VERSION}:`)) throw new Error(INVALID)
  const [salt, nonce, payload, extra] = value.slice(VERSION.length + 1).split(':')
  if (!salt || !nonce || !payload || extra !== undefined) throw new Error(INVALID)
  const iv = decode(nonce)
  const encrypted = decode(payload)
  if (decode(salt).length !== 16 || iv.length !== 12 || encrypted.length < 16) {
    throw new Error(INVALID)
  }
  return { salt, iv, encrypted }
}

async function derive(password: string, salt: string): Promise<VaultKey> {
  const bytes = encoder.encode(password)
  try {
    const material = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey'])
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, salt: decode(salt) },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
    return { key, salt }
  } finally {
    bytes.fill(0)
  }
}

export async function createVaultKey(password: string): Promise<VaultKey> {
  if (!password.trim() || [...password].length < 8) throw new Error('主密码至少需要 8 个字符，且不能全为空白。')
  if (!globalThis.crypto?.subtle) throw new Error('请通过 HTTPS 或 localhost 使用浏览器加密功能。')
  return derive(password, base64(crypto.getRandomValues(new Uint8Array(16))))
}

function params(name: string, iv: Uint8Array<ArrayBuffer>) {
  return { name: 'AES-GCM', iv, additionalData: encoder.encode(`${VERSION}:${name}`), tagLength: 128 }
}

export async function sealValue(vault: VaultKey, name: string, plaintext: string): Promise<string> {
  if (plaintext.length > LIMIT) throw new Error(TOO_LARGE)
  const bytes = encoder.encode(plaintext)
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const header = `${VERSION}:${vault.salt}:${base64(iv)}:`
    // Account for the 16-byte GCM tag and Base64 padding before encrypting.
    if (header.length + 4 * Math.ceil((bytes.length + 16) / 3) > LIMIT) throw new Error(TOO_LARGE)
    const ciphertext = await crypto.subtle.encrypt(params(name, iv), vault.key, bytes)
    return header + base64(new Uint8Array(ciphertext))
  } finally {
    bytes.fill(0)
  }
}

async function decrypt(vault: VaultKey, name: string, value: string) {
  const { salt, iv, encrypted } = parse(value)
  if (vault.salt !== salt) throw new Error(INVALID)
  const result = await crypto.subtle.decrypt(params(name, iv), vault.key, encrypted)
  return new Uint8Array(result)
}

export async function unlockVault(
  password: string,
  entries: { name: string; value: string }[],
): Promise<VaultKey> {
  if (!globalThis.crypto?.subtle) throw new Error('请通过 HTTPS 或 localhost 使用浏览器加密功能。')
  try {
    const first = entries[0]
    if (!first) throw new Error(INVALID)
    const vault = await derive(password, parse(first.value).salt)
    // Authenticate every entry without turning plaintext bytes into JS strings.
    for (const { name, value } of entries) {
      const bytes = await decrypt(vault, name, value)
      bytes.fill(0)
    }
    return vault
  } catch {
    throw new Error(INVALID)
  }
}

export async function openValue(vault: VaultKey, name: string, ciphertext: string): Promise<string> {
  let bytes: Uint8Array | undefined
  try {
    bytes = await decrypt(vault, name, ciphertext)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error(INVALID)
  } finally {
    bytes?.fill(0)
  }
}
