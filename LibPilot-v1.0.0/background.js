/**
 * LibPilot — service worker.
 *
 * The toolbar button has no popup: clicking it opens (or focuses) the
 * full-page dashboard. Keeping orchestration in the dashboard page instead of
 * the service worker avoids MV3 worker lifetime limits during long batch runs.
 */

const DASHBOARD_URL = chrome.runtime.getURL('dashboard.html');

async function openDashboard() {
  try {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find(
      (t) =>
        typeof t.url === 'string' &&
        (t.url === DASHBOARD_URL ||
          t.url.startsWith(`${DASHBOARD_URL}?`) ||
          t.url.startsWith(`${DASHBOARD_URL}#`)),
    );
    if (existing) {
      await chrome.tabs.update(existing.id, { active: true });
      if (existing.windowId != null) {
        try {
          await chrome.windows.update(existing.windowId, { focused: true });
        } catch {
          /* window may be gone */
        }
      }
      return existing;
    }
  } catch {
    /* fall through to creating a new tab */
  }
  return chrome.tabs.create({ url: DASHBOARD_URL });
}

chrome.action.onClicked.addListener(() => {
  openDashboard().catch((err) => console.error('[LibPilot] openDashboard failed', err));
});

// Unthrottled sleep for LibPilot's injected automation scripts and for the
// dashboard. Hidden pages (background tab, occluded or minimized browser
// window) throttle DOM timers to about once per second — and to about once a
// minute after 5 minutes hidden — which makes polling loops crawl during a
// background run. When the caller's page is really hidden it asks the service
// worker to time the wait (service worker timers are not throttled).
// Response: { ok: true } after `ms` milliseconds.
const SLEEP_MAX_MS = 600000;
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'libpilot:sleep') return false;
  let remaining = Math.max(0, Math.min(Number(msg.ms) || 0, SLEEP_MAX_MS));
  let keepAlive = null;
  if (remaining > 15000) {
    // Reset the service worker's 30 s idle timer while we wait.
    keepAlive = setInterval(() => {
      try {
        chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
      } catch {
        /* ignore */
      }
    }, 15000);
  }
  const step = () => {
    if (remaining <= 0) {
      if (keepAlive) clearInterval(keepAlive);
      try {
        sendResponse({ ok: true });
      } catch {
        /* caller went away */
      }
      return;
    }
    const chunk = Math.min(remaining, 10000);
    remaining -= chunk;
    setTimeout(step, chunk);
  };
  step();
  return true; // keep the message channel open for the async response
});

chrome.runtime.onInstalled.addListener((details) => {
  // Open the dashboard once right after install so the user lands on setup.
  if (details.reason === 'install') {
    openDashboard().catch(() => {});
  }
});
