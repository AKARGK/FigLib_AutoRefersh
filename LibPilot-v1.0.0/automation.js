/**
 * LibPilot — Figma UI automation (injected into a Figma editor tab).
 *
 * Figma has no public API to apply pending library updates, so LibPilot drives
 * the same native controls a person would use:
 *   Assets → Libraries → Updates → "Show updates for all pages" → "Update all"
 *
 * The script is intentionally selector-resilient: it prefers ARIA roles,
 * aria-label and visible text over Figma's hashed CSS class names, with the
 * class names observed in the wild only as a last-resort fallback.
 *
 * Exposes `globalThis.__libpilot`:
 *   inspect()  – quick state probe (editor_ready / login_required / …)
 *   prepare()  – open the Updates tab, enable all pages, report pending updates
 *   apply()    – click "Update all" and wait until it settles
 *   getProgress() – live stats of an in-flight apply (clicks / total) for the UI
 *   dismiss()  – close the Libraries dialog
 */
(() => {
  const VERSION = '1.1.0';

  const DEFAULTS = {
    assetsTimeoutMs: 25000,
    modalTimeoutMs: 6000,
    tabTimeoutMs: 5000,
    applyTimeoutMs: 180000,
    updatesDetectTimeoutMs: 30000,
    // Real Figma can spend a long time showing "Loading / It's taking longer
    // than expected…" while the Updates list is fetched (especially right after
    // toggling "Show updates for all pages" on big files). Keep waiting while
    // Figma is actively loading instead of reporting a changed UI.
    updatesLoadingTimeoutMs: 120000,
    updatesGraceMs: 3500,
    emptyGraceMs: 600,
    settleMs: 500,
    pollMs: 120,
    clickUnchangedMs: 3500,
    softWaitMs: 10000,
    blindWaitMs: 5000,
  };

  const EMPTY_RE =
    /no updates(?: available)?|up to date|all caught up|nothing to update|no available updates|you(?:'|’)?re all set|没有更新|已是最新|全部是最新/i;
  // Real Figma shows "Loading" + "It's taking longer than expected…" while the
  // Updates list is being fetched (e.g. right after toggling "all pages").
  const LOADING_RE = /checking for updates|loading updates|\bloading\b|taking longer than expected|正在检查更新|正在加载/i;
  const BUSY_RE = /updating|applying|正在更新/i;
  // After "Update all" real Figma closes the Libraries dialog right away and
  // reports progress in a live region: "Updating assets 0 / 26" → … →
  // "Successfully updated assets" (which stays visible for a few seconds).
  // The closed dialog alone does NOT mean the update is finished.
  const UPDATE_PROGRESS_RE =
    /updating\s+(?:assets?|components?|styles?|variables?|librar\w*)(?:\s+\d+\s*\/\s*\d+)?|updating\s+\d+\s*\/\s*\d+/i;
  const UPDATE_SUCCESS_RE =
    /successfully updated|updated successfully|updates? (?:applied|complete)|all updates applied|已成功更新|更新完成|更新成功/i;
  const SWITCH_LABEL_RE =
    /show updates for all pages|updates for all pages|update[s]? on all pages|所有页面的更新|显示所有页面的更新/i;
  // Figma web tries to hand the file over to the desktop app and shows an
  // "Opened … in Figma app" interstitial with an "Open here instead" button.
  const OPEN_HERE_RE = /open here instead|open in (?:this )?browser|open here|在浏览器中打开|在此处打开/i;
  // Signed-out public file viewer: Figma shows the canvas in a limited
  // "Toolbelt" / view-only mode with a "Sign up to comment, edit, inspect and
  // more." prompt and no real Navigation Bar.
  const SIGNED_OUT_RE =
    /sign up to (?:comment|edit|view|inspect)|log in to (?:comment|edit|view|inspect)|sign up to comment, edit, inspect/i;
  // Figma's unsaved / autosave notices. When one is visible, LibPilot stops
  // touching the file (never clicks Discard / Leave without saving) and lets
  // the dashboard skip it and come back later.
  const UNSAVED_RE =
    /unable to leave document|document has unsaved changes|unsaved changes?|changes you made may not be saved|changes cannot be saved|can(?:'|’)t save changes|connection issue affecting saving|still saving|pending offline changes|continue trying to save in the background|无法离开文档|未保存|更改可能不会被保存|无法保存|连接问题影响保存|仍在保存|离线更改/i;
  const UNSAVED_UNABLE_RE =
    /unable to leave document|continue trying to save in the background|无法离开文档/i;
  // Figma lost its connection to the save backend (or has not flushed local
  // edits yet). This is about saving connectivity, not about the user leaving
  // edits unconfirmed, but it is handled the same cautious way (skip + re-check).
  const CONNECTION_SAVING_RE =
    /connection issue affecting saving|pending offline changes|still saving|连接问题影响保存|离线更改|仍在保存/i;
  const UNSAVED_SAFE_OK_RE = /^(?:ok|okay|got it|知道了|好的|确定)$/i;
  const UNSAVED_DANGER_BUTTON_RE =
    /discard|leave without|don(?:'|’)t save|do not save|without saving|放弃|丢弃|不保存|仍然离开|离开(?:文件|页面)/i;

  // Background/hidden pages throttle DOM timers (to about once per second, and
  // to about once a minute after 5 minutes hidden), which makes polling loops
  // crawl while the user works in another window. The visibility shim only
  // changes what Figma's own page code sees, so this isolated world still
  // knows the tab is hidden: wait on the service worker's timer instead.
  const sleep = (ms) => {
    const waitMs = Math.max(0, Number(ms) || 0);
    if (waitMs === 0) return Promise.resolve();
    let hidden = false;
    try {
      hidden = document.visibilityState === 'hidden';
    } catch {
      /* ignore */
    }
    const rt = typeof chrome !== 'undefined' && chrome ? chrome.runtime : null;
    if (!hidden || !rt || typeof rt.sendMessage !== 'function') {
      return new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      // Backstop in case the service worker is unreachable; the message path
      // normally wins because hidden-tab timers are slow.
      setTimeout(done, waitMs + 1000);
      try {
        rt.sendMessage({ type: 'libpilot:sleep', ms: waitMs }, () => {
          try {
            void rt.lastError; // avoid "Unchecked runtime.lastError" noise
          } catch {
            /* ignore */
          }
          done();
        });
      } catch {
        /* the backstop timer will resolve */
      }
    });
  };
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const lc = (s) => norm(s).toLowerCase();

  // Live stats of the long-running `apply` step, polled by the dashboard via
  // `getProgress()` to render sub-step progress (clicks done / total).
  const runtime = {
    phase: 'idle',
    startedAt: 0,
    clicks: 0,
    totalClicks: 0,
    pendingCount: 0,
    statusText: '',
  };

  function getProgress() {
    return {
      phase: runtime.phase,
      startedAt: runtime.startedAt,
      elapsedMs: runtime.startedAt && runtime.phase !== 'idle' ? Date.now() - runtime.startedAt : 0,
      clicks: runtime.clicks,
      totalClicks: runtime.totalClicks,
      pendingCount: runtime.pendingCount,
      statusText: runtime.statusText || '',
    };
  }

  function all(selector, root = document) {
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch {
      return [];
    }
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    // Opacity is checked only on the element itself; opacity on a parent is
    // rare for real controls and expensive to walk on every poll.
    if (style.opacity === '0') return false;
    return true;
  }

  function firstVisible(selectors, root = document, accept = null) {
    for (const selector of selectors) {
      for (const el of all(selector, root)) {
        if (!isVisible(el)) continue;
        if (accept && !accept(el)) continue;
        return el;
      }
    }
    return null;
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    if (el.hasAttribute('data-disabled')) return true;
    try {
      if (el.matches(':disabled')) return true;
    } catch {
      /* ignore */
    }
    const style = getComputedStyle(el);
    if (style.pointerEvents === 'none') return true;
    return false;
  }

  function isInsideDialog(el) {
    return !!(el && el.closest('[role="dialog"], [aria-modal="true"]'));
  }

  function getNavBar() {
    return firstVisible([
      'div[role="toolbar"][aria-label="Navigation Bar"]',
      '[role="toolbar"][aria-label="Navigation Bar"]',
      '[role="toolbar"][aria-label*="Navigation" i]',
      '[role="toolbar"][aria-label*="导航" i]',
    ]);
  }

  function editorKind() {
    const first = (location.pathname.split('/').filter(Boolean)[0] || '').toLowerCase();
    if (['design', 'file', 'proto'].includes(first)) return 'design';
    if (first === 'board') return 'figjam';
    if (['slides', 'deck'].includes(first)) return 'slides';
    if (['make', 'buzz', 'sites'].includes(first)) return 'unsupported';
    return 'unknown';
  }

  /* ------------------------------------------------------------------ */
  /* Pointer / keyboard helpers                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Dispatch one realistic pointer + mouse sequence and a single click.
   * Calling both a synthetic `click` event and `el.click()` would toggle
   * switches twice, so HTMLElement.click() is the only click dispatched.
   */
  function clickEl(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch {
      /* ignore */
    }
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
    };
    const pointer = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    try {
      el.dispatchEvent(new PointerEvent('pointerover', pointer));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...pointer, bubbles: false }));
      el.dispatchEvent(new MouseEvent('mouseover', base));
      el.dispatchEvent(new MouseEvent('mouseenter', { ...base, bubbles: false }));
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      el.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
      el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
      el.dispatchEvent(new PointerEvent('pointerup', pointer));
      el.dispatchEvent(new MouseEvent('mouseup', base));
    } catch {
      /* fall through to click */
    }
    try {
      el.click();
    } catch {
      return false;
    }
    return true;
  }

  function pressKey(target, key, code, extra = {}) {
    const el = target && target.dispatchEvent ? target : document.body;
    const init = {
      key,
      code,
      keyCode: extra.keyCode ?? 0,
      which: extra.keyCode ?? 0,
      bubbles: true,
      cancelable: true,
      composed: true,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      ...extra,
    };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  function pressEnter(el) {
    if (!el) return;
    try {
      el.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
    pressKey(el, 'Enter', 'Enter', { keyCode: 13, which: 13 });
  }

  function pressEscape(target = null) {
    const el = target && target.dispatchEvent ? target : document.activeElement || document.body;
    pressKey(el, 'Escape', 'Escape', { keyCode: 27, which: 27 });
    if (el !== document) pressKey(document, 'Escape', 'Escape', { keyCode: 27, which: 27 });
  }

  /* ------------------------------------------------------------------ */
  /* Locators                                                            */
  /* ------------------------------------------------------------------ */

  function findAssetsButton(root = document) {
    const direct = firstVisible(
      [
        'button[aria-label="Assets"][data-onboarding-key="ASSETS_PANEL_ONBOARDING_KEY"]',
        'button[aria-label="Assets"]',
        '[role="tab"][aria-label="Assets"]',
        'button[data-onboarding-key="ASSETS_PANEL_ONBOARDING_KEY"]',
        'button[aria-label="Assets panel"]',
        'button[aria-label="资源"]',
        'button[aria-label="资产"]',
      ],
      root,
      (el) => !isInsideDialog(el),
    );
    if (direct) return direct;

    const candidates = all('button, [role="tab"], [role="button"]', root).filter(
      (el) => isVisible(el) && !isInsideDialog(el) && lc(el.textContent) === 'assets',
    );
    return candidates[0] || null;
  }

  /**
   * The button on Figma's "Opened … in Figma app" interstitial that keeps the
   * file in the browser. Normally the dashboard blocks Figma's local desktop
   * bridge so this interstitial never appears, but clicking it here is the
   * safety net (and also works on pages opened before the guard was active).
   */
  function findOpenHereButton(root = document) {
    const matches = (el) => {
      if (!isVisible(el)) return false;
      const label = norm(el.getAttribute('aria-label') || '');
      const text = norm(el.textContent || '');
      if (OPEN_HERE_RE.test(label) || OPEN_HERE_RE.test(text)) return true;
      return false;
    };
    const direct = all('button, a, [role="button"]', root)
      .filter((el) => !isInsideDialog(el) && matches(el))
      .sort((a, b) => norm(a.textContent || a.getAttribute('aria-label')).length - norm(b.textContent || b.getAttribute('aria-label')).length);
    if (direct[0]) return direct[0];
    // Last resort: any clickable element whose own text is exactly the label.
    const loose = all('[tabindex], [data-testid]', root).filter(
      (el) => !isInsideDialog(el) && isVisible(el) && OPEN_HERE_RE.test(norm(el.textContent || '')) && norm(el.textContent || '').length < 40,
    );
    return loose[0] || null;
  }

  function isAssetsPanelOpen() {
    if (
      firstVisible([
        '[data-testid="asset-panel-settings-button"]',
        'button[aria-label="Libraries and settings"]',
        'button[aria-label="Libraries and settings"][aria-haspopup="menu"]',
      ])
    ) {
      return true;
    }
    const assets = findAssetsButton();
    return !!assets && assets.getAttribute('aria-expanded') === 'true';
  }

  function findLibrariesButton(root = document) {
    const selectors = [
      // Rail / Assets-panel button shown when Figma already knows about pending
      // updates (blue badge). Clicking it opens "Manage libraries" directly on
      // the Updates tab — the fastest, most stable path.
      'button[aria-label="Review library updates"][aria-haspopup="dialog"]',
      'button[aria-label="Review library updates"]',
      // Assets-panel header button ("Libraries") opens the same dialog without
      // a badge — needed for files with no pending updates on the current page.
      'button[aria-label="Libraries"][aria-haspopup="dialog"]',
      'button[aria-label="Libraries"]',
      'button[aria-label*="library updates" i]',
      'button[aria-label*="librar" i]',
      '[role="button"][aria-label*="librar" i]',
      'button[aria-label*="资源库"]',
      'button[aria-label*="库"]',
      '[class*="library_modal_button"] button',
      'button[class*="library_modal_button"]',
      '[class*="library_modal_button"]',
      '[class*="teamLibraryIcon"]',
    ];

    for (const selector of selectors) {
      for (const raw of all(selector, root)) {
        const el = raw.closest('button') || raw;
        if (!isVisible(el) || isInsideDialog(el)) continue;
        // "Libraries and settings" is a filter menu in the Assets panel, not
        // the dialog trigger. Never click it as the Libraries entry.
        if (el.getAttribute('aria-haspopup') === 'menu') continue;
        const lbl = lc(el.getAttribute('aria-label') || '');
        if (/settings|设置/.test(lbl)) continue;
        // A class-based match may be a decorative icon; make sure it is
        // actually clickable or sits inside a button.
        if (/^[a-z]+\[class/.test(selector) || selector.startsWith('[class')) {
          if (!el.closest('button') && !isVisible(el)) continue;
        }
        return el;
      }
    }

    const textCandidates = all('button, [role="tab"], [role="button"]', root).filter((el) => {
      if (!isVisible(el) || isInsideDialog(el)) return false;
      const t = lc(el.textContent);
      return (
        t === 'libraries' ||
        t === 'library' ||
        t.startsWith('review library') ||
        t === '资源库' ||
        t === '库'
      );
    });
    // Prefer the one that advertises a dialog.
    return (
      textCandidates.find((el) => el.getAttribute('aria-haspopup') === 'dialog') ||
      textCandidates[0] ||
      null
    );
  }

  /**
   * Top-left "Main menu" button (hamburger). Figma's newer editor layout has
   * no "Libraries" button in the Assets panel header anymore; the Manage
   * libraries dialog is opened from Main menu → Libraries instead.
   */
  function findMainMenuButton(root = document) {
    const direct = firstVisible(
      [
        'button[aria-label="Main menu"]',
        'button[aria-haspopup="menu"][aria-label="Main menu"]',
        'button[aria-label="主菜单"]',
        'button[aria-haspopup="menu"][aria-label*="main menu" i]',
      ],
      root,
      (el) => !isInsideDialog(el),
    );
    if (direct) return direct;
    return (
      all('button[aria-haspopup="menu"], [role="button"][aria-haspopup="menu"]', root).find(
        (el) =>
          isVisible(el) &&
          !isInsideDialog(el) &&
          /main menu|主菜单/i.test(`${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`),
      ) || null
    );
  }

  /**
   * The "Libraries" item inside the open Main menu. Only real menu items
   * (role=menuitem*) are considered, so group labels such as the "Libraries"
   * heading in the Assets-panel filter menu can never be clicked.
   */
  function findMainMenuLibrariesItem(root = document) {
    const items = all(
      '[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="menu"] [role="menuitemcheckbox"]',
      root,
    ).filter((el) => isVisible(el) && !isInsideDialog(el));
    return (
      items.find((el) => {
        const t = lc(el.textContent);
        return t === 'libraries' || t === 'library' || t === '资源库' || t === '库';
      }) || null
    );
  }

  function dialogScore(el) {
    if (!isVisible(el)) return -1;
    const text = lc(el.innerText || el.textContent);
    let score = 0;
    if (el.querySelector('[role="tab"]')) score += 4;
    if (SWITCH_LABEL_RE.test(text)) score += 3;
    if (/update all|no updates|up to date|caught up|manage libraries|updates/.test(text)) score += 2;
    if (/librar/.test(text)) score += 1;
    return score;
  }

  function findLibrariesDialog() {
    const seen = new Set();
    const candidates = [];
    for (const selector of [
      '[role="dialog"]',
      '[aria-modal="true"]',
      '[class*="library_modal"][class*="modal"]',
      '[class*="library_modal_container"]',
      '[class*="modal_container"]',
    ]) {
      for (const el of all(selector)) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isVisible(el)) continue;
        // Never pick the little Libraries trigger button itself.
        if (el.matches('button, [role="button"]')) continue;
        candidates.push(el);
      }
    }
    let best = null;
    let bestScore = 0;
    for (const el of candidates) {
      const score = dialogScore(el);
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }
    // Require at least some dialog content to avoid picking unrelated modals
    // such as tooltips or onboarding popovers.
    return bestScore >= 3 ? best : null;
  }

  function findTextElement(root, regex) {
    if (!root) return null;
    const nodes = all('label, i18n-text, span, p, div, strong', root).filter(
      (el) =>
        isVisible(el) &&
        regex.test(norm(el.textContent)) &&
        norm(el.textContent).length <= 120,
    );
    nodes.sort((a, b) => {
      const len = norm(a.textContent).length - norm(b.textContent).length;
      if (len !== 0) return len;
      return a.querySelectorAll('*').length - b.querySelectorAll('*').length;
    });
    return nodes[0] || null;
  }

  function readChecked(control) {
    if (!control) return null;
    if (control instanceof HTMLInputElement) return !!control.checked;
    if (control.hasAttribute('aria-checked')) return control.getAttribute('aria-checked') === 'true';
    if (control.hasAttribute('data-state')) return control.getAttribute('data-state') === 'checked';
    if (control.hasAttribute('aria-selected')) return control.getAttribute('aria-selected') === 'true';
    return null;
  }

  function resolveSwitchParts(dialog) {
    const textEl = findTextElement(dialog, SWITCH_LABEL_RE);
    if (!textEl) return { textEl: null, control: null, clickable: null };

    const controls = [
      'input[type="checkbox"]',
      '[role="switch"]',
      '[role="checkbox"]',
      'button[aria-checked]',
    ];

    // 1. An explicit label[for] association. Real Figma skins its native
    //    checkbox with a hidden <input type="checkbox"> (zero-size / opacity 0)
    //    whose id is the label's `for` target — it is still the real control
    //    and its `.checked` reflects the switch state.
    const label = textEl.closest('label') || textEl.closest('label[for]');
    if (label?.htmlFor) {
      const byFor = document.getElementById(label.htmlFor);
      if (byFor && (byFor instanceof HTMLInputElement || controls.some((sel) => byFor.matches(sel)))) {
        return { textEl, control: byFor, clickable: label, label };
      }
    }

    // 2. Nearest control (visible preferred, hidden native input accepted) in
    //    up to six ancestor containers.
    const findControl = (scope) => {
      for (const sel of controls) {
        const hit = all(sel, scope).find((el) => isVisible(el));
        if (hit) return hit;
      }
      for (const sel of controls) {
        const any = all(sel, scope)[0];
        if (any) return any;
      }
      return null;
    };
    let scope = textEl;
    for (let depth = 0; depth < 6 && scope && scope !== dialog.parentElement; depth++) {
      if (scope !== textEl) {
        const found = findControl(scope);
        if (found) {
          // Clicking the <label> is the most reliable way to toggle Figma's
          // custom checkbox when a plain `input.click()` is ignored.
          return { textEl, control: found, clickable: label || scope, label: label || null };
        }
      }
      if (scope.tagName === 'LABEL') {
        const nested = findControl(scope);
        if (nested) return { textEl, control: nested, clickable: scope, label: scope };
      }
      scope = scope.parentElement;
    }

    // 3. No semantic control: click the label / nearest wrapper.
    return { textEl, control: null, clickable: label || textEl.parentElement || textEl, label: label || null };
  }

  function refindSwitch(dialog) {
    const fresh = findLibrariesDialog() || dialog;
    return { dialog: fresh, ...resolveSwitchParts(fresh) };
  }

  function buttonLabel(el) {
    return norm(el.textContent || el.getAttribute('aria-label') || '');
  }

  function findUpdateButtons(dialog) {
    if (!dialog) return { updateAll: null, items: [], enabledAll: false, enabledItems: [] };
    const raw = all('button, [role="button"]', dialog).filter((el) => isVisible(el));

    const mapped = raw.map((el) => {
      const label = buttonLabel(el);
      return { el, label, low: label.toLowerCase(), disabled: isDisabled(el) };
    });

    const updateAll =
      mapped.find((b) => /^(update all|全部更新|更新全部|全部更新|update all \()/i.test(b.low)) ||
      mapped.find((b) => /^update all\b/i.test(b.low)) ||
      null;

    const items = mapped.filter((b) => {
      if (b === updateAll) return false;
      if (/update all/i.test(b.low)) return false;
      return /^update(\s*\(\d+\)|\s+\d+)?$/.test(b.low) || /^更新(\s*\(\d+\)|\s+\d+)?$/.test(b.low);
    });

    return {
      updateAll,
      items,
      enabledAll: !!updateAll && !updateAll.disabled,
      enabledItems: items.filter((b) => !b.disabled),
    };
  }

  function enabledCount(state) {
    if (!state) return 0;
    return state.enabledItems.length + (state.enabledAll ? 1 : 0);
  }

  function pendingInfo(state) {
    const itemCount = state.enabledItems.length;
    const allEnabled = state.enabledAll;
    return {
      pendingCount: itemCount > 0 ? itemCount : allEnabled ? 1 : 0,
      pendingItems: itemCount,
      updateAllAvailable: allEnabled,
      updateAllLabel: state.updateAll ? state.updateAll.label : '',
    };
  }

  function signatureOf(dialog) {
    if (!dialog) return 'no-dialog';
    const st = findUpdateButtons(dialog);
    const labels = [];
    if (st.updateAll) labels.push(`all:${st.updateAll.label}:${st.updateAll.disabled}`);
    for (const item of st.items) labels.push(`item:${item.label}:${item.disabled}`);
    return `${labels.join('|')}::${norm(dialog.innerText || '').length}`;
  }

  /**
   * Visible live-region texts on the page. Real Figma reports library update
   * progress ("Updating assets 21 / 26") and completion ("Successfully updated
   * assets") outside the Libraries dialog, after the dialog has closed.
   */
  function readUpdateStatus() {
    const texts = [];
    for (const el of all('[role="status"], [role="alert"], [aria-live]')) {
      if (!isVisible(el)) continue;
      const t = norm(el.innerText || el.getAttribute('aria-label') || '');
      if (t && !texts.includes(t)) texts.push(t);
    }
    const updating = texts.find((t) => UPDATE_PROGRESS_RE.test(t)) || '';
    const success = texts.find((t) => UPDATE_SUCCESS_RE.test(t)) || '';
    return { texts, updating, success };
  }

  function applyStatusToRuntime(st) {
    if (!st) return;
    if (st.updating) runtime.statusText = st.updating;
    else if (st.success) runtime.statusText = st.success;
  }

  function publicUnsaved(info) {
    if (!info || !info.found) return { found: false };
    return {
      found: true,
      kind: info.kind || 'unsaved',
      text: info.text || '',
      tag: info.tag || '',
      role: info.role || '',
    };
  }

  function unsavedMessage(info) {
    const p = publicUnsaved(info);
    const text = p.text;
    if (p.kind === 'connection_saving') {
      return text ? `检测到 Figma 保存连接异常：${text}` : '检测到 Figma 保存连接异常。';
    }
    return text ? `检测到 Figma 未保存提示：${text}` : '检测到 Figma 文件存在未保存的更改。';
  }

  /**
   * Find a visible Figma "unsaved changes" dialog / banner / status / toast.
   * Read-only: never clicks or dismisses anything.
   */
  function readUnsavedState() {
    const selectors = [
      '[role="alertdialog"]',
      '[role="dialog"]',
      '[role="alert"]',
      '[role="status"]',
      '[aria-live]',
      '[aria-label*="unsaved" i]',
      '[aria-label*="saving" i]',
      '[aria-label*="未保存"]',
      '[aria-label*="保存" i]',
      '[data-testid*="save" i]',
      '[data-testid*="toast" i]',
      '[class*="toast" i]',
      '[class*="banner" i]',
      '[class*="unsaved" i]',
      '[class*="save_status" i]',
      '[class*="saveStatus" i]',
      '[class*="save-status" i]',
      '[class*="notification" i]',
    ];
    const seen = new Set();
    let best = null;
    for (const selector of selectors) {
      for (const el of all(selector)) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isVisible(el)) continue;
        const role = lc(el.getAttribute('role') || '');
        const aria = norm(el.getAttribute('aria-label') || '');
        const rawText = norm(el.innerText || el.textContent || '');
        const text = rawText || aria;
        if (!text) continue;
        if (!UNSAVED_RE.test(text) && !UNSAVED_RE.test(aria)) continue;
        const isDialog = role === 'dialog' || role === 'alertdialog';
        const matched = (aria && UNSAVED_RE.test(aria) ? aria : text).slice(0, 320);
        const unable = UNSAVED_UNABLE_RE.test(text) || UNSAVED_UNABLE_RE.test(aria);
        const connSaving = CONNECTION_SAVING_RE.test(text) || CONNECTION_SAVING_RE.test(aria);
        const kind = unable ? 'unable_to_leave' : connSaving ? 'connection_saving' : 'unsaved';
        const candidate = {
          found: true,
          kind,
          text: matched,
          tag: el.tagName.toLowerCase(),
          role,
          el,
        };
        if (!best) {
          best = candidate;
          continue;
        }
        const rank = (c) => (c.role === 'dialog' || c.role === 'alertdialog' ? 3 : c.kind === 'connection_saving' ? 2 : 1);
        // Prefer an actual dialog over a nested status/toast, then a save
        // connection notice (it explains why the file cannot be saved), then
        // shorter text.
        if (rank(candidate) !== rank(best)) {
          if (rank(candidate) > rank(best)) best = candidate;
          continue;
        }
        if (candidate.text.length < best.text.length) best = candidate;
      }
    }
    return best || { found: false };
  }

  /**
   * Safely acknowledge ONLY the informational "Unable to leave document" modal
   * (its sole action is OK; Figma keeps saving in the background). Never clicks
   * Discard / Don't save / Leave. Used when a deferred file is re-checked.
   */
  function acknowledgeUnsavedNotice() {
    const stateInfo = readUnsavedState();
    if (!stateInfo.found) {
      return { ok: true, found: false, cleared: true, clicked: false, message: '当前没有未保存提示。' };
    }
    if (stateInfo.kind !== 'unable_to_leave' || !stateInfo.el) {
      return {
        ok: false,
        found: true,
        cleared: false,
        clicked: false,
        unsaved: publicUnsaved(stateInfo),
        message: '检测到需要手动处理的未保存提示，未点击任何按钮。',
      };
    }
    const buttons = all('button, [role="button"]', stateInfo.el)
      .filter(isVisible)
      .map((el) => ({ el, label: buttonLabel(el).trim() }));
    const safe = buttons.find((b) => UNSAVED_SAFE_OK_RE.test(b.label));
    if (!safe) {
      return {
        ok: false,
        found: true,
        cleared: false,
        clicked: false,
        unsaved: publicUnsaved(stateInfo),
        message: '未找到可安全关闭「Unable to leave document」提示的 OK 按钮。',
      };
    }
    clickEl(safe.el);
    return {
      ok: true,
      found: true,
      cleared: true,
      clicked: true,
      clickedLabel: safe.label,
      message: '已关闭 Figma 的「Unable to leave document」提示（未放弃任何更改）。',
    };
  }

  function checkUnsaved() {
    return publicUnsaved(readUnsavedState());
  }

  /**
   * Wait while Figma is still applying updates (live region says "Updating …").
   * Returns immediately when no update status is visible at all.
   */
  async function waitForUpdateStatusIdle(maxMs) {
    const start = Date.now();
    let sawUpdating = false;
    let lastText = '';
    while (Date.now() - start < maxMs) {
      const u = readUnsavedState();
      if (u.found) {
        return {
          idle: false,
          unsaved: true,
          unsavedInfo: publicUnsaved(u),
          sawUpdating,
          sawSuccess: false,
          lastText: u.text,
          waitedMs: Date.now() - start,
        };
      }
      const st = readUpdateStatus();
      applyStatusToRuntime(st);
      if (st.updating) {
        sawUpdating = true;
        lastText = st.updating;
        await sleep(DEFAULTS.pollMs);
        continue;
      }
      if (st.success) {
        return { idle: true, sawUpdating, sawSuccess: true, lastText: st.success, waitedMs: Date.now() - start };
      }
      if (sawUpdating) {
        return { idle: true, sawUpdating, sawSuccess: false, lastText, waitedMs: Date.now() - start };
      }
      return { idle: true, sawUpdating: false, sawSuccess: false, lastText: '', waitedMs: Date.now() - start };
    }
    const st = readUpdateStatus();
    return { idle: false, sawUpdating, sawSuccess: !!st.success, lastText: st.success || lastText, waitedMs: Date.now() - start };
  }

  /* ------------------------------------------------------------------ */
  /* Steps                                                               */
  /* ------------------------------------------------------------------ */

  /** True when the page is Figma's login page or its signed-out file viewer. */
  function looksSignedOutPage() {
    if (/^\/(login|signup|logout|auth)(\/|$)/i.test(location.pathname)) return true;
    if (
      firstVisible([
        'input[name="email"]',
        'input[type="email"]',
        'input[name="password"]',
        'input[type="password"]',
      ])
    ) {
      return true;
    }
    return SIGNED_OUT_RE.test((document.body?.innerText || '').slice(0, 6000));
  }

  function inspect() {
    const href = location.href;
    const host = location.hostname;
    const path = location.pathname;
    const nav = getNavBar();

    if (!/(^|\.)figma\.com$/i.test(host)) {
      return { state: 'loading', reason: 'off_figma', href };
    }

    const loginInput = firstVisible([
      'input[name="email"]',
      'input[type="email"]',
      'input[autocomplete="username"]',
      'input[name="password"]',
    ]);
    const isLoginPath = /^\/(login|signup|logout|auth)(\/|$)/i.test(path);

    if (!nav) {
      if (isLoginPath || loginInput) {
        return { state: 'login_required', href };
      }
      if (findOpenHereButton()) {
        // Figma's "Opened … in Figma app / Open here instead" interstitial.
        return { state: 'loading', reason: 'open_here_interstitial', openHere: true, href };
      }
    }

    // A login form / login URL always means we need to sign in (even if a
    // transient toolbar is visible while the page is still rendering).
    if (isLoginPath) return { state: 'login_required', href };

    const bodyText = (document.body?.innerText || '').slice(0, 6000);
    // Figma also renders a limited, signed-out viewer for public file links:
    // it may briefly show an empty Navigation Bar while loading, then swaps to
    // a Toolbelt layout with a "Sign up to comment, edit, inspect and more."
    // prompt. Treat it as a login wall so LibPilot signs in automatically.
    if (SIGNED_OUT_RE.test(bodyText)) {
      return { state: 'login_required', href, signedOutView: true };
    }

    const unsaved = readUnsavedState();
    if (unsaved.found) {
      return {
        state: 'unsaved',
        reason: 'unsaved_prompt',
        unsaved: publicUnsaved(unsaved),
        href,
        title: document.title,
      };
    }

    if (!nav) {
      if (
        /request access|you don(?:'|’)?t have access|ask for access|no access to this file|this file is private|page not found|not found|没有访问权限|请求访问权限/i.test(
          bodyText,
        )
      ) {
        return { state: 'no_access', reason: 'no_access_page', href };
      }
      return { state: 'loading', href };
    }

    const kind = editorKind();
    if (kind === 'unsupported') {
      return { state: 'unsupported_editor', editor: kind, href, title: document.title };
    }

    return {
      state: 'editor_ready',
      editor: kind,
      href,
      title: document.title,
      hasAssets: !!findAssetsButton(),
      hasLibraries: !!findLibrariesButton(),
    };
  }

  /**
   * Compact read-only snapshot of what is on the page, used to tell "the
   * editor never finished loading / the connection is unstable" apart from a
   * real Figma UI change (e.g. the left rail never rendered its Assets entry).
   */
  function pageDiagnostics() {
    const text = norm(document.body?.innerText || '');
    const head = text.slice(0, 4000);
    const buttons = all('button, [role="tab"], [role="button"]')
      .filter(isVisible)
      .map((el) => norm(el.getAttribute('aria-label') || el.textContent || ''))
      .filter((t) => t && t.length <= 30);
    const dialogs = all('[role="dialog"], [role="alertdialog"]')
      .filter(isVisible)
      .map((d) => norm(d.innerText || '').slice(0, 140));
    const notices = all('[role="status"], [role="alert"]')
      .filter(isVisible)
      .map((d) => norm(d.innerText || d.getAttribute('aria-label') || ''))
      .filter((t) => t && t.length > 2)
      .slice(0, 4);
    return {
      hasNav: !!getNavBar(),
      mainMenu: !!findMainMenuButton(),
      mainMenuLibraries: !!findMainMenuLibrariesItem(),
      online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
      visibility: document.visibilityState || '',
      loading: /\bloading\b|taking longer than expected|\bopening\b|正在加载|请稍候|正在打开|fetching/i.test(head),
      connectionIssue: /connection issue|trying to reconnect|\breconnect|offline|unable to connect|连接问题|重新连接|网络/i.test(head),
      buttonCount: buttons.length,
      buttons: Array.from(new Set(buttons)).slice(0, 24),
      dialogs: dialogs.slice(0, 3),
      notices,
      text: text.slice(0, 240),
    };
  }

  /** One-line, log-friendly summary of `pageDiagnostics()`. */
  function formatDiagnostics(diag) {
    if (!diag) return '';
    const parts = [
      `在线=${diag.online === false ? '否' : '是'}`,
      `工具栏=${diag.hasNav ? '有' : '无'}`,
      ...(typeof diag.mainMenu === 'boolean'
        ? [`Main menu=${diag.mainMenu ? (diag.mainMenuLibraries ? '有(含 Libraries)' : '有') : '无'}`]
        : []),
      `加载态=${diag.loading ? '是' : '否'}`,
      `连接异常=${diag.connectionIssue ? '是' : '否'}`,
      `可见按钮(${diag.buttonCount ?? (diag.buttons || []).length})`,
    ];
    const buttons = (diag.buttons || []).slice(0, 14).join(' / ');
    if (buttons) parts.push(buttons);
    if (diag.notices?.length) parts.push(`状态提示=${diag.notices.join(' | ').slice(0, 180)}`);
    if (diag.dialogs?.length) parts.push(`弹窗=${diag.dialogs.join(' | ').slice(0, 180)}`);
    if (diag.visibility && diag.visibility !== 'visible') parts.push(`页面可见性=${diag.visibility}`);
    return parts.join('；');
  }

  /**
   * True when the editor chrome is on screen but the page clearly has not
   * finished loading (or the connection is broken), so a missing Assets /
   * Libraries entry is NOT evidence of a Figma UI redesign.
   */
  function diagnosticsLookUnfinished(diag) {
    if (!diag) return false;
    if (diag.online === false) return true;
    if (diag.connectionIssue) return true;
    if (!diag.hasNav) return true;
    if (diag.loading) return true;
    if (typeof diag.buttonCount === 'number' && diag.buttonCount <= 2) return true;
    return false;
  }

  /**
   * Wait until a control that opens "Manage libraries" is available.
   *
   * Fast path: Figma shows a "Review library updates" button (bottom of the
   * left rail, with a blue badge; or the Assets-panel header) that opens
   * "Manage libraries → Updates" directly — no need to open the Assets panel.
   * Files without pending updates have no badge button; then the Assets panel's
   * "Libraries" button is used (opening the Assets panel only if it is closed).
   * On newer Figma layouts the Assets panel header has no "Libraries" button
   * anymore (only a "Libraries and settings" filter menu + "Add more
   * libraries"); the dialog is opened from Main menu → Libraries instead.
   */
  async function waitForLibrariesTrigger(logs, opts) {
    const startedAt = Date.now();
    const deadline = startedAt + (opts.assetsTimeoutMs ?? DEFAULTS.assetsTimeoutMs);
    let clickedAssets = false;
    let clickedAssetsAt = 0;
    let sawAssets = false;
    let firstSeenAssetsAt = 0;
    let openHereClicked = false;
    let lastAuthCheck = 0;
    let mainMenuAttemptAt = 0;
    let mainMenuAttempts = 0;
    let mainMenuNoItemLogged = false;
    const looksSignedOut = () => looksSignedOutPage();

    /**
     * Fallback for newer Figma layouts: open Main menu and click its
     * "Libraries" item, then wait for the Manage libraries dialog to appear.
     * Returns true as soon as the dialog is on screen.
     */
    const tryMainMenuLibraries = async () => {
      if (findLibrariesDialog()) return true;
      const now = Date.now();
      if (now - mainMenuAttemptAt < 2200) return false;
      const menuButton = findMainMenuButton();
      if (!menuButton) return false;
      let item = findMainMenuLibrariesItem();
      if (!item) {
        if (menuButton.getAttribute('aria-expanded') === 'true') {
          // Some other menu is open (e.g. a filter menu): close it first.
          pressEscape(menuButton);
          await sleep(150);
        }
        clickEl(menuButton);
        const until = Date.now() + 900;
        while (Date.now() < until) {
          if (readUnsavedState().found || findLibrariesDialog()) break;
          item = findMainMenuLibrariesItem();
          if (item) break;
          await sleep(100);
        }
      }
      if (!item) {
        mainMenuAttemptAt = Date.now();
        if (!mainMenuNoItemLogged && sawAssets) {
          mainMenuNoItemLogged = true;
          logs.push('已打开 Main menu，但没有找到 Libraries 菜单项。');
        }
        if (menuButton.isConnected && menuButton.getAttribute('aria-expanded') === 'true') {
          pressEscape(menuButton);
        }
        return false;
      }
      mainMenuNoItemLogged = false;
      mainMenuAttempts += 1;
      if (mainMenuAttempts === 1) {
        logs.push('通过 Main menu → Libraries 打开 Libraries 弹窗…');
      }
      mainMenuAttemptAt = Date.now();
      clickEl(item);
      const waitUntil = Date.now() + 1600;
      while (Date.now() < waitUntil) {
        if (findLibrariesDialog()) return true;
        if (readUnsavedState().found) return false;
        await sleep(100);
      }
      return !!findLibrariesDialog();
    };

    while (Date.now() < deadline) {
      const unsaved = readUnsavedState();
      if (unsaved.found) {
        return {
          ok: false,
          state: 'unsaved',
          unsaved: publicUnsaved(unsaved),
          message: unsavedMessage(unsaved),
        };
      }
      if (findLibrariesDialog()) return { ok: true, alreadyOpen: true };

      // Session expired mid-run: Figma swaps the editor for its signed-out
      // viewer. Report it as a login wall so the dashboard can sign in again.
      if (Date.now() - lastAuthCheck >= 700) {
        lastAuthCheck = Date.now();
        if (looksSignedOut()) {
          return {
            ok: false,
            state: 'login_required',
            loginWall: true,
            message: '登录状态已失效，需要重新登录 Figma。',
          };
        }
      }

      if (!openHereClicked) {
        const openHere = findOpenHereButton();
        if (openHere) {
          openHereClicked = true;
          logs.push('检测到「Open here instead」提示，点击改用浏览器打开…');
          clickEl(openHere);
          await sleep(200);
          continue;
        }
      }

      const direct = findLibrariesButton();
      if (direct) return { ok: true };

      const assets = findAssetsButton();
      if (assets) {
        if (!sawAssets) {
          sawAssets = true;
          firstSeenAssetsAt = Date.now();
        }
        const panelOpen = isAssetsPanelOpen();
        if (!panelOpen && !clickedAssets && assets.getAttribute('aria-expanded') !== 'true') {
          // Give a restoring Assets panel a beat to render its header before
          // clicking (clicking an already-open Assets button would close it).
          if (Date.now() - firstSeenAssetsAt >= 200) {
            logs.push('打开 Assets 面板…');
            clickEl(assets);
            clickedAssets = true;
            clickedAssetsAt = Date.now();
            await sleep(120);
            continue;
          }
        }
      }

      // Older Figma layouts have a "Libraries" button in the Assets panel
      // header (found by findLibrariesButton() on the next poll); give it a
      // short grace period before falling back to Main menu → Libraries.
      const assetsSettled = sawAssets
        ? clickedAssets
          ? Date.now() - clickedAssetsAt >= 600
          : Date.now() - firstSeenAssetsAt >= 800
        : Date.now() - startedAt >= 1500;
      if (assetsSettled && (await tryMainMenuLibraries())) {
        return { ok: true, alreadyOpen: true };
      }
      await sleep(DEFAULTS.pollMs);
    }

    if (findLibrariesButton() || findLibrariesDialog()) return { ok: true };

    if (looksSignedOut()) {
      return {
        ok: false,
        state: 'login_required',
        loginWall: true,
        message: '登录状态已失效，需要重新登录 Figma。',
      };
    }

    const bodyText = document.body?.innerText || '';
    if (/view only|can view|read-only|仅查看|只能查看|request edit access/i.test(bodyText)) {
      return {
        ok: false,
        state: 'no_access',
        message: '这个文件只有查看权限，无法检查或应用 Library 更新。请向文件所有者申请编辑权限。',
      };
    }
    const diag = pageDiagnostics();
    logs.push(`页面诊断：${formatDiagnostics(diag)}`);
    if (!sawAssets && diagnosticsLookUnfinished(diag)) {
      // The rail never rendered its Assets / Libraries entry, and the page
      // itself still looks like it is loading (or its connection dropped).
      // This is a slow / unstable load, not a Figma UI redesign: report it as
      // loading_timeout so the dashboard can reload and retry instead of
      // failing with a misleading "找不到 Assets 面板入口".
      const waitedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const hiddenNote = diag.visibility && diag.visibility !== 'visible' ? '，Figma 标签页不在前台' : '';
      return {
        ok: false,
        state: 'loading_timeout',
        noAssets: true,
        diagnostics: diag,
        message: `Figma 编辑器界面还没有加载出 Assets / Libraries 入口（已等待 ${waitedSec} 秒${
          diag.connectionIssue || diag.online === false ? '，页面提示连接异常' : hiddenNote
        }）。可能是加载较慢或网络异常，不是 Figma 界面改版。`,
      };
    }
    if (!sawAssets) {
      return {
        ok: false,
        state: 'ui_changed',
        noAssets: true,
        diagnostics: diag,
        message: '找不到 Assets 面板入口。Figma 界面可能已改版，或当前账号只有查看权限。',
      };
    }
    return {
      ok: false,
      state: 'ui_changed',
      diagnostics: diag,
      message:
        'Assets 面板已展开，但找不到 Libraries 入口（也已尝试 Main menu → Libraries）。Figma 界面可能已改版。',
    };
  }

  async function ensureLibrariesOpen(logs, opts) {
    let dialog = findLibrariesDialog();
    if (dialog) return { dialog, unsaved: null };
    let u = readUnsavedState();
    if (u.found) return { dialog: null, unsaved: u };

    let button = findLibrariesButton();
    if (!button) {
      // The panel may still be animating in.
      const until = Date.now() + 1500;
      while (Date.now() < until && !button) {
        await sleep(150);
        u = readUnsavedState();
        if (u.found) return { dialog: null, unsaved: u };
        button = findLibrariesButton();
      }
    }
    if (!button) return { dialog: null, unsaved: null };

    const waitDialog = async (waitMs) => {
      const until = Date.now() + waitMs;
      while (Date.now() < until) {
        const cur = readUnsavedState();
        if (cur.found) return { dialog: null, unsaved: cur };
        dialog = findLibrariesDialog();
        if (dialog) return { dialog, unsaved: null };
        await sleep(150);
      }
      const cur = readUnsavedState();
      if (cur.found) return { dialog: null, unsaved: cur };
      return { dialog: findLibrariesDialog(), unsaved: null };
    };

    logs.push(`打开 Libraries 弹窗（${norm(button.getAttribute('aria-label') || button.textContent) || 'Libraries'}）…`);
    clickEl(button);
    let res = await waitDialog(Math.min(2800, opts.modalTimeoutMs ?? DEFAULTS.modalTimeoutMs));
    if (res.unsaved || res.dialog) return res;

    logs.push('直接点击未打开，尝试键盘 Enter…');
    pressEnter(button);
    res = await waitDialog(2000);
    if (res.unsaved || res.dialog) return res;

    // One more try via the icon, with pointer events only.
    logs.push('尝试点击 Libraries 图标…');
    const icon = button.querySelector('svg') || button;
    clickEl(icon);
    res = await waitDialog(2000);
    return res;
  }

  async function ensureUpdatesTab(dialog, logs, opts) {
    const deadline = Date.now() + (opts.tabTimeoutMs ?? DEFAULTS.tabTimeoutMs);
    let tabs = [];
    while (Date.now() < deadline) {
      const u = readUnsavedState();
      if (u.found) {
        return {
          ok: false,
          reason: 'unsaved',
          unsaved: publicUnsaved(u),
          message: unsavedMessage(u),
          dialog: findLibrariesDialog() || dialog,
        };
      }
      const root = findLibrariesDialog() || dialog;
      tabs = all('[role="tab"]', root).filter((el) => isVisible(el));
      if (tabs.length > 0) break;
      await sleep(150);
    }
    if (tabs.length === 0) {
      return { ok: false, reason: 'tabs_missing', dialog: findLibrariesDialog() || dialog };
    }

    const findTab = () => {
      const root = findLibrariesDialog() || dialog;
      return (
        all('[role="tab"]', root)
          .filter((el) => isVisible(el))
          .find((el) => {
            const t = lc(el.textContent);
            return t === 'updates' || t.startsWith('updates') || /^更新/.test(t);
          }) || null
      );
    };

    let tab = findTab();
    if (!tab) {
      return { ok: false, reason: 'updates_tab_missing', dialog: findLibrariesDialog() || dialog };
    }

    const selected = (el) =>
      el.getAttribute('aria-selected') === 'true' || el.getAttribute('data-state') === 'active';

    if (selected(tab)) {
      logs.push('Updates 标签已选中。');
      return { ok: true, dialog: findLibrariesDialog() || dialog };
    }

    logs.push('切换到 Updates 标签…');
    clickEl(tab);
    const until = Date.now() + 1400;
    while (Date.now() < until) {
      await sleep(150);
      tab = findTab();
      if (tab && selected(tab)) break;
    }
    // Some tab implementations don't expose aria-selected; let the panel settle
    // and let update detection confirm what is actually rendered.
    await sleep(350);
    const u = readUnsavedState();
    if (u.found) {
      return {
        ok: false,
        reason: 'unsaved',
        unsaved: publicUnsaved(u),
        message: unsavedMessage(u),
        dialog: findLibrariesDialog() || dialog,
      };
    }
    return { ok: true, dialog: findLibrariesDialog() || dialog };
  }

  /**
   * Wait until the Updates list is no longer showing its "Loading / It's taking
   * longer than expected…" state. Returns { ok: true } once loaded, or
   * { ok: false, reason: 'loading_timeout' | 'dialog_closed' }.
   */
  async function waitForUpdatesListLoaded(dialog, maxMs) {
    const start = Date.now();
    for (;;) {
      const u = readUnsavedState();
      if (u.found) return { ok: false, reason: 'unsaved', unsaved: publicUnsaved(u) };
      const root = findLibrariesDialog() || dialog;
      if (!root) return { ok: false, reason: 'dialog_closed' };
      if (readUpdateStatus().updating) {
        if (Date.now() - start >= maxMs) return { ok: false, reason: 'loading_timeout' };
        await sleep(DEFAULTS.pollMs);
        continue;
      }
      if (!LOADING_RE.test(norm(root.innerText || ''))) return { ok: true };
      if (Date.now() - start >= maxMs) return { ok: false, reason: 'loading_timeout' };
      await sleep(DEFAULTS.pollMs);
    }
  }

  async function ensureAllPagesOn(dialog, logs, opts) {
    const earlyUnsaved = readUnsavedState();
    if (earlyUnsaved.found) return 'unsaved';
    let parts = refindSwitch(dialog);
    const loadTimeout = opts.updatesLoadingTimeoutMs ?? DEFAULTS.updatesLoadingTimeoutMs;
    // The dialog footer may still be mounting right after the dialog opens.
    const mountUntil = Date.now() + 1500;
    while (!parts.textEl && Date.now() < mountUntil) {
      await sleep(100);
      if (readUnsavedState().found) return 'unsaved';
      parts = refindSwitch(dialog);
      dialog = parts.dialog;
    }
    if (!parts.textEl) {
      logs.push('未找到「Show updates for all pages」开关，继续检查更新。');
      return 'not_found';
    }

    // Real Figma renders the switch (and an enabled-looking "Update all")
    // while the Updates list is still loading, but ignores clicks on the
    // switch until that load finishes ("Loading / It's taking longer than
    // expected…"). Loading can take much longer than a few seconds on big
    // files, so wait until it really finishes before toggling.
    logs.push('等待 Updates 列表加载完成…');
    const loaded = await waitForUpdatesListLoaded(dialog, loadTimeout);
    if (!loaded.ok) {
      dialog = findLibrariesDialog() || dialog;
      if (loaded.reason === 'unsaved') {
        logs.push('检测到 Figma 未保存提示，停止操作该文件。');
        return 'unsaved';
      }
      if (loaded.reason === 'dialog_closed') {
        logs.push('Libraries 弹窗在加载更新列表时被关闭。');
        return 'dialog_closed';
      }
      logs.push(`Updates 列表仍在加载（已等待 ${Math.round(loadTimeout / 1000)} 秒）。`);
      return 'loading_timeout';
    }
    parts = refindSwitch(dialog);
    dialog = parts.dialog;

    const checked = readChecked(parts.control);
    if (checked === true) {
      logs.push('「Show updates for all pages」已开启。');
      return 'on';
    }

    const tryToggle = async (target, waitMs) => {
      if (!target) return false;
      if (readUnsavedState().found) return 'unsaved';
      clickEl(target);
      const until = Date.now() + waitMs;
      while (Date.now() < until) {
        await sleep(80);
        if (readUnsavedState().found) return 'unsaved';
        parts = refindSwitch(dialog);
        dialog = parts.dialog;
        if (readChecked(parts.control) === true) return true;
      }
      return false;
    };

    if (parts.control) {
      logs.push('开启「Show updates for all pages」…');
      const hiddenInput = parts.control instanceof HTMLInputElement && !isVisible(parts.control);
      const fallback = parts.label || parts.clickable;
      const attempts =
        hiddenInput && fallback && fallback !== parts.control
          ? [fallback, parts.control]
          : [parts.control, fallback].filter(Boolean);
      for (let i = 0; i < attempts.length; i++) {
        if (i > 0) logs.push('开关状态未变化，换一种点击方式…');
        const toggled = await tryToggle(attempts[i], 650);
        if (toggled === 'unsaved') return 'unsaved';
        if (toggled) {
          logs.push('已开启「Show updates for all pages」。');
          return 'on';
        }
      }
      if (readUnsavedState().found) return 'unsaved';
      const finalChecked = readChecked(refindSwitch(dialog).control);
      if (finalChecked === false) {
        logs.push('警告：未能开启「Show updates for all pages」，只检查当前页可见的更新。');
        return 'off';
      }
      return 'unknown';
    }

    // No semantic control at all: click the label and hope it toggles.
    logs.push('开关缺少可读状态，点击标签文字尝试开启…');
    clickEl(parts.clickable || parts.textEl);
    await sleep(500);
    if (readUnsavedState().found) return 'unsaved';
    logs.push('无法确认「Show updates for all pages」是否已开启。');
    return 'unknown';
  }

  async function detectPending(dialog, logs, opts) {
    const baseTimeout = opts.updatesDetectTimeoutMs ?? DEFAULTS.updatesDetectTimeoutMs;
    const loadingTimeout = opts.updatesLoadingTimeoutMs ?? DEFAULTS.updatesLoadingTimeoutMs;
    const grace = opts.updatesGraceMs ?? DEFAULTS.updatesGraceMs;
    const emptyGrace = opts.emptyGraceMs ?? DEFAULTS.emptyGraceMs;
    const start = Date.now();
    // While Figma is loading the list (or applying updates in the background)
    // keep extending the deadline, up to the loading cap. Only count actual
    // "unknown UI" time against the shorter detection timeout.
    const hardDeadline = start + Math.max(baseTimeout, loadingTimeout);
    let deadline = Math.min(start + baseTimeout, hardDeadline);
    const extendWhileBusy = () => {
      deadline = Math.max(deadline, Math.min(hardDeadline, Date.now() + Math.max(baseTimeout, 15000)));
    };
    let emptySince = 0;
    let quietSince = 0;
    let sawLoading = false;
    let busyNow = false;

    while (Date.now() < deadline) {
      const u = readUnsavedState();
      if (u.found) return { kind: 'unsaved', unsaved: publicUnsaved(u) };
      const root = findLibrariesDialog() || dialog;
      if (!root) {
        return { kind: 'dialog_closed' };
      }

      // A previous "Update all" may still be applying in the background: the
      // list is stale until Figma finishes. Wait for "Updating …" to settle and
      // for the "Successfully updated assets" toast to clear before trusting
      // the rows (otherwise verification reports phantom pending updates).
      const upd = readUpdateStatus();
      if (upd.updating) {
        emptySince = 0;
        quietSince = 0;
        sawLoading = true;
        busyNow = true;
        extendWhileBusy();
        await sleep(DEFAULTS.pollMs);
        continue;
      }

      const text = norm(root.innerText || '');
      const loading = LOADING_RE.test(text);

      // While the list is loading Figma keeps an enabled-looking "Update all"
      // button with zero rows; never treat that as pending updates. Slow
      // loading is NOT a changed UI — keep waiting for Figma.
      if (loading) {
        emptySince = 0;
        quietSince = 0;
        sawLoading = true;
        busyNow = true;
        extendWhileBusy();
        await sleep(DEFAULTS.pollMs);
        continue;
      }
      busyNow = false;

      const state = findUpdateButtons(root);
      if (state.enabledItems.length > 0) {
        if (upd.success) {
          // "Successfully updated assets" is still on screen; the list may
          // momentarily show the pre-update rows. Wait for the toast to clear.
          emptySince = 0;
          quietSince = 0;
          await sleep(DEFAULTS.pollMs);
          continue;
        }
        // Let React finish painting the list before reading counts.
        await sleep(120);
        const freshRoot = findLibrariesDialog() || root;
        if (!freshRoot) return { kind: 'dialog_closed' };
        const freshText = norm(freshRoot.innerText || '');
        const fresh = findUpdateButtons(freshRoot);
        if (
          fresh.enabledItems.length > 0 &&
          !readUpdateStatus().updating &&
          !LOADING_RE.test(freshText)
        ) {
          return { kind: 'pending', ...pendingInfo(fresh) };
        }
        continue;
      }

      if (EMPTY_RE.test(text)) {
        quietSince = 0;
        emptySince ||= Date.now();
        if (Date.now() - emptySince >= emptyGrace) {
          return { kind: 'empty', detectedBy: 'empty_message' };
        }
        await sleep(DEFAULTS.pollMs);
        continue;
      }

      // Neither loading nor an empty-state message nor any per-item Update
      // button: rows may still be painting, or the UI is unusual. Wait a short
      // grace period before concluding there is nothing to update.
      emptySince = 0;
      quietSince ||= Date.now();
      if (Date.now() - quietSince >= grace) {
        return { kind: 'empty', detectedBy: 'no_update_buttons' };
      }

      await sleep(DEFAULTS.pollMs);
    }

    const waitedMs = Date.now() - start;
    if (busyNow || sawLoading) {
      return { kind: 'loading_timeout', sawLoading, waitedMs };
    }
    return { kind: 'timeout', waitedMs };
  }

  async function prepare(rawOpts = {}) {
    const opts = { ...DEFAULTS, ...rawOpts };
    const logs = [];
    const started = Date.now();
    const base = () => ({ logs, elapsedMs: Date.now() - started, version: VERSION });
    const fail = (state, message, extra = {}) => ({
      ok: false,
      state,
      message,
      pendingCount: 0,
      ...extra,
      ...base(),
    });
    const failUnsaved = (u) =>
      fail('unsaved', unsavedMessage(u), {
        unsaved: publicUnsaved(u),
        dialogOpen: !!findLibrariesDialog(),
      });

    const startUnsaved = readUnsavedState();
    if (startUnsaved.found) {
      logs.push('检测到 Figma 未保存提示，停止检查该文件。');
      return failUnsaved(startUnsaved);
    }
    if (document.visibilityState === 'hidden') {
      // Hidden tab (background tab / minimized or occluded window): the
      // dashboard's visibility shim keeps Figma rendering, timers may be
      // throttled so this can be slower than a visible tab.
      logs.push('Figma 标签页在后台运行（已启用后台渲染兼容，可能比前台稍慢）。');
    }

    // Safety net for Figma's "Opened … in Figma app / Open here instead"
    // interstitial (the dashboard also blocks the desktop bridge per tab).
    if (!getNavBar()) {
      const openHere = findOpenHereButton();
      if (openHere) {
        logs.push('检测到「Open here instead」提示，点击改用浏览器打开…');
        clickEl(openHere);
        const until = Date.now() + 8000;
        while (Date.now() < until && !getNavBar()) {
          const u = readUnsavedState();
          if (u.found) return failUnsaved(u);
          await sleep(150);
        }
      }
    }
    const beforeOpenUnsaved = readUnsavedState();
    if (beforeOpenUnsaved.found) return failUnsaved(beforeOpenUnsaved);
    if (!getNavBar()) {
      if (looksSignedOutPage()) {
        return fail('login_required', '需要登录 Figma。', { loginWall: true });
      }
      return fail('unsupported_editor', '当前页面不是 Figma 编辑器（找不到顶部工具栏）。');
    }
    if (editorKind() === 'unsupported') {
      return fail('unsupported_editor', '这个文件类型（Figma Make / Buzz / Sites）不支持 Library 更新。');
    }

    if (!findLibrariesDialog()) {
      const trigger = await waitForLibrariesTrigger(logs, opts);
      if (!trigger.ok) {
        if (trigger.state === 'unsaved') {
          return fail('unsaved', trigger.message || '检测到 Figma 未保存提示。', {
            unsaved: trigger.unsaved || { found: true },
          });
        }
        return fail(trigger.state, trigger.message, {
          ...(trigger.state === 'login_required' ? { loginWall: true } : {}),
          ...(trigger.noAssets ? { noAssets: true, diagnostics: trigger.diagnostics || null } : {}),
        });
      }
    }

    const opened = await ensureLibrariesOpen(logs, opts);
    if (opened?.unsaved) {
      logs.push('检测到 Figma 未保存提示，停止检查该文件。');
      return failUnsaved(opened.unsaved);
    }
    const dialog = opened?.dialog || null;
    if (!dialog) {
      return fail(
        'ui_changed',
        '找不到或无法打开 Libraries 弹窗。请确认文件可编辑，或 Figma 界面是否已改版。',
      );
    }

    const tab = await ensureUpdatesTab(dialog, logs, opts);
    if (!tab.ok) {
      if (tab.reason === 'unsaved') {
        return fail('unsaved', tab.message || '检测到 Figma 未保存提示。', {
          unsaved: tab.unsaved || { found: true },
        });
      }
      return fail(
        'ui_changed',
        tab.reason === 'updates_tab_missing'
          ? 'Libraries 弹窗里找不到 Updates 标签，无法检查 Library 更新。'
          : 'Libraries 弹窗里没有可识别的标签页，Figma 界面可能已改版。',
        { dialogOpen: !!dialog },
      );
    }
    const dialogAfterTab = tab.dialog;

    const allPages = await ensureAllPagesOn(dialogAfterTab, logs, opts);
    const dialogAfterSwitch = findLibrariesDialog() || dialogAfterTab;
    if (allPages === 'unsaved') {
      const u = readUnsavedState();
      logs.push('检测到 Figma 未保存提示，停止检查该文件。');
      return failUnsaved(u.found ? u : { found: true, text: '' });
    }
    if (allPages === 'dialog_closed') {
      return fail('ui_changed', 'Libraries 弹窗在检查过程中被关闭。', { dialogOpen: false });
    }
    if (allPages === 'loading_timeout') {
      return fail(
        'loading_timeout',
        `Figma 仍在加载 Library 更新列表（已等待 ${Math.round((opts.updatesLoadingTimeoutMs ?? DEFAULTS.updatesLoadingTimeoutMs) / 1000)} 秒）。请稍后重试。`,
        { dialogOpen: true },
      );
    }

    const detected = await detectPending(dialogAfterSwitch, logs, opts);
    if (detected.kind === 'unsaved') {
      logs.push('检测到 Figma 未保存提示，停止检查该文件。');
      return fail('unsaved', unsavedMessage(detected.unsaved || { found: true, text: '' }), {
        unsaved: detected.unsaved || { found: true },
        dialogOpen: !!dialogAfterSwitch,
      });
    }
    if (detected.kind === 'pending') {
      const endUnsaved = readUnsavedState();
      if (endUnsaved.found) return failUnsaved(endUnsaved);
      logs.push(
        `发现 ${detected.pendingCount} 项待更新${detected.updateAllAvailable ? '（Update all 可用）' : ''}。`,
      );
      return {
        ok: true,
        state: 'updates_available',
        pendingCount: detected.pendingCount,
        pendingItems: detected.pendingItems,
        updateAllAvailable: detected.updateAllAvailable,
        updateAllLabel: detected.updateAllLabel,
        allPages,
        dialogOpen: true,
        ...base(),
      };
    }
    if (detected.kind === 'empty') {
      const endUnsaved = readUnsavedState();
      if (endUnsaved.found) return failUnsaved(endUnsaved);
      logs.push('没有待更新的 Library 内容。');
      return {
        ok: true,
        state: 'no_updates',
        pendingCount: 0,
        allPages,
        dialogOpen: true,
        detectedBy: detected.detectedBy,
        ...base(),
      };
    }
    if (detected.kind === 'dialog_closed') {
      return fail('ui_changed', 'Libraries 弹窗在检查过程中被关闭。', { dialogOpen: false });
    }
    if (detected.kind === 'loading_timeout') {
      logs.push('Figma 更新列表仍在加载，未能在限定时间内完成。');
      return fail(
        'loading_timeout',
        `Figma 仍在加载 Library 更新列表（已等待 ${Math.round((detected.waitedMs || 0) / 1000)} 秒）。请稍后重试。`,
        { dialogOpen: true },
      );
    }
    return fail(
      'ui_changed',
      '已进入 Updates 页面，但既没有找到更新按钮，也没有看到“无更新”提示。Figma 界面可能已改版。',
      { dialogOpen: true },
    );
  }

  async function apply(rawOpts = {}) {
    runtime.phase = 'apply';
    runtime.startedAt = Date.now();
    runtime.clicks = 0;
    runtime.totalClicks = 0;
    runtime.pendingCount = 0;
    runtime.statusText = '';
    try {
      return await applyInner(rawOpts);
    } finally {
      runtime.phase = 'idle';
    }
  }

  async function applyInner(rawOpts = {}) {
    const opts = { ...DEFAULTS, ...rawOpts };
    const logs = [];
    const started = Date.now();
    const timeout = opts.applyTimeoutMs;
    const poll = opts.pollMs;
    const base = () => ({ logs, elapsedMs: Date.now() - started, version: VERSION });
    let clicked = 0;
    const unsavedResult = (u, extra = {}) => ({
      ok: false,
      state: 'unsaved',
      clicked,
      cycles: clicked,
      remainingCount: 0,
      unsaved: publicUnsaved(u),
      message: unsavedMessage(u),
      ...extra,
      ...base(),
    });

    const startUnsaved = readUnsavedState();
    if (startUnsaved.found) {
      logs.push('检测到 Figma 未保存提示，停止点击更新。');
      return unsavedResult(startUnsaved);
    }

    let dialog = findLibrariesDialog();
    if (!dialog) {
      return {
        ok: false,
        state: 'modal_not_open',
        clicked: 0,
        cycles: 0,
        remainingCount: 0,
        message: 'Libraries 弹窗不在前台，无法点击 Update all。',
        ...base(),
      };
    }

    for (let cycle = 1; cycle <= 2; cycle++) {
      const cycleUnsaved = readUnsavedState();
      if (cycleUnsaved.found) return unsavedResult(cycleUnsaved);
      dialog = findLibrariesDialog();
      if (!dialog) break;
      const before = findUpdateButtons(dialog);
      const target = before.enabledAll
        ? before.updateAll
        : before.enabledItems[0] || null;
      if (!target) break;

      if (clicked === 0) {
        runtime.totalClicks = before.enabledAll ? 1 : Math.max(1, before.enabledItems.length);
        runtime.pendingCount = enabledCount(before);
      }

      const baseline = signatureOf(dialog);
      const clickStart = Date.now();
      clickEl(target.el);
      clicked++;
      runtime.clicks = clicked;
      runtime.totalClicks = Math.max(runtime.totalClicks, clicked);
      runtime.statusText = '';
      logs.push(`第 ${cycle} 轮：点击「${target.label || 'Update all'}」…`);

      let busySeen = false;
      let stableSince = 0;
      let finished = false;
      let blind = false;
      let dialogGoneSince = 0;
      let successText = '';
      let lastProgressNote = '';
      let lastProgressAt = 0;

      while (Date.now() - clickStart < timeout) {
        await sleep(poll);
        const elapsed = Date.now() - clickStart;
        const loopUnsaved = readUnsavedState();
        if (loopUnsaved.found) {
          logs.push('更新过程中检测到 Figma 未保存提示，停止操作该文件。');
          return unsavedResult(loopUnsaved, { remainingCount: findUpdateButtons(findLibrariesDialog() || dialog).enabledItems.length });
        }
        const root = findLibrariesDialog();
        const upd = readUpdateStatus();

        // Real Figma closes the Libraries dialog right after "Update all" and
        // applies updates asynchronously, showing progress in a live region
        // ("Updating assets 0 / 26" → … → "Successfully updated assets").
        // While that progress is visible the update is NOT finished yet.
        if (upd.updating) {
          busySeen = true;
          stableSince = 0;
          dialogGoneSince = 0;
          successText = '';
          runtime.statusText = upd.updating;
          if (upd.updating !== lastProgressNote && elapsed - lastProgressAt >= 500) {
            lastProgressNote = upd.updating;
            lastProgressAt = elapsed;
            logs.push(`Figma 正在更新：${upd.updating}（已 ${(elapsed / 1000).toFixed(1)} 秒）`);
          }
          continue;
        }

        if (upd.success) {
          successText = upd.success;
          runtime.statusText = successText;
        }

        // Figma's completion message is the authoritative done signal. If the
        // dialog is still open, make sure it agrees (empty state / no rows).
        if (successText) {
          const stDone = root ? findUpdateButtons(root) : null;
          const dialogSaysDone = !root
            ? true
            : stDone.enabledItems.length === 0 &&
              (EMPTY_RE.test(norm(root.innerText || '')) || !stDone.enabledAll);
          if (dialogSaysDone) {
            finished = true;
            logs.push(`Figma 提示更新完成：${successText}（用时 ${(elapsed / 1000).toFixed(1)} 秒）。`);
            break;
          }
          await sleep(poll);
          continue;
        }

        if (!root) {
          // Dialog vanished without a progress/success region (e.g. Figma
          // closed it by itself). Give the live region a moment to appear;
          // otherwise hand over to the verification pass instead of claiming
          // the update is already written.
          dialogGoneSince ||= Date.now();
          if (Date.now() - dialogGoneSince >= 3000) {
            finished = true;
            logs.push('Libraries 弹窗已关闭，但没有读到更新进度提示，改由二次确认核实结果…');
            break;
          }
          continue;
        }
        dialogGoneSince = 0;

        const st = findUpdateButtons(root);
        const text = norm(root.innerText || '');
        const busyText = BUSY_RE.test(text) || LOADING_RE.test(text);
        // Only per-row "Update" buttons mean there is still pending work.
        // Real Figma keeps an enabled-looking "Update all" in the empty state
        // (and while loading), so counting it here would hang every round.
        const hasEnabled = st.enabledItems.length > 0;

        if (busyText || hasEnabled) {
          busySeen = true;
          stableSince = 0;
        } else if (EMPTY_RE.test(text)) {
          // Explicit "No updates available": done once it stays stable.
          busySeen = true;
          stableSince ||= Date.now();
          if (Date.now() - stableSince >= (opts.emptyGraceMs ?? DEFAULTS.emptyGraceMs)) {
            finished = true;
            logs.push(`第 ${cycle} 轮：更新操作完成。`);
            break;
          }
        } else {
          // No row buttons and no explicit empty-state text: the list may
          // still be repainting. Wait longer, then let verification confirm.
          busySeen = true;
          stableSince ||= Date.now();
          if (Date.now() - stableSince >= (opts.updatesGraceMs ?? DEFAULTS.updatesGraceMs)) {
            finished = true;
            logs.push(`第 ${cycle} 轮：弹窗里看不到更新项，也没有“无更新”提示，改由二次确认核实结果…`);
            break;
          }
        }

        // Some builds keep an enabled button while work is happening. If the
        // whole dialog still looks identical after a short grace period, treat
        // the click as accepted, wait a safe amount, and let verification
        // (re-opening the dialog) confirm the real outcome.
        if (
          busySeen &&
          hasEnabled &&
          !busyText &&
          elapsed >= (opts.clickUnchangedMs ?? DEFAULTS.clickUnchangedMs) &&
          signatureOf(root) === baseline
        ) {
          blind = true;
          break;
        } else if (
          busySeen &&
          hasEnabled &&
          elapsed >= (opts.softWaitMs ?? DEFAULTS.softWaitMs)
        ) {
          // The button never entered a disabled state (or UI feedback is
          // different from what we can read). Do not hang for minutes: assume
          // the click was accepted and let the verification pass decide.
          blind = true;
          logs.push('界面没有给出明确的完成信号，按已提交处理，稍后由二次确认核实…');
          break;
        }
      }

      if (blind) {
        // The click may still be applying in the background; keep listening
        // to the live region before handing over to verification.
        logs.push('等待更新写入后由二次确认核实…');
        const watchMs = Math.max(opts.blindWaitMs, Math.min(timeout, 60000));
        const idle = await waitForUpdateStatusIdle(watchMs);
        if (idle.unsaved) {
          logs.push('等待更新写入时检测到 Figma 未保存提示，停止操作该文件。');
          return unsavedResult(idle.unsavedInfo || { found: true, text: idle.lastText || '' });
        }
        if (idle.sawSuccess) logs.push(`Figma 提示更新完成：${idle.lastText}。`);
        else if (idle.sawUpdating && !idle.idle) logs.push(`Figma 仍在更新：${idle.lastText}。`);
        else if (idle.sawUpdating) logs.push(`Figma 更新进度已结束：${idle.lastText}。`);
        else await sleep(opts.blindWaitMs);
        return {
          ok: true,
          state: 'applied',
          confirmed: false,
          blind: true,
          clicked,
          cycles: clicked,
          remainingCount: 0,
          message: '已点击更新；界面没有给出明确反馈，将由二次确认核实结果。',
          ...base(),
        };
      }

      if (!finished) {
        return {
          ok: false,
          state: 'timeout',
          clicked,
          cycles: cycle,
          remainingCount: findUpdateButtons(findLibrariesDialog() || dialog).enabledItems.length,
          message: `等待 Library 更新完成超时（${Math.round(timeout / 1000)} 秒）。`,
          ...base(),
        };
      }

      await sleep(opts.settleMs);

      const settleUnsaved = readUnsavedState();
      if (settleUnsaved.found) {
        logs.push('更新结束时检测到 Figma 未保存提示，停止操作该文件。');
        return unsavedResult(settleUnsaved);
      }
      const root = findLibrariesDialog();
      if (!root) break;
      const after = findUpdateButtons(root);
      if (after.enabledItems.length === 0) break;

      logs.push(`界面仍显示有可更新项，准备执行第 ${cycle + 1} 轮…`);
    }

    const finalUnsaved = readUnsavedState();
    if (finalUnsaved.found) {
      logs.push('检测到 Figma 未保存提示，停止操作该文件。');
      return unsavedResult(finalUnsaved);
    }
    const root = findLibrariesDialog();
    const state = root ? findUpdateButtons(root) : null;
    // An enabled "Update all" with zero rows is Figma's empty state, not work.
    const remainingCount = state ? state.enabledItems.length : 0;

    if (remainingCount === 0) {
      return {
        ok: true,
        state: clicked > 0 ? 'applied' : 'no_pending',
        clicked,
        cycles: clicked,
        remainingCount: 0,
        message: clicked > 0 ? '已应用 Library 更新。' : '没有需要点击的更新。',
        ...base(),
      };
    }

    return {
      ok: false,
      state: 'partial',
      clicked,
      cycles: clicked,
      remainingCount,
      message: `执行后界面仍显示有 ${remainingCount} 项可更新。`,
      ...base(),
    };
  }

  async function dismiss() {
    const startUnsaved = readUnsavedState();
    if (startUnsaved.found) {
      return {
        ok: false,
        closed: false,
        state: 'unsaved',
        unsaved: publicUnsaved(startUnsaved),
        message: unsavedMessage(startUnsaved),
        logs: ['检测到未保存提示，未对文件执行关闭或离开操作。'],
      };
    }
    let dialog = findLibrariesDialog();
    if (!dialog) return { ok: true, closed: true, logs: [] };
    const logs = [];
    const unsavedAfter = () => {
      const u = readUnsavedState();
      if (!u.found) return null;
      return {
        ok: false,
        closed: false,
        state: 'unsaved',
        unsaved: publicUnsaved(u),
        message: unsavedMessage(u),
        logs: [...logs, '检测到未保存提示，停止关闭 Libraries 弹窗。'],
      };
    };

    pressEscape(dialog);
    await sleep(250);
    const u1 = unsavedAfter();
    if (u1) return u1;
    if (!findLibrariesDialog()) return { ok: true, closed: true, logs: ['已关闭 Libraries 弹窗。'] };

    pressEscape(document.activeElement || document.body);
    await sleep(250);
    const u2 = unsavedAfter();
    if (u2) return u2;
    if (!findLibrariesDialog()) return { ok: true, closed: true, logs: ['已关闭 Libraries 弹窗。'] };

    // Some dialogs need an explicit close button.
    const root = findLibrariesDialog();
    if (root) {
      const close = firstVisible(
        [
          'button[aria-label="Close"]',
          'button[aria-label*="close" i]',
          'button[aria-label*="关闭"]',
          '[data-testid*="close" i]',
        ],
        root,
      );
      if (close) {
        clickEl(close);
        await sleep(300);
      }
    }
    const u3 = unsavedAfter();
    if (u3) return u3;
    const closed = !findLibrariesDialog();
    if (!closed) logs.push('警告：Libraries 弹窗可能仍未关闭。');
    return { ok: closed, closed, logs };
  }

  function wait(ms) {
    return sleep(Math.max(0, Math.min(Number(ms) || 0, 600000)));
  }

  /**
   * Wait inside the Figma tab until the editor is usable.
   *
   * - `earlyReturnOnLoginMs`: return as soon as a login wall is detected for
   *   that long, so the dashboard can bring the tab to the front for the user
   *   to sign in. Without it, keep waiting through the login flow.
   * - `fileKey` + `returnIfOffFileAfterMs`: if the tab lands on another Figma
   *   page (for example the file browser after login) return state `off_file`
   *   so the dashboard can navigate back to the file.
   */
  async function waitForEditor(rawOpts = {}) {
    const opts = {
      timeoutMs: 15000,
      pollMs: 150,
      fileKey: '',
      returnIfOffFileAfterMs: 5000,
      earlyReturnOnLoginMs: 0,
      ...rawOpts,
    };
    const start = Date.now();
    let loginSince = 0;
    let sawLogin = false;
    let openHereClicked = 0;
    let last = inspect();

    const hasKey = () => {
      const key = String(opts.fileKey || '');
      if (!key) return true;
      return location.href.toLowerCase().includes(key.toLowerCase());
    };

    while (Date.now() - start < opts.timeoutMs) {
      // If Figma tries to hand the file to its desktop app, click
      // "Open here instead" and stay in this browser tab.
      const openHere = findOpenHereButton();
      if (openHere) {
        openHereClicked++;
        clickEl(openHere);
        await sleep(150);
        continue;
      }
      last = inspect();

      if (last.state === 'editor_ready') {
        return { ok: true, ...last, waitedMs: Date.now() - start, sawLogin, openHereClicked };
      }

      if (last.state === 'unsaved') {
        // Figma is telling us the document has unsaved changes: stop here and
        // let the dashboard skip the file and re-check it later.
        return {
          ok: false,
          ...last,
          unsaved: last.unsaved || { found: true },
          waitedMs: Date.now() - start,
          sawLogin,
          openHereClicked,
          message: unsavedMessage(readUnsavedState()),
        };
      }

      if (last.state === 'no_access' || last.state === 'unsupported_editor') {
        // Give an SPA a moment to settle before declaring a hard failure.
        await sleep(500);
        const again = inspect();
        if (again.state === last.state) {
          return { ok: false, ...again, waitedMs: Date.now() - start, sawLogin, openHereClicked };
        }
        continue;
      }

      if (last.state === 'login_required') {
        sawLogin = true;
        loginSince ||= Date.now();
        if (opts.earlyReturnOnLoginMs && Date.now() - loginSince >= opts.earlyReturnOnLoginMs) {
          return {
            ok: false,
            ...last,
            loginWall: true,
            waitedMs: Date.now() - start,
            openHereClicked,
          };
        }
      } else {
        loginSince = 0;

        // Logged in, but Figma landed somewhere that is not the requested file
        // (e.g. the file browser). Let the dashboard navigate back to the file.
        const onFigma = /(^|\.)figma\.com$/i.test(location.hostname);
        const onLoginPath = /^\/(login|signup|logout|auth)(\/|$)/i.test(location.pathname);
        const waited = Date.now() - start;
        if (
          opts.fileKey &&
          opts.returnIfOffFileAfterMs > 0 &&
          onFigma &&
          !onLoginPath &&
          !hasKey() &&
          (sawLogin || waited > opts.returnIfOffFileAfterMs)
        ) {
          return {
            ok: false,
            ...last,
            state: 'off_file',
            sawLogin,
            waitedMs: waited,
            openHereClicked,
            message: '登录后没有回到目标文件。',
          };
        }
      }

      await sleep(opts.pollMs);
    }

    const timedOutDiag = pageDiagnostics();
    return {
      ok: false,
      ...last,
      timedOut: true,
      sawLogin,
      openHereClicked,
      waitedMs: Date.now() - start,
      diagnostics: timedOutDiag,
      diagnosticsText: formatDiagnostics(timedOutDiag),
      message:
        last.state === 'login_required'
          ? '等待登录超时。'
          : '等待 Figma 编辑器加载超时。',
    };
  }

  /* ------------------------------------------------------------------ */
  /* Login                                                               */
  /* ------------------------------------------------------------------ */

  function setNativeValue(el, value) {
    try {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && typeof desc.set === 'function') desc.set.call(el, value);
      else el.value = value;
    } catch {
      el.value = value;
    }
    try {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } catch {
      /* ignore */
    }
  }

  function findLoginForm() {
    const email = firstVisible([
      'input[name="email"]',
      'input[type="email"]',
      'input[name="username"]',
      'input[autocomplete="username"]',
      'input[autocomplete="email"]',
    ]);
    const password = firstVisible([
      'input[name="password"]',
      'input[type="password"]',
      'input[autocomplete="current-password"]',
    ]);
    const submit = firstVisible(['button[type="submit"]', 'input[type="submit"]', 'button[name="login"]']);
    return { email, password, submit };
  }

  /**
   * Fill and submit Figma's email/password login form. Credentials are passed
   * in by the dashboard from chrome.storage.local; they are never logged or
   * persisted by this script.
   */
  async function login(rawOpts = {}) {
    const email = String(rawOpts.email ?? '').trim();
    const password = String(rawOpts.password ?? '');
    const logs = [];
    if (!email || !password) {
      return { ok: false, state: 'missing_credentials', message: '没有填写 Figma 账号或密码。', logs };
    }
    if (!/(^|\.)figma\.com$/i.test(location.hostname)) {
      return { ok: true, state: 'navigating', submitted: false, logs: ['当前不在 Figma 页面。'] };
    }
    if (!/^\/(login|signup|auth|logout)(\/|$)/i.test(location.pathname)) {
      // Already logged in or somewhere else (e.g. file browser).
      return { ok: true, state: 'navigating', submitted: false, logs: ['当前不在 Figma 登录页。'] };
    }

    // Cookie banners can overlay the form; dismiss them if present.
    const dismiss = firstVisible(['button[aria-label="Dismiss"]', 'button[aria-label*="dismiss" i]', 'button[aria-label="关闭"]']);
    if (dismiss) clickEl(dismiss);

    const formUntil = Date.now() + (rawOpts.formTimeoutMs ?? 10000);
    let form = findLoginForm();
    while ((!form.email || !form.password) && Date.now() < formUntil) {
      await sleep(120);
      form = findLoginForm();
    }
    if (!form.email || !form.password) {
      const bodyText = (document.body?.innerText || '').slice(0, 1500);
      const captcha = /captcha|verify|verification|two-factor|验证码|人机/i.test(bodyText);
      return {
        ok: false,
        state: 'form_not_found',
        message: captcha
          ? 'Figma 登录页要求验证码或人机验证，无法自动填写。'
          : '登录页上找不到邮箱或密码输入框（Figma 登录页可能已改版）。',
        logs,
      };
    }

    logs.push('填写 Figma 账号与密码…');
    try {
      form.email.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
    setNativeValue(form.email, email);
    await sleep(60);
    try {
      form.password.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
    setNativeValue(form.password, password);
    await sleep(100);

    // The submit button may enable itself asynchronously after both fields
    // have valid input events; wait briefly for it to become clickable.
    let submit = null;
    const submitUntil = Date.now() + 1500;
    while (Date.now() < submitUntil) {
      form = findLoginForm();
      if (form.submit && !isDisabled(form.submit)) {
        submit = form.submit;
        break;
      }
      await sleep(100);
    }

    if (submit) {
      logs.push('提交登录表单…');
      clickEl(submit);
    } else if (form.password) {
      logs.push('按 Enter 提交登录…');
      pressEnter(form.password);
    } else {
      return { ok: false, state: 'submit_missing', message: '找不到可用的登录按钮。', logs };
    }

    return { ok: true, state: 'submitted', submitted: true, logs };
  }

  globalThis.__libpilot = {
    version: VERSION,
    inspect,
    waitForEditor,
    wait,
    prepare,
    apply,
    getProgress,
    dismiss,
    checkUnsaved,
    acknowledgeUnsavedNotice,
    login,
    clickOpenHere: () => {
      const btn = findOpenHereButton();
      if (!btn) return { ok: false, found: false };
      clickEl(btn);
      return { ok: true, found: true };
    },
    // Exported for tests / diagnostics; not part of the orchestration contract.
    _debug: {
      findAssetsButton,
      findLibrariesButton,
      findMainMenuButton,
      findMainMenuLibrariesItem,
      findLibrariesDialog,
      findOpenHereButton,
      readUnsavedState,
      pageDiagnostics,
      isAssetsPanelOpen,
      findUpdateButtons,
      resolveSwitchParts,
      readChecked,
      isVisible,
      isDisabled,
      clickEl,
    },
  };
})();
