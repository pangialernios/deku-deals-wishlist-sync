// ==UserScript==
// @name         Wishlist Sync: Deku Deals to Steam + Nintendo
// @namespace    wishlist-sync.local
// @version      1.2.3
// @description  Copies games from your Deku Deals wishlist to your Steam and Nintendo wishlists, and imports old Nintendo entries into Deku Deals. For Nintendo accounts in Belgium, France, Germany, the Netherlands, Spain and the UK. Only ever adds, never removes.
// @author       pangialernios
// @license      MIT
// @homepageURL  https://github.com/pangialernios/deku-deals-wishlist-sync
// @supportURL   https://github.com/pangialernios/deku-deals-wishlist-sync/issues
// @updateURL    https://raw.githubusercontent.com/pangialernios/deku-deals-wishlist-sync/main/wishlist-sync.user.js
// @downloadURL  https://raw.githubusercontent.com/pangialernios/deku-deals-wishlist-sync/main/wishlist-sync.user.js
// @match        https://www.dekudeals.com/*
// @match        https://store.steampowered.com/about/*
// @match        https://www.nintendo.com/fr-be/*
// @match        https://www.nintendo.com/nl-be/*
// @match        https://www.nintendo.com/nl-nl/*
// @match        https://www.nintendo.com/fr-fr/*
// @match        https://www.nintendo.com/de-de/*
// @match        https://www.nintendo.com/es-es/*
// @match        https://www.nintendo.com/en-gb/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const WORKER_HASH = '#wishlist-sync';
  const JOB_MAX_AGE_MS = 5 * 60 * 1000; // a store tab ignores jobs older than this
  const RECHECK_MISSING_MS = 14 * 24 * 60 * 60 * 1000; // look again for games that were not on a store
  const AUTO_INTERVAL_MS = 30 * 60 * 1000;
  // Deku Deals country code -> section of nintendo.com. Each one also needs a @match line above.
  const NINTENDO_SITES = { BE: 'fr-be', FR: 'fr-fr', DE: 'de-de', NL: 'nl-nl', ES: 'es-es', GB: 'en-gb', UK: 'en-gb' };
  const STORES = ['steam', 'nintendo'];
  const STORE_LABEL = { steam: 'Steam', nintendo: 'Nintendo' };

  // Outcomes that need no further work. 'missing' is handled separately, as it expires.
  const SETTLED = new Set(['added', 'already', 'owned', 'package']);

  const OUTCOME_TEXT = {
    added: '✓ added',
    already: '✓ already there',
    owned: '✓ you own it',
    missing: '– not on this store',
    package: '! package, add by hand',
    signin: '✗ sign in first',
    failed: '✗ failed',
    waiting: '…',
    country: '– country not supported',
  };

  // ---------------------------------------------------------------- pure logic

  /** Steam target from a store URL. Only apps can be wishlisted, not packages or bundles. */
  function parseSteamUrl(href) {
    const m = /^https:\/\/store\.steampowered\.com\/(app|sub|bundle)\/(\d+)/.exec(href);
    if (!m) return null;
    return m[1] === 'app' ? { appid: Number(m[2]) } : { package: true };
  }

  /** Nintendo product id from a store URL, or null for links without one (e.g. merchandise). */
  function parseNintendoUrl(href) {
    let url;
    try {
      url = new URL(href);
    } catch {
      return null;
    }
    if (url.hostname !== 'www.nintendo.com') return null;
    const nsuid = url.searchParams.get('nsuid');
    return nsuid && /^\d{14}$/.test(nsuid) ? nsuid : null;
  }

  /**
   * The Nintendo page to work from in a country, or null if the country is not supported.
   * Every country has this page, and unlike the homepage it loads the wishlist code.
   */
  function nintendoPage(country) {
    // The label on Deku Deals starts with an icon character, so take the two letters at the end.
    const match = /(?:^|[^A-Za-z])([A-Za-z]{2})\s*$/.exec(country || '');
    const code = match ? match[1].toUpperCase() : '';
    return Object.hasOwn(NINTENDO_SITES, code) ? `https://www.nintendo.com/${NINTENDO_SITES[code]}/x-1148779.html` : null;
  }

  /**
   * links: [{ href, row }] in page order, where row is the text of the price row.
   * Prefers the Switch 2 entry over Switch, and a base game (7001…) over a bundle (7007…).
   */
  function pickTargets(links) {
    let steam = null;
    const nintendo = [];
    for (const { href, row } of links) {
      const s = parseSteamUrl(href);
      if (s && (!steam || (steam.package && s.appid))) steam = s;
      const nsuid = parseNintendoUrl(href);
      if (nsuid) {
        const seen = nintendo.find((n) => n.nsuid === nsuid);
        const isSwitch2 = /\bSwitch 2\b/.test(row);
        if (seen) seen.isSwitch2 = seen.isSwitch2 || isSwitch2;
        else nintendo.push({ nsuid, isSwitch2, isGame: nsuid.startsWith('7001') });
      }
    }
    const score = (n) => (n.isGame ? 2 : 0) + (n.isSwitch2 ? 1 : 0);
    const best = nintendo.reduce((a, b) => (!a || score(b) > score(a) ? b : a), null);
    // Every edition of the game, so one that is already wishlisted is recognised. 7005… are add-ons.
    const editions = nintendo.map((n) => n.nsuid).filter((id) => !id.startsWith('7005'));
    return { steam, nintendo: best ? { nsuid: best.nsuid, editions } : null };
  }

  /** True if the pager links to the page after this one. Other pager links only switch the view. */
  function hasNextPage(hrefs, page) {
    return hrefs.some((h) => new URL(h, 'https://www.dekudeals.com').searchParams.get('page') === String(page + 1));
  }

  /**
   * Reads every wishlist page. loadPage(n) resolves to { status, games: [[slug, title]], pager: [href] }.
   * Deku Deals links to a page 2 even when there is none, and answers 404 for it: that is the end, not an error.
   */
  async function collectWishlist(loadPage, pause = 600) {
    const games = new Map();
    for (let page = 1; page <= 100; page++) {
      const { status, games: found, pager } = await loadPage(page);
      if (status === 404 && page > 1) break;
      if (status !== 200) throw new Error(`Deku Deals answered ${status} for your wishlist. Reload the page and try again.`);
      const before = games.size;
      found.forEach(([slug, title]) => games.set(slug, title));
      if (games.size === before || !hasNextPage(pager, page)) break;
      await sleep(pause);
    }
    return [...games].map(([slug, title]) => ({ slug, title }));
  }

  /** Which of the given stores still need work for one game, given what was recorded earlier. */
  function storesToDo(record, now, stores = STORES) {
    return stores.filter((store) => {
      const r = record && record[store];
      if (!r) return true;
      if (SETTLED.has(r.outcome)) return false;
      if (r.outcome === 'missing') return now - r.at > RECHECK_MISSING_MS;
      return true;
    });
  }

  const cleanTitle = (t) => String(t || '').replace(/[™®©]/g, ' ').replace(/\s+/g, ' ').trim();
  const titleKey = (t) =>
    cleanTitle(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

  /** Titles worth searching for: the English master title first, then the local one, then without an edition suffix. */
  function searchNames(item) {
    const names = [item.master, item.title].map(cleanTitle).filter(Boolean);
    const short = names.map((n) => n.replace(/\s*[-–—:]?\s*Nintendo Switch\s*(2\s*)?Edition.*$/i, '').trim());
    return [...new Set([...names, ...short].filter(Boolean))];
  }

  /**
   * The ids that identify the game itself: 7001… is a game, 7007… a bundle, 7005… an add-on.
   * Entries also list add-ons such as Switch 2 upgrade packs, which have their own Deku Deals pages.
   */
  function mainIds(nsuids) {
    for (const prefix of ['7001', '7007']) {
      const ids = nsuids.filter((id) => id.startsWith(prefix));
      if (ids.length) return ids;
    }
    return nsuids;
  }

  /**
   * Finds a Nintendo wishlist entry on Deku Deals. A match is only "sure" when the Deku Deals page
   * links to the same Nintendo product id. A page with merely the same title comes back as unsure.
   * search(name) resolves to [{ slug, title }], loadItem(slug) to { nsuids, action }.
   */
  async function findOnDeku(item, { search, loadItem, pause = 600, maxCandidates = 4 }) {
    const names = searchNames(item);
    const ids = mainIds(item.nsuids);
    const keys = new Set(names.map(titleKey));
    const tried = new Set();
    let sameTitle = null;
    for (const name of names) {
      const found = (await search(name)).filter((c) => !tried.has(c.slug));
      found.sort((a, b) => keys.has(titleKey(b.title)) - keys.has(titleKey(a.title)));
      await sleep(pause);
      for (const c of found.slice(0, maxCandidates)) {
        tried.add(c.slug);
        const page = await loadItem(c.slug);
        const match = { slug: c.slug, title: c.title, action: page.action };
        if (ids.some((id) => page.nsuids.includes(id))) return { ...match, sure: true };
        if (!sameTitle && keys.has(titleKey(c.title))) sameTitle = { ...match, sure: false };
        await sleep(pause);
      }
    }
    return sameTitle;
  }

  function isFreshJob(job, now) {
    return Boolean(job && Array.isArray(job.items) && now - job.at < JOB_MAX_AGE_MS && now >= job.at);
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(test, timeoutMs, stepMs = 250) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const value = test();
      if (value) return value;
      if (Date.now() >= end) return null;
      await sleep(stepMs);
    }
  }

  // ---------------------------------------------------------------- Steam tab

  /** Adds each app that is neither wishlisted nor owned. report(slug, outcome) after each. */
  async function runSteam(items, { fetchFn, sessionId, signedIn, report, pause = 1200 }) {
    if (!signedIn || !sessionId) {
      items.forEach((i) => report(i.slug, 'signin'));
      return;
    }
    const data = await (await fetchFn('/dynamicstore/userdata/', { cache: 'no-store' })).json();
    const wished = new Set(data.rgWishlist || []);
    const owned = new Set(data.rgOwnedApps || []);
    for (const item of items) {
      if (wished.has(item.appid)) report(item.slug, 'already');
      else if (owned.has(item.appid)) report(item.slug, 'owned');
      else {
        let ok = false;
        try {
          const res = await fetchFn('/api/addtowishlist', {
            method: 'POST',
            body: new URLSearchParams({ sessionid: sessionId, appid: String(item.appid) }),
          });
          ok = res.ok && (await res.json()).success === true;
        } catch {
          ok = false;
        }
        report(item.slug, ok ? 'added' : 'failed');
        await sleep(pause);
      }
    }
  }

  // ---------------------------------------------------------------- Nintendo tab

  /** The site's own wishlist reader. On failure it gives back an Error rather than throwing, so try a few times. */
  async function loadNintendoWishlist(page, idsOnly, retryMs = 2000) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const list = await page.nindo.na.User.prototype.getUserWishlist(idsOnly);
      if (Array.isArray(list)) return list;
      await sleep(retryMs);
    }
    return null;
  }

  /**
   * Uses the site's own add function. The visible wishlist button is a toggle that would
   * REMOVE a game that is already listed, so it is deliberately never clicked.
   */
  async function runNintendo(items, { page, report, pause = 1200, readyMs = 20000, retryMs }) {
    const getters = () => page.nindo && page.nindo.store && page.nindo.store.getters;
    const canAdd = () => page.nindo && page.nindo.na && page.nindo.na.wishlist;
    const loggedIn = await waitFor(() => canAdd() && getters() && getters().isUserLoggedIn, readyMs);
    if (!loggedIn) {
      // Distinguish "page changed" from "not signed in", so the message is useful.
      const outcome = canAdd() && getters() ? 'signin' : 'failed';
      items.forEach((i) => report(i.slug, outcome));
      return;
    }
    const list = await loadNintendoWishlist(page, true, retryMs);
    if (!list) {
      items.forEach((i) => report(i.slug, 'failed'));
      return;
    }
    const wished = new Set(list.map(String));
    for (const item of items) {
      if (item.editions.some((id) => wished.has(id))) {
        report(item.slug, 'already');
        continue;
      }
      let outcome;
      try {
        await page.nindo.na.wishlist.add(0, item.nsuid, 'wishlist');
        outcome = 'added';
      } catch (e) {
        // 1503 is what the site itself treats as "already on the wishlist".
        const code = e && e.detail && e.detail.error && e.detail.error.code;
        outcome = code === 1503 ? 'already' : 'failed';
      }
      report(item.slug, outcome);
      await sleep(pause);
    }
  }

  /** Reads the wishlist through the site's own function, so no login token is ever handled here. */
  async function readNintendo({ page, readyMs = 20000, retryMs }) {
    const getters = () => page.nindo && page.nindo.store && page.nindo.store.getters;
    const user = () => page.nindo && page.nindo.na && page.nindo.na.User && page.nindo.na.User.prototype;
    const loggedIn = await waitFor(() => user() && getters() && getters().isUserLoggedIn, readyMs);
    if (!loggedIn) return { outcome: user() && getters() ? 'signin' : 'failed' };
    const list = await loadNintendoWishlist(page, false, retryMs);
    if (!list) return { outcome: 'failed' };
    const items = list.map((i) => ({
      title: String(i.title || ''),
      master: String(i.title_master_s || ''),
      nsuids: [...(i.nsuid_txt || [])].map(String),
    }));
    const covered = new Set(items.flatMap((i) => i.nsuids));
    const unread = [...(getters().getUserWishlistNsuids || [])].filter((id) => !covered.has(String(id))).length;
    return { outcome: 'ok', items, unread };
  }

  // Exported for the Node tests; none of the browser code below runs there.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      parseSteamUrl, parseNintendoUrl, nintendoPage, pickTargets, hasNextPage, collectWishlist, storesToDo, searchNames, mainIds,
      findOnDeku, isFreshJob, runSteam, runNintendo, readNintendo,
    };
    return;
  }

  // ---------------------------------------------------------------- store tab entry point

  async function runWorker(store) {
    const job = GM_getValue(`job:${store}`, null);
    if (location.hash !== WORKER_HASH || !isFreshJob(job, Date.now())) return;
    GM_setValue(`job:${store}`, null); // claim it, so a reload cannot run it twice

    if (job.kind === 'read') {
      const result = await readNintendo({ page: unsafeWindow }).catch((e) => {
        console.error('[wishlist-sync]', e);
        return { outcome: 'failed' };
      });
      GM_setValue(`result:${store}`, { id: job.id, done: true, ...result });
      return;
    }

    const outcomes = {};
    const publish = (done) => GM_setValue(`result:${store}`, { id: job.id, outcomes: { ...outcomes }, done });
    const report = (slug, outcome) => {
      outcomes[slug] = outcome;
      publish(false);
    };

    try {
      if (store === 'steam') {
        const m = /(?:^|; )sessionid=([^;]+)/.exec(document.cookie);
        await runSteam(job.items, {
          fetchFn: (url, opts) => fetch(url, { credentials: 'same-origin', ...opts }),
          sessionId: m && decodeURIComponent(m[1]),
          signedIn: Boolean(document.querySelector('#account_pulldown')),
          report,
        });
      } else {
        await runNintendo(job.items, { page: unsafeWindow, report });
      }
    } catch (e) {
      console.error('[wishlist-sync]', e);
    }
    job.items.forEach((i) => {
      if (!outcomes[i.slug]) outcomes[i.slug] = 'failed';
    });
    publish(true);
  }

  if (location.hostname === 'store.steampowered.com') return void runWorker('steam');
  if (location.hostname === 'www.nintendo.com') return void runWorker('nintendo');

  // ---------------------------------------------------------------- Deku Deals

  async function fetchDoc(path) {
    const res = await fetch(path, { credentials: 'same-origin' });
    if (res.status === 403 || res.status === 429) {
      const e = new Error('Deku Deals asked us to slow down. Wait a few minutes, reload and try again.');
      e.stop = true;
      throw e;
    }
    return { status: res.status, doc: new DOMParser().parseFromString(await res.text(), 'text/html') };
  }

  /** The games listed on a wishlist or search page, as [slug, title] pairs. */
  function readCards(doc) {
    const games = [];
    doc.querySelectorAll('.browse-cards a.main-link').forEach((a) => {
      const m = /^\/items\/([^/?#]+)/.exec(a.getAttribute('href') || '');
      if (m) games.push([m[1], a.textContent.trim()]);
    });
    return games;
  }

  async function loadWishlistPage(page) {
    const { status, doc } = await fetchDoc(page === 1 ? '/wishlist' : `/wishlist?page=${page}`);
    const pager = [...doc.querySelectorAll('.pagination a[href]')].map((a) => a.getAttribute('href'));
    return { status, games: readCards(doc), pager };
  }

  async function fetchItem(slug) {
    const { status, doc } = await fetchDoc(`/items/${slug}?platform=all`);
    if (status !== 200) throw new Error(`Deku Deals answered ${status} for ${slug}`);
    return { doc, links: [...doc.querySelectorAll('a[href^="https://"]')] };
  }

  /** The Steam and Nintendo pages a game page links to. */
  async function readTargets(slug) {
    const { links } = await fetchItem(slug);
    return pickTargets(links.map((a) => ({ href: a.href, row: ((a.closest('tr') || a).textContent || '').replace(/\s+/g, ' ') })));
  }

  async function searchDeku(name) {
    const { status, doc } = await fetchDoc(`/search?q=${encodeURIComponent(name)}`);
    if (status !== 200) throw new Error(`Deku Deals answered ${status} for a search`);
    return readCards(doc).map(([slug, title]) => ({ slug, title }));
  }

  /** The Nintendo product ids a game page links to, and where its "Add to wishlist" form posts. */
  async function loadDekuItem(slug) {
    const { doc, links } = await fetchItem(slug);
    const nsuids = links.map((a) => parseNintendoUrl(a.href)).filter(Boolean);
    const form = [...doc.querySelectorAll('form.watch-form')].find(
      (f) => /^\/items\/[0-9a-f-]{36}\/watch$/.test(f.getAttribute('action') || '') && f.querySelector('input[name="to"][value="true"]')
    );
    return { nsuids: [...new Set(nsuids)], action: form ? form.getAttribute('action') : null };
  }

  /** The country chosen on Deku Deals, as shown in its top bar (e.g. "BE"). */
  function readCountry() {
    const label = document.querySelector('[id^="navbarCountry"]');
    return label ? label.textContent.trim() : '';
  }

  const loadHistory = () => GM_getValue('history', {});
  function record(slug, title, store, outcome) {
    const history = loadHistory();
    history[slug] = { ...history[slug], title, [store]: { outcome, at: Date.now() } };
    GM_setValue('history', history);
  }

  /** Opens one background tab for a store. Resolves with its last result, or null if it went silent for a minute. */
  function openJob(store, url, job, onProgress = () => {}) {
    return new Promise((resolve) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let active = true;
      let last = null;
      let tab = null;
      let timer = null;
      const finish = () => {
        clearTimeout(timer);
        active = false;
        if (tab) tab.close();
        resolve(last);
      };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(finish, 60000);
      };
      GM_addValueChangeListener(`result:${store}`, (_key, _old, result) => {
        if (!active || !result || result.id !== id) return;
        last = result;
        arm();
        onProgress(result);
        if (result.done) finish();
      });
      GM_setValue(`job:${store}`, { ...job, id, at: Date.now() });
      arm();
      tab = GM_openInTab(url + WORKER_HASH, { active: false, insert: true, setParent: true });
    });
  }

  /** Adds items in a store tab, calling onOutcome once for every item. */
  async function runStore(store, url, items, onOutcome) {
    const seen = new Set();
    await openJob(store, url, { kind: 'add', items }, (result) => {
      for (const item of items) {
        const outcome = result.outcomes[item.slug];
        if (outcome && !seen.has(item.slug)) {
          seen.add(item.slug);
          onOutcome(item, outcome);
        }
      }
    });
    items.filter((i) => !seen.has(i.slug)).forEach((i) => onOutcome(i, 'failed'));
  }

  // ---------------------------------------------------------------- panel

  const el = (tag, css, text) => {
    const node = document.createElement(tag);
    if (css) node.style.cssText = css;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const BUTTON =
    'background:#00a7d1;color:#fff;border:0;border-radius:6px;padding:9px 14px;font:600 14px system-ui;cursor:pointer';

  const box = el('div', 'position:fixed;right:16px;bottom:16px;z-index:99999;font:14px system-ui;color:#222');
  const openButton = el('button', `${BUTTON};box-shadow:0 2px 8px #0005`, 'Sync wishlist');
  const importButton = el('button', `${BUTTON};box-shadow:0 2px 8px #0005;background:#e60012;margin-right:8px`, 'Import from Nintendo');
  const home = el('div');
  home.append(importButton, openButton);
  box.append(home);
  document.body.append(box);

  let busy = false;

  function showPanel() {
    const panel = el(
      'div',
      'background:#fff;border:1px solid #ccc;border-radius:8px;box-shadow:0 4px 18px #0004;width:min(560px,calc(100vw - 32px));max-height:70vh;display:flex;flex-direction:column'
    );
    const head = el('div', 'display:flex;justify-content:space-between;align-items:center;padding:10px 14px');
    const status = el('strong', '', 'Reading your Deku Deals wishlist…');
    const close = el('button', 'border:0;background:none;font-size:20px;cursor:pointer;color:#222', '×');
    close.title = 'Close';
    close.addEventListener('click', () => {
      if (!busy) box.replaceChildren(home);
    });
    head.append(status, close);
    const list = el('div', 'overflow:auto;padding:0 14px');
    const foot = el('div', 'padding:10px 14px;display:flex;gap:14px;align-items:center');
    panel.append(head, list, foot);
    box.replaceChildren(panel);
    return { status, list, foot };
  }

  /** Adds a line with a checkbox, a title and one cell per note. */
  function addRow(list, title, notes, { widths, ticked = true, usable = true }) {
    const row = el('label', `display:grid;grid-template-columns:20px 1fr ${widths};gap:6px;padding:5px 0;border-top:1px solid #eee;margin:0`);
    const check = el('input');
    check.type = 'checkbox';
    check.checked = ticked;
    check.disabled = !usable;
    const cells = notes.map((note) => el('span', 'color:#555;font-size:13px', note));
    row.append(check, el('span', 'overflow:hidden;text-overflow:ellipsis', title), ...cells);
    list.append(row);
    return { check, cells };
  }

  function addSyncRow(list, game) {
    const notes = STORES.map((s) => {
      const prior = game.record && game.record[s];
      return game.todo.includes(s) ? STORE_LABEL[s] : OUTCOME_TEXT[prior ? prior.outcome : 'country'];
    });
    const { check, cells } = addRow(list, game.title, notes, { widths: '150px 150px' });
    const set = (store, outcome) => (cells[STORES.indexOf(store)].textContent = `${STORE_LABEL[store]} ${OUTCOME_TEXT[outcome]}`);
    return { check, set };
  }

  function addImportRow(list, title, note, options) {
    const { check, cells } = addRow(list, title, [note], { widths: '210px', ...options });
    return { check, set: (text) => (cells[0].textContent = text) };
  }

  /** Shows the confirm button, and resolves once it is clicked. The panel can be closed meanwhile. */
  async function waitForGo(ui, label, checks) {
    const go = el('button', BUTTON, label);
    const none = el('button', 'border:0;background:none;color:#0079a0;cursor:pointer;font:14px system-ui', 'Untick all');
    none.addEventListener('click', () => checks.forEach((c) => (c.checked = false)));
    ui.foot.append(go, none);
    busy = false;
    await new Promise((resolve) => go.addEventListener('click', resolve, { once: true }));
    busy = true;
    ui.foot.replaceChildren();
    checks.forEach((c) => (c.disabled = true));
  }

  async function copyGames(games, ui) {
    const queue = { steam: [], nintendo: [] };
    const tally = {};
    let count = 0;
    for (const game of games) {
      ui.status.textContent = `Finding store pages… ${++count} of ${games.length}`;
      let targets;
      try {
        targets = await readTargets(game.slug);
      } catch (e) {
        if (e.stop) throw e;
        // One bad page should not stop the others. Nothing is recorded, so the next sync retries it.
        console.error('[wishlist-sync]', e);
        game.todo.forEach((store) => game.row.set(store, 'failed'));
        tally.failed = (tally.failed || 0) + 1;
        continue;
      }
      for (const store of game.todo) {
        const target = targets[store];
        const direct = !target ? 'missing' : target.package ? 'package' : null;
        if (direct) {
          record(game.slug, game.title, store, direct);
          game.row.set(store, direct);
          continue;
        }
        game.row.set(store, 'waiting');
        queue[store].push({ slug: game.slug, title: game.title, appid: target.appid, nsuid: target.nsuid, editions: target.editions });
      }
      await sleep(600);
    }

    const bySlug = new Map(games.map((g) => [g.slug, g]));
    const urls = { steam: 'https://store.steampowered.com/about/', nintendo: nintendoPage(readCountry()) };
    for (const store of STORES) {
      if (!queue[store].length) continue;
      ui.status.textContent = `Adding to ${STORE_LABEL[store]}…`;
      await runStore(store, urls[store], queue[store], (item, outcome) => {
        record(item.slug, item.title, store, outcome);
        bySlug.get(item.slug).row.set(store, outcome);
        tally[outcome] = (tally[outcome] || 0) + 1;
        if (outcome === 'signin') tally[`signin:${store}`] = true;
      });
    }

    const needSignIn = STORES.filter((s) => tally[`signin:${s}`]).map((s) => STORE_LABEL[s]);
    ui.status.textContent = needSignIn.length
      ? `Sign in to ${needSignIn.join(' and ')} in this browser, then sync again`
      : tally.failed
        ? `Done, but ${tally.failed} failed. Sync again to retry.`
        : 'Done';
  }

  async function sync({ auto }) {
    if (busy) return;
    busy = true;
    let ui = auto ? null : showPanel();
    try {
      const games = await collectWishlist(loadWishlistPage);
      const history = loadHistory();
      const now = Date.now();
      const stores = nintendoPage(readCountry()) ? STORES : ['steam'];
      const pending = games
        .map((g) => ({ ...g, record: history[g.slug], todo: storesToDo(history[g.slug], now, stores) }))
        .filter((g) => g.todo.length);
      if (auto && !pending.length) return;
      ui = ui || showPanel();

      if (!pending.length) {
        ui.status.textContent = games.length
          ? 'Everything is already synced'
          : 'No games found. Are you signed in to Deku Deals?';
        return;
      }
      ui.status.textContent = `${pending.length} to copy`;
      pending.forEach((g) => (g.row = addSyncRow(ui.list, g)));

      if (!auto) await waitForGo(ui, 'Copy ticked games', pending.map((g) => g.row.check));
      const chosen = pending.filter((g) => g.row.check.checked);
      if (chosen.length) await copyGames(chosen, ui);
      else ui.status.textContent = 'Nothing ticked';
    } catch (e) {
      console.error('[wishlist-sync]', e);
      if (ui) ui.status.textContent = e.message || 'Something went wrong';
    } finally {
      busy = false;
    }
  }

  // ---------------------------------------------------------------- import from Nintendo

  async function importNintendo() {
    if (busy) return;
    busy = true;
    const ui = showPanel();
    try {
      const nintendoUrl = nintendoPage(readCountry());
      if (!nintendoUrl) {
        ui.status.textContent = 'Import works for Belgium, France, Germany, the Netherlands, Spain and the UK. Check the country at the top of Deku Deals.';
        return;
      }
      ui.status.textContent = 'Reading your Nintendo wishlist…';
      const read = await openJob('nintendo', nintendoUrl, { kind: 'read', items: [] });
      if (!read || read.outcome !== 'ok') {
        ui.status.textContent =
          read && read.outcome === 'signin'
            ? 'Sign in at nintendo.com in this browser, then try again'
            : 'Could not read your Nintendo wishlist. Try again in a moment.';
        return;
      }

      const onDeku = new Set((await collectWishlist(loadWishlistPage)).map((g) => g.slug));
      const links = GM_getValue('links', {}); // Nintendo product id -> Deku Deals slug, from earlier sure matches
      const listed = new Set();
      const candidates = [];
      let already = 0;
      let count = 0;
      for (const item of read.items) {
        ui.status.textContent = `Looking up ${++count} of ${read.items.length} on Deku Deals…`;
        const name = item.title || item.master || 'Unknown game';
        let match = null;
        try {
          const known = mainIds(item.nsuids).map((id) => links[id]).find(Boolean);
          if (known && !onDeku.has(known)) match = { slug: known, title: name, sure: true, ...(await loadDekuItem(known)) };
          else if (known) match = { slug: known, title: name, sure: true };
          else match = await findOnDeku(item, { search: searchDeku, loadItem: loadDekuItem });
        } catch (e) {
          if (e.stop) throw e;
          console.error('[wishlist-sync]', e);
          addImportRow(ui.list, name, '✗ lookup failed, try again', { ticked: false, usable: false });
          continue;
        }
        if (match && match.sure) {
          mainIds(item.nsuids).forEach((id) => (links[id] = match.slug));
          GM_setValue('links', links);
        }
        if (match && (onDeku.has(match.slug) || listed.has(match.slug))) {
          already++;
          if (match.sure) record(match.slug, match.title, 'nintendo', 'already');
        } else if (!match || !match.action) {
          addImportRow(ui.list, name, '– not found, add by hand', { ticked: false, usable: false });
        } else {
          listed.add(match.slug);
          const note = match.sure ? 'ready to add' : `? same title only: ${match.title}`;
          candidates.push({ ...match, row: addImportRow(ui.list, name, note, { ticked: match.sure, usable: true }) });
        }
      }

      const extra = read.unread ? `, ${read.unread} unreadable` : '';
      ui.status.textContent = `${read.items.length} on Nintendo: ${already} already on Deku Deals, ${candidates.length} to add${extra}`;
      if (!candidates.length) return;
      await waitForGo(ui, 'Add ticked games to Deku Deals', candidates.map((c) => c.row.check));

      const chosen = candidates.filter((c) => c.row.check.checked);
      if (!chosen.length) {
        ui.status.textContent = 'Nothing ticked';
        return;
      }
      count = 0;
      for (const c of chosen) {
        ui.status.textContent = `Adding ${++count} of ${chosen.length}…`;
        c.row.set('…');
        try {
          await fetch(c.action, { method: 'POST', credentials: 'same-origin', body: new URLSearchParams({ to: 'true' }) });
        } catch (e) {
          console.error('[wishlist-sync]', e);
        }
        await sleep(800);
      }

      // Trust the wishlist itself, not the replies, for what was really added.
      ui.status.textContent = 'Checking your Deku Deals wishlist…';
      const after = new Set((await collectWishlist(loadWishlistPage)).map((g) => g.slug));
      let added = 0;
      for (const c of chosen) {
        const ok = after.has(c.slug);
        c.row.set(ok ? '✓ added' : '✗ not added');
        if (ok) added++;
        if (ok && c.sure) record(c.slug, c.title, 'nintendo', 'already');
      }
      ui.status.textContent = `Added ${added} of ${chosen.length} to Deku Deals`;
    } catch (e) {
      console.error('[wishlist-sync]', e);
      ui.status.textContent = e.message || 'Something went wrong';
    } finally {
      busy = false;
    }
  }

  importButton.addEventListener('click', importNintendo);
  openButton.addEventListener('click', () => sync({ auto: false }));

  const autoOn = GM_getValue('auto', false);
  GM_registerMenuCommand(`Automatic sync: ${autoOn ? 'ON' : 'OFF'} (click to change)`, () => {
    GM_setValue('auto', !autoOn);
    location.reload();
  });
  if (autoOn && Date.now() - GM_getValue('lastAuto', 0) > AUTO_INTERVAL_MS) {
    GM_setValue('lastAuto', Date.now());
    sync({ auto: true });
  }
})();
