// ==UserScript==
// @name         Wishlist Sync: Deku Deals to Steam + Nintendo
// @namespace    wishlist-sync.local
// @version      1.3.1
// @description  Copies games from your Deku Deals wishlist to your Steam and Nintendo wishlists, and imports old Nintendo entries into Deku Deals. For Nintendo accounts in Belgium, France, Germany, the Netherlands, Spain and the UK. Games you bought or removed in a store can be taken off the other wishlists too, after you confirm.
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
  const JUST_COPIED_MS = 10 * 60 * 1000; // a store may not list a new game right away, so do not call it gone yet
  const AUTO_CHECK_MS = 24 * 60 * 60 * 1000; // automatic sync looks for bought games this often when nothing is new
  // Deku Deals country code -> section of nintendo.com. Each one also needs a @match line above.
  const NINTENDO_SITES = { BE: 'fr-be', FR: 'fr-fr', DE: 'de-de', NL: 'nl-nl', ES: 'es-es', GB: 'en-gb', UK: 'en-gb' };
  const STORES = ['steam', 'nintendo'];
  const STORE_LABEL = { steam: 'Steam', nintendo: 'Nintendo' };

  // Outcomes that need no further work. 'missing' is handled separately, as it expires.
  const SETTLED = new Set(['added', 'already', 'owned', 'package', 'gone']);
  // Outcomes that mean the game was on that store's wishlist, so its absence later says something.
  const WISHLISTED = new Set(['added', 'already']);
  // Outcomes of a removal that leave the game off that store's wishlist.
  const OFF_LIST = new Set(['removed', 'absent']);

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
    gone: '– no longer there',
    removed: '✓ removed',
    absent: '✓ not there',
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

  /** The stores whose wishlist held this game when we last looked. Its absence there now means bought or removed. */
  function watchedStores(record, now, stores = STORES) {
    return stores.filter((store) => {
      const r = record && record[store];
      return Boolean(r) && WISHLISTED.has(r.outcome) && now - r.at > JUST_COPIED_MS;
    });
  }

  /** Every product id under which a store wishlist may hold the game, per store. */
  function productIds({ steam, nintendo }) {
    return {
      steam: steam && steam.appid ? [String(steam.appid)] : [],
      nintendo: nintendo ? [...new Set([nintendo.nsuid, ...nintendo.editions])] : [],
    };
  }

  function mergeIds(a, b) {
    return Object.fromEntries(STORES.map((s) => [s, [...new Set([...((a && a[s]) || []), ...((b && b[s]) || [])])]]));
  }

  const isListed = (ids, store, lists) => ((ids && ids[store]) || []).some((id) => lists[store].has(id));

  /**
   * Finds games that were on a store wishlist and no longer are. lists holds a Set of product ids per store,
   * or null for a store that could not be read: nothing is concluded from that one.
   * loadIds(slug) reads the current product ids from Deku Deals. It is only called when the remembered ids
   * are not on the list, because a store can replace a product id. unsure holds the slugs that could not be
   * settled either way.
   */
  async function findGone(games, { lists, now, loadIds, pause, onProgress = () => {} }) {
    const watchedNow = (game) => watchedStores(game.record, now).filter((s) => lists[s]);
    const missing = games.filter((g) => !watchedNow(g).every((s) => isListed(g.record.ids, s, lists)));
    const found = new Map();
    const unsure = new Set();
    let count = 0;
    await inLanes(missing, async (game) => {
      onProgress(++count, missing.length);
      try {
        const ids = mergeIds(game.record.ids, await loadIds(game.slug));
        const from = watchedNow(game).filter((s) => ids[s].length && !isListed(ids, s, lists));
        if (from.length) found.set(game.slug, { ...game, ids, from });
        else if (watchedNow(game).some((s) => !ids[s].length)) unsure.add(game.slug);
      } catch (e) {
        if (e.stop) throw e;
        console.error('[wishlist-sync]', e); // one unreadable page proves nothing about the game
        unsure.add(game.slug);
      }
    }, { pause });
    return { gone: missing.map((g) => found.get(g.slug)).filter(Boolean), unsure };
  }

  /** The other stores a gone game still has to leave. Without a readable list, go by what was recorded. */
  function storesToLeave(game, lists, stores = STORES) {
    return stores.filter((s) => {
      if (game.from.includes(s) || !game.ids[s].length) return false;
      if (lists[s]) return isListed(game.ids, s, lists);
      return Boolean(game.record && game.record[s] && WISHLISTED.has(game.record[s].outcome));
    });
  }

  /** Stores that lost most of their games at once. That looks more like another account than like shopping. */
  function suspectStores(games, gone, now, stores = STORES) {
    return stores.filter((s) => {
      const lost = gone.filter((g) => g.from.includes(s)).length;
      const watched = games.filter((g) => watchedStores(g.record, now, [s]).length).length;
      return lost > 3 && lost > watched / 2;
    });
  }

  /** Fills in the Nintendo ids that an earlier import matched. links: { nintendo product id: slug }. */
  function addImportedIds(record, slug, links) {
    if (!record || record.ids) return record;
    const nintendo = Object.keys(links).filter((id) => links[id] === slug);
    return nintendo.length ? { ...record, ids: mergeIds(null, { nintendo }) } : record;
  }

  /** Drops games that left Deku Deals, so that one you add again later counts as new. */
  function forgetAbsent(history, slugs) {
    const present = new Set(slugs);
    return Object.fromEntries(Object.entries(history).filter(([slug]) => present.has(slug)));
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

  /**
   * Lets the first requests through at once, and then one per interval. Unused time builds up a new burst.
   * Measured on Deku Deals: about 30 quick requests can already be refused, while 15 and then one per second is fine.
   */
  function createPacer({ burst = 15, everyMs = 1000 } = {}) {
    let next = 0;
    return async () => {
      const now = Date.now();
      next = Math.max(next, now - burst * everyMs) + everyMs;
      if (next > now) await sleep(next - now);
    };
  }

  /** Sends a request at the given pace. If the site answers "too many requests", waits and tries again. */
  async function askPolitely(ask, { pace, waits = [10000, 30000] }) {
    for (const wait of [...waits, 0]) {
      await pace();
      const res = await ask();
      if (res.status !== 429 || !wait) return res;
      const wanted = Number(res.headers.get('retry-after')) * 1000 || 0;
      await sleep(Math.max(wait, Math.min(wanted, 60000)));
    }
  }

  /** Runs work(item) for every item, a few at a time. The first error stops the rest. */
  async function inLanes(items, work, { lanes = 4, pause = 300 } = {}) {
    const queue = [...items];
    await Promise.all(Array.from({ length: lanes }, async () => {
      while (queue.length) {
        try {
          await work(queue.shift());
        } catch (e) {
          queue.length = 0;
          throw e;
        }
        if (queue.length) await sleep(pause);
      }
    }));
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

  const steamUserData = async (fetchFn) => (await fetchFn('/dynamicstore/userdata/', { cache: 'no-store' })).json();

  /** Steam answers with success: true once the wishlist really changed. */
  async function postSteam(path, appid, { fetchFn, sessionId }) {
    try {
      const res = await fetchFn(path, { method: 'POST', body: new URLSearchParams({ sessionid: sessionId, appid: String(appid) }) });
      return res.ok && (await res.json()).success === true;
    } catch {
      return false;
    }
  }

  /** What is on the Steam wishlist now, and which apps are owned. */
  async function listSteam({ fetchFn, signedIn }) {
    if (!signedIn) return { outcome: 'signin' };
    const data = await steamUserData(fetchFn);
    if (!Array.isArray(data.rgWishlist)) return { outcome: 'failed' };
    return { outcome: 'ok', ids: data.rgWishlist.map(String), owned: (data.rgOwnedApps || []).map(String) };
  }

  /** Takes each game off the wishlist. items: [{ slug, ids }]. */
  async function removeSteam(items, { fetchFn, sessionId, signedIn, report, pause = 1200 }) {
    const list = sessionId ? await listSteam({ fetchFn, signedIn }) : { outcome: 'signin' };
    if (list.outcome !== 'ok') {
      items.forEach((i) => report(i.slug, list.outcome));
      return;
    }
    for (const item of items) {
      const listed = item.ids.filter((id) => list.ids.includes(id));
      let ok = true;
      for (const id of listed) {
        ok = (await postSteam('/api/removefromwishlist', id, { fetchFn, sessionId })) && ok;
        await sleep(pause);
      }
      report(item.slug, !listed.length ? 'absent' : ok ? 'removed' : 'failed');
    }
  }

  /** Adds each app that is neither wishlisted nor owned. report(slug, outcome) after each. */
  async function runSteam(items, { fetchFn, sessionId, signedIn, report, pause = 1200 }) {
    if (!signedIn || !sessionId) {
      items.forEach((i) => report(i.slug, 'signin'));
      return;
    }
    const data = await steamUserData(fetchFn);
    const wished = new Set(data.rgWishlist || []);
    const owned = new Set(data.rgOwnedApps || []);
    for (const item of items) {
      if (wished.has(item.appid)) report(item.slug, 'already');
      else if (owned.has(item.appid)) report(item.slug, 'owned');
      else {
        const ok = await postSteam('/api/addtowishlist', item.appid, { fetchFn, sessionId });
        report(item.slug, ok ? 'added' : 'failed');
        await sleep(pause);
      }
    }
  }

  // ---------------------------------------------------------------- Nintendo tab

  /** The site's own wishlist reader. On failure it gives back an Error rather than throwing, so try a few times. */
  async function loadNintendoWishlist(page, idsOnly, retryMs = 500) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const list = await page.nindo.na.User.prototype.getUserWishlist(idsOnly);
      if (Array.isArray(list)) return list;
      await sleep(retryMs);
    }
    return null;
  }

  /**
   * What is on the Nintendo wishlist now, once the page is ready and signed in.
   * The short list holds only the id that was wishlisted, e.g. that of a bundle, while Deku Deals may link to the
   * base game. The full list has every id of an entry, so ids covers them all. wished is what a removal needs.
   */
  async function listNintendo({ page, readyMs = 20000, retryMs }) {
    const getters = () => page.nindo && page.nindo.store && page.nindo.store.getters;
    const wishlist = () => page.nindo && page.nindo.na && page.nindo.na.wishlist;
    const loggedIn = await waitFor(() => wishlist() && getters() && getters().isUserLoggedIn, readyMs);
    // Distinguish "page changed" from "not signed in", so the message is useful.
    if (!loggedIn) return { outcome: wishlist() && getters() ? 'signin' : 'failed' };
    const [short, full] = await Promise.all([true, false].map((idsOnly) => loadNintendoWishlist(page, idsOnly, retryMs)));
    if (!short || !full) return { outcome: 'failed' };

    const listed = short.map(String);
    const entries = full.map((entry) => {
      const ids = [...(entry.nsuid_txt || [])].map(String);
      const wished = ids.filter((id) => listed.includes(id));
      // Wanting only an add-on, such as an upgrade pack, does not put the game itself on the wishlist.
      return { ids: wished.every((id) => id.startsWith('7005')) ? wished : ids, wished };
    });
    const described = new Set(entries.flatMap((e) => e.wished));
    const unread = listed.filter((id) => !described.has(id)); // still counted, but only under their own id
    entries.push(...unread.map((id) => ({ ids: [id], wished: [id] })));
    return { outcome: 'ok', ids: [...new Set(entries.flatMap((e) => e.ids))], entries, unread: unread.length };
  }

  /** Takes each game off the wishlist, in every edition that is on it. items: [{ slug, ids }]. */
  async function removeNintendo(items, { page, report, pause = 1200, readyMs, retryMs }) {
    const list = await listNintendo({ page, readyMs, retryMs });
    if (list.outcome !== 'ok') {
      items.forEach((i) => report(i.slug, list.outcome));
      return;
    }
    for (const item of items) {
      // By main id only: the entry of a game also names its add-ons, which can be wishlist items of their own.
      const wished = list.entries.filter((e) => mainIds(e.ids).some((id) => item.ids.includes(id))).flatMap((e) => e.wished);
      let outcome = wished.length ? 'removed' : 'absent';
      for (const id of wished) {
        try {
          await page.nindo.na.wishlist.delete(0, id, 'wishlist');
        } catch (e) {
          console.error('[wishlist-sync]', e);
          outcome = 'failed';
        }
        await sleep(pause);
      }
      report(item.slug, outcome);
    }
  }

  /**
   * Uses the site's own add function. The visible wishlist button is a toggle that would
   * REMOVE a game that is already listed, so it is deliberately never clicked.
   */
  async function runNintendo(items, { page, report, pause = 1200, readyMs, retryMs }) {
    const list = await listNintendo({ page, readyMs, retryMs });
    if (list.outcome !== 'ok') {
      items.forEach((i) => report(i.slug, list.outcome));
      return;
    }
    const wished = new Set(list.ids);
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
      findOnDeku, isFreshJob, createPacer, askPolitely, inLanes, runSteam, runNintendo, readNintendo,
      productIds, watchedStores, findGone, storesToLeave, suspectStores, addImportedIds, forgetAbsent, listSteam, listNintendo, removeSteam, removeNintendo,
    };
    return;
  }

  // ---------------------------------------------------------------- store tab entry point

  async function runWorker(store) {
    const job = GM_getValue(`job:${store}`, null);
    if (location.hash !== WORKER_HASH || !isFreshJob(job, Date.now())) return;
    GM_setValue(`job:${store}`, null); // claim it, so a reload cannot run it twice

    const cookie = store === 'steam' && /(?:^|; )sessionid=([^;]+)/.exec(document.cookie);
    const steam = {
      fetchFn: (url, opts) => fetch(url, { credentials: 'same-origin', ...opts }),
      sessionId: cookie ? decodeURIComponent(cookie[1]) : null,
      signedIn: Boolean(document.querySelector('#account_pulldown')),
    };
    const nintendo = { page: unsafeWindow };

    const readers = {
      steam: { ids: () => listSteam(steam) },
      nintendo: { ids: () => listNintendo(nintendo), read: () => readNintendo(nintendo) },
    };
    const reader = readers[store][job.kind];
    if (reader) {
      const result = await reader().catch((e) => {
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
      // Spelled out per kind, so that an unknown one can never end in adding or removing.
      if (job.kind === 'add') await (store === 'steam' ? runSteam(job.items, { ...steam, report }) : runNintendo(job.items, { ...nintendo, report }));
      if (job.kind === 'remove') await (store === 'steam' ? removeSteam(job.items, { ...steam, report }) : removeNintendo(job.items, { ...nintendo, report }));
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

  const pace = createPacer();

  async function fetchDoc(path) {
    const res = await askPolitely(() => fetch(path, { credentials: 'same-origin' }), { pace });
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

  const targetsRead = new Map(); // so that copying does not load the pages again that the check just read

  /** The Steam and Nintendo pages a game page links to. Their product ids are remembered for later checks. */
  async function readTargets(slug) {
    if (targetsRead.has(slug)) return targetsRead.get(slug);
    const { links } = await fetchItem(slug);
    const targets = pickTargets(links.map((a) => ({ href: a.href, row: ((a.closest('tr') || a).textContent || '').replace(/\s+/g, ' ') })));
    targetsRead.set(slug, targets);
    const history = loadHistory();
    history[slug] = { ...history[slug], ids: mergeIds(history[slug] && history[slug].ids, productIds(targets)) };
    GM_setValue('history', history);
    return targets;
  }

  async function searchDeku(name) {
    const { status, doc } = await fetchDoc(`/search?q=${encodeURIComponent(name)}`);
    if (status !== 200) throw new Error(`Deku Deals answered ${status} for a search`);
    return readCards(doc).map(([slug, title]) => ({ slug, title }));
  }

  /** The Nintendo product ids a game page links to, and where its wishlist form posts (to=true adds, to=false removes). */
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

  function forget(slug) {
    const history = loadHistory();
    delete history[slug];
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

  const storeUrl = (store) => (store === 'steam' ? 'https://store.steampowered.com/about/' : nintendoPage(readCountry()));

  /** Adds or removes items in a store tab (kind 'add' or 'remove'), calling onOutcome once for every item. */
  async function runStore(kind, store, items, onOutcome) {
    const seen = new Set();
    await openJob(store, storeUrl(store), { kind, items }, (result) => {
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

  const LINK_BUTTON = 'border:0;background:none;color:#0079a0;cursor:pointer;font:14px system-ui';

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

  const addHeading = (list, text) => list.append(el('div', 'padding:10px 0 6px;font-weight:600', text));
  const addNote = (list, text) => list.append(el('div', 'padding:6px 0;color:#555;font-size:13px;border-top:1px solid #eee', text));

  function addSyncRow(list, game) {
    const notes = STORES.map((s) => {
      const prior = game.record && game.record[s];
      return game.todo.includes(s) ? STORE_LABEL[s] : OUTCOME_TEXT[prior ? prior.outcome : 'country'];
    });
    const { check, cells } = addRow(list, game.title, notes, { widths: '150px 150px', ticked: game.safe });
    const set = (store, outcome) => (cells[STORES.indexOf(store)].textContent = `${STORE_LABEL[store]} ${OUTCOME_TEXT[outcome]}`);
    return { check, set };
  }

  function addImportRow(list, title, note, options) {
    const { check, cells } = addRow(list, title, [note], { widths: '210px', ...options });
    return { check, set: (text) => (cells[0].textContent = text) };
  }

  /**
   * Shows the confirm button, and resolves to true once it is clicked. The panel can be closed meanwhile.
   * With skipLabel there is a second button, which resolves to false.
   */
  async function waitForGo(ui, label, checks, skipLabel) {
    const go = el('button', BUTTON, label);
    const none = el('button', LINK_BUTTON, 'Untick all');
    none.addEventListener('click', () => checks.forEach((c) => (c.checked = false)));
    ui.foot.append(go, none);
    const skip = el('button', LINK_BUTTON, skipLabel);
    if (skipLabel) ui.foot.append(skip);
    busy = false;
    const confirmed = await new Promise((resolve) => {
      go.addEventListener('click', () => resolve(true), { once: true });
      skip.addEventListener('click', () => resolve(false), { once: true });
    });
    busy = true;
    ui.foot.replaceChildren();
    checks.forEach((c) => (c.disabled = true));
    return confirmed;
  }

  // ---------------------------------------------------------------- games bought or removed in a store

  /** Reads the wishlist of every store at the same time. */
  async function readStores(stores) {
    const lists = {};
    const partial = []; // stores with entries whose other ids are unknown, so a game may only look gone
    const owned = new Set();
    const problems = [];
    await Promise.all(stores.map(async (store) => {
      const result = await openJob(store, storeUrl(store), { kind: 'ids', items: [] });
      const ok = Boolean(result) && result.outcome === 'ok';
      lists[store] = ok ? new Set(result.ids) : null;
      if (ok && result.unread) partial.push(store);
      if (ok) (result.owned || []).forEach((id) => owned.add(id));
      else problems.push(`${STORE_LABEL[store]} was not checked for bought games: ${result && result.outcome === 'signin' ? 'sign in first' : 'its wishlist could not be read'}.`);
    }));
    return { lists, partial, owned, problems };
  }

  /** Finds the games that are no longer on a store wishlist. reading is a readStores() that already started, if any. */
  async function checkStores(games, stores, now, ui, reading) {
    if (!games.some((g) => watchedStores(g.record, now, stores).length)) {
      return { gone: [], unsure: new Set(), lists: {}, partial: [], owned: new Set(), problems: [] };
    }
    if (ui) ui.status.textContent = 'Checking your store wishlists…';
    const read = await (reading || readStores(stores));
    const { gone, unsure } = await findGone(games, {
      lists: read.lists,
      now,
      loadIds: async (slug) => productIds(await readTargets(slug)),
      onProgress: (n, total) => ui && (ui.status.textContent = `Looking for games you bought… ${n} of ${total}`),
    });
    GM_setValue('lastCheck', now);
    return { gone, unsure, ...read };
  }

  /** Lists the gone games, and after a click takes the ticked ones off the other store and Deku Deals. */
  async function offerRemoval(gone, games, { lists, partial, owned }, stores, now, ui) {
    const suspect = suspectStores(games, gone, now, stores);
    addHeading(ui.list, 'Bought or removed in a store');
    for (const game of gone) {
      const bought = game.from.includes('steam') && game.ids.steam.some((id) => owned.has(id));
      game.leave = storesToLeave(game, lists, stores);
      game.ticked = !game.from.some((s) => suspect.includes(s) || partial.includes(s));
      const reason = bought ? 'bought on Steam' : `gone from ${game.from.map((s) => STORE_LABEL[s]).join(' and ')}`;
      const places = ['Deku Deals', ...game.leave.map((s) => STORE_LABEL[s])].join(' and ');
      // The app behind a Steam package is unknown, so the script cannot take it off the wishlist.
      const byHand = game.record.steam && game.record.steam.outcome === 'package' ? ' (Steam: by hand)' : '';
      const { check, cells } = addRow(ui.list, game.title, [reason, `remove from ${places}${byHand}`], { widths: '130px 170px', ticked: game.ticked });
      game.row = { check, set: (text) => (cells[1].textContent = text) };
    }
    addNote(ui.list, suspect.length
      ? `Most games are gone from ${suspect.map((s) => STORE_LABEL[s]).join(' and ')}. Are you signed in to the right account? Tick only what should go.`
      : partial.length
        ? `Part of your ${partial.map((s) => STORE_LABEL[s]).join(' and ')} wishlist could not be read. Tick only what should go.`
        : 'If you untick a game, it stays and you are not asked again.');
    ui.status.textContent = `${gone.length} bought or removed in a store`;

    if (!(await waitForGo(ui, 'Remove ticked games', gone.map((g) => g.row.check), 'Not now'))) {
      gone.forEach((g) => g.row.set('kept for now'));
      return;
    }
    for (const game of gone.filter((g) => g.ticked && !g.row.check.checked)) {
      game.from.forEach((s) => record(game.slug, game.title, s, 'gone'));
      game.row.set('kept');
    }
    const chosen = gone.filter((g) => g.row.check.checked);
    if (chosen.length) await removeGames(chosen, ui);
    else ui.status.textContent = 'Nothing removed';
  }

  /**
   * The other store goes first and Deku Deals last. A game that could not leave the store stays on Deku Deals:
   * its Steam link would bring the game back anyway, and this way the next sync tries again.
   */
  async function removeGames(games, ui) {
    const stuck = new Set();
    games.forEach((g) => g.row.set('…'));
    for (const store of STORES) {
      const items = games.filter((g) => g.leave.includes(store)).map((g) => ({ slug: g.slug, title: g.title, ids: g.ids[store] }));
      if (!items.length) continue;
      ui.status.textContent = `Removing from ${STORE_LABEL[store]}…`;
      await runStore('remove', store, items, (item, outcome) => {
        if (OFF_LIST.has(outcome)) return;
        stuck.add(item.slug);
        games.find((g) => g.slug === item.slug).row.set(`${STORE_LABEL[store]} ${OUTCOME_TEXT[outcome]}`);
      });
    }

    const ready = games.filter((g) => !stuck.has(g.slug));
    let count = 0;
    for (const game of ready) {
      ui.status.textContent = `Removing from Deku Deals… ${++count} of ${ready.length}`;
      try {
        const { action } = await loadDekuItem(game.slug);
        if (!action) throw new Error(`No wishlist form for ${game.slug}`);
        await fetch(action, { method: 'POST', credentials: 'same-origin', body: new URLSearchParams({ to: 'false' }) });
      } catch (e) {
        if (e.stop) throw e;
        console.error('[wishlist-sync]', e);
      }
      await sleep(800);
    }

    // Trust the wishlist itself, not the replies, for what is really gone.
    let removed = 0;
    if (ready.length) {
      ui.status.textContent = 'Checking your Deku Deals wishlist…';
      const left = new Set((await collectWishlist(loadWishlistPage)).map((g) => g.slug));
      for (const game of ready) {
        const ok = !left.has(game.slug);
        game.row.set(ok ? '✓ removed' : '✗ still on Deku Deals');
        if (!ok) continue;
        removed++;
        forget(game.slug); // added again later, it counts as a new game
      }
    }
    ui.status.textContent = removed === games.length ? `Removed ${removed}` : `Removed ${removed} of ${games.length}. Sync again to retry.`;
  }

  // ---------------------------------------------------------------- copy to the stores

  async function copyGames(games, ui) {
    const queue = { steam: [], nintendo: [] };
    const tally = {};
    let count = 0;
    const found = new Map();
    await inLanes(games, async (game) => {
      ui.status.textContent = `Finding store pages… ${++count} of ${games.length}`;
      try {
        found.set(game.slug, await readTargets(game.slug));
      } catch (e) {
        if (e.stop) throw e;
        console.error('[wishlist-sync]', e);
      }
    });
    for (const game of games) {
      const targets = found.get(game.slug);
      if (!targets) {
        // One bad page should not stop the others. Nothing is recorded, so the next sync retries it.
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
    }

    const bySlug = new Map(games.map((g) => [g.slug, g]));
    for (const store of STORES) {
      if (!queue[store].length) continue;
      ui.status.textContent = `Adding to ${STORE_LABEL[store]}…`;
      await runStore('add', store, queue[store], (item, outcome) => {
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
      const now = Date.now();
      const stores = nintendoPage(readCountry()) ? STORES : ['steam'];
      // Store tabs take a few seconds, so start them right away. Automatic sync first sees if it needs them at all.
      const early = !auto && Object.values(loadHistory()).some((r) => watchedStores(r, now, stores).length);
      const reading = early ? readStores(stores) : null;
      const onDeku = await collectWishlist(loadWishlistPage);
      // An empty page can also mean "signed out", so that never clears the memory.
      if (onDeku.length) GM_setValue('history', forgetAbsent(loadHistory(), onDeku.map((g) => g.slug)));
      const history = loadHistory();
      const links = GM_getValue('links', {});
      const games = onDeku.map((g) => ({ ...g, record: addImportedIds(history[g.slug], g.slug, links), todo: storesToDo(history[g.slug], now, stores) }));
      const checkDue = now - GM_getValue('lastCheck', 0) > AUTO_CHECK_MS;
      if (auto && !checkDue && !games.some((g) => g.todo.length)) return;

      const check = await checkStores(games, stores, now, ui, reading);
      const { gone, unsure, lists, problems } = check;
      const goneSlugs = new Set(gone.map((g) => g.slug));
      const pending = games.filter((g) => g.todo.length && !goneSlugs.has(g.slug));
      // A game that could not be checked may have been bought, so that one is only copied if you tick it.
      pending.forEach((g) => (g.safe = !unsure.has(g.slug) && watchedStores(g.record, now, stores).every((s) => lists[s])));
      if (auto && !gone.length && !pending.some((g) => g.safe)) return;
      ui = ui || showPanel();
      problems.forEach((text) => addNote(ui.list, text));

      const copy = async () => {
        if (!pending.length) return;
        ui.status.textContent = `${pending.length} to copy`;
        addHeading(ui.list, 'Copy to your store wishlists');
        pending.forEach((g) => (g.row = addSyncRow(ui.list, g)));
        if (!auto) await waitForGo(ui, 'Copy ticked games', pending.map((g) => g.row.check));
        const chosen = pending.filter((g) => g.row.check.checked);
        if (chosen.length) await copyGames(chosen, ui);
        else ui.status.textContent = 'Nothing ticked';
      };

      if (auto) await copy(); // removing always waits for a click, so do not let it hold up the copying
      if (gone.length) await offerRemoval(gone, games, check, stores, now, ui);
      if (!auto) await copy();

      if (!gone.length && !pending.length) {
        ui.status.textContent = !games.length
          ? 'No games found. Are you signed in to Deku Deals?'
          : problems.length
            ? 'Nothing to copy'
            : 'Everything is already synced';
      }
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
