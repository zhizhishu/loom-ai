/* Rovai Web Push service worker.
 *
 * Scope is deliberately two events: `push` shows one notification from the
 * payload, `notificationclick` opens that notification's deep link. There is no
 * fetch handler, no cache, no offline shell and no navigation policy here: the
 * page owns every other behaviour, so a stale worker can never trap a tab.
 *
 * Payload contract (JSON body authored by the Host):
 *   { "title": string, "body": string, "url": string, "tag": string }
 * Unknown or missing fields fall back to safe defaults; the URL must resolve to
 * this origin, otherwise the notification opens the application root.
 */
const FALLBACK_TITLE = 'Rovai AI'
const FALLBACK_TAG = 'rovai-push'
const FALLBACK_PATH = '/'

function payloadOf(event) {
  if (!event.data) return {}
  try {
    const value = event.data.json()
    return value && typeof value === 'object' ? value : {}
  } catch {
    // A malformed body still yields one visible notification, never a silent drop.
    return {}
  }
}

function textOf(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

/** Only same-origin links are openable; anything else collapses to the app root. */
function deepLinkOf(value) {
  const root = self.location.origin + FALLBACK_PATH
  try {
    const url = new URL(textOf(value, FALLBACK_PATH), self.location.origin)
    return url.origin === self.location.origin ? url.href : root
  } catch {
    return root
  }
}

self.addEventListener('push', (event) => {
  const payload = payloadOf(event)
  const title = textOf(payload.title, FALLBACK_TITLE)
  const options = {
    body: textOf(payload.body, ''),
    tag: textOf(payload.tag, FALLBACK_TAG),
    data: { url: deepLinkOf(payload.url) }
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', (event) => {
  const url = deepLinkOf(event.notification.data && event.notification.data.url)
  event.notification.close()
  event.waitUntil(self.clients.openWindow(url))
})
