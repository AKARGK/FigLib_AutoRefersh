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

chrome.runtime.onInstalled.addListener((details) => {
  // Open the dashboard once right after install so the user lands on setup.
  if (details.reason === 'install') {
    openDashboard().catch(() => {});
  }
});
