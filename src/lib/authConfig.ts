// Shared by the Vite build guard and the browser. Only accept public key formats.
export function isPublicKey(key: string): boolean {
  if (/^sb_publishable_[\w-]+$/.test(key)) return true
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) return false
  try {
    const payload = key.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(payload))?.role === 'anon'
  } catch {
    return false
  }
}
