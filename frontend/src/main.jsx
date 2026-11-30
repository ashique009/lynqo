import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
import './index.css'
import App from './App.jsx'
import { hydrateUserCache } from './utils/cache.js'

let pendingSwUpdate = null

const updateSW = registerSW({
  immediate: true,
  onNeedRefresh() {
    // Never interrupt an active voice recording or message send with a reload
    if (typeof window !== 'undefined' && (window.__lynqoBusyCount || 0) > 0) {
      pendingSwUpdate = () => updateSW(true)
      return
    }
    updateSW(true)
  },
})

if (typeof window !== 'undefined') {
  window.__lynqoBusyCount = window.__lynqoBusyCount || 0
  window.addEventListener('lynqo:idle', () => {
    if (pendingSwUpdate && (window.__lynqoBusyCount || 0) === 0) {
      const fn = pendingSwUpdate
      pendingSwUpdate = null
      fn()
    }
  })

  // Adaptive Liquid Glass: detect constrained devices (<= 4GB RAM, <= 4 cores, or Data Saver)
  try {
    const mem = navigator.deviceMemory
    const cores = navigator.hardwareConcurrency
    const saveData = navigator.connection?.saveData
    if ((typeof mem === 'number' && mem <= 4) || (typeof cores === 'number' && cores <= 4) || saveData) {
      document.documentElement.classList.add('lynqo-low-end')
    }
  } catch {}
}

const mountApp = () => {
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

// Hydrate local-first IndexedDB cache before frame 1 (capped at 45ms so cold boot never stalls)
Promise.race([
  hydrateUserCache().catch(() => false),
  new Promise((resolve) => setTimeout(resolve, 45)),
]).then(mountApp)