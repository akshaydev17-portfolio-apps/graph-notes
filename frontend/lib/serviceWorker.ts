/**
 * Registering /graph/sw.js and noticing when a new app version is waiting.
 *
 * A new worker installs in the background but does not take over until the
 * reader taps "reload" (`applyUpdate`), so a page never changes under them.
 */
export async function registerServiceWorker(onUpdateReady: (worker: ServiceWorker) => void): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register('/graph/sw.js', { scope: '/graph/' });
  } catch {
    return; // e.g. dev server without a built sw.js
  }
  const watch = (worker: ServiceWorker | null) => {
    if (!worker) return;
    const check = () => {
      // A waiting worker while another controls the page is an update, not a first install.
      if (worker.state === 'installed' && navigator.serviceWorker.controller) onUpdateReady(worker);
    };
    check();
    worker.addEventListener('statechange', check);
  };
  watch(registration.waiting);
  registration.addEventListener('updatefound', () => watch(registration.installing));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') registration.update().catch(() => {});
  });
}

export function applyUpdate(worker: ServiceWorker): void {
  navigator.serviceWorker.addEventListener('controllerchange', () => window.location.reload(), { once: true });
  worker.postMessage({ type: 'SKIP_WAITING' });
}
