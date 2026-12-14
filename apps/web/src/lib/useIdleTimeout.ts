import { useEffect, useEffectEvent } from 'react'

export function useIdleTimeout(sensitive: boolean, onExpire: () => void) {
  const expire = useEffectEvent(onExpire)
  useEffect(() => {
    if (!sensitive) return
    let lastActivity = Date.now()
    function checkExpiry() {
      if (Date.now() - lastActivity >= 600_000) expire()
    }
    function active() {
      checkExpiry()
      lastActivity = Date.now()
    }
    const timer = window.setInterval(checkExpiry, 5000)
    window.addEventListener('pointerdown', active)
    window.addEventListener('keydown', active)
    window.addEventListener('pagehide', expire)
    document.addEventListener('visibilitychange', checkExpiry)
    return () => {
      clearInterval(timer)
      window.removeEventListener('pointerdown', active)
      window.removeEventListener('keydown', active)
      window.removeEventListener('pagehide', expire)
      document.removeEventListener('visibilitychange', checkExpiry)
    }
  }, [sensitive])
}
