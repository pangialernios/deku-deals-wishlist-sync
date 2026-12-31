// Run with: node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ws = require('./wishlist-sync.user.js');

const nin = (nsuid) => `https://www.nintendo.com/fr-be/Games/x-1.html?nsuid=${nsuid}`;

test('prefers Switch 2 over Switch, wherever it appears', () => {
  const t = ws.pickTargets([
    { href: nin('70010000000011'), row: 'Switch Digital €29,99' },
    { href: nin('70010000000011'), row: 'Sale ends January 4' },
    { href: 'https://store.steampowered.com/app/1234560/X?utm_source=dekudeals', row: 'Steam Digital' },
    { href: nin('70010000000012'), row: 'Switch 2 Digital €33,74' },
  ]);
  assert.equal(t.steam.appid, 1234560);
  assert.equal(t.nintendo.nsuid, '70010000000012');
});

test('prefers the base game over a bundle, even a Switch 2 bundle', () => {
  const t = ws.pickTargets([
    { href: nin('70070000000021'), row: 'Switch 2 Digital €119,99' },
    { href: nin('70010000000022'), row: 'Switch Digital €69,99' },
  ]);
  assert.equal(t.nintendo.nsuid, '70010000000022');
});

test('uses a bundle when that is all there is; Steam packages are flagged', () => {
  const t = ws.pickTargets([
    { href: nin('70070000000031'), row: 'Switch Digital' },
    { href: 'https://store.steampowered.com/sub/654321', row: 'Steam Digital' },
  ]);
  assert.equal(t.nintendo.nsuid, '70070000000031');
  assert.deepEqual(t.steam, { package: true });
});

test('the same Nintendo id is found on every supported country site', () => {
  for (const site of ['fr-be', 'fr-fr', 'de-de', 'nl-nl', 'es-es', 'en-gb']) {
    const t = ws.pickTargets([{ href: `https://www.nintendo.com/${site}/Games/x-1.html?nsuid=70010000000011`, row: 'Switch Digital' }]);
    assert.equal(t.nintendo.nsuid, '70010000000011', site);
  }
});

test('each country opens its own Nintendo page, and the script is allowed to run there', () => {
  const header = fs.readFileSync(require.resolve('./wishlist-sync.user.js'), 'utf8').split('==/UserScript==')[0];
  const sites = { BE: 'fr-be', FR: 'fr-fr', DE: 'de-de', NL: 'nl-nl', ES: 'es-es', GB: 'en-gb', UK: 'en-gb' };
  for (const [code, site] of Object.entries(sites)) {
    assert.ok(ws.nintendoPage(code).startsWith(`https://www.nintendo.com/${site}/`), code);
    assert.ok(header.includes(`https://www.nintendo.com/${site}/*`), `no @match for ${site}`);
  }
  // What Deku Deals' top bar really contains: an icon character, then the letters.
  for (const code of Object.keys(sites)) assert.equal(ws.nintendoPage(`\n\uf7a2\n${code}\n`), ws.nintendoPage(code), code);
  for (const other of ['US', 'IT', '', undefined, 'constructor']) assert.equal(ws.nintendoPage(other), null);
});

test('without a supported country, only Steam is synced', () => {
  assert.deepEqual(ws.storesToDo(undefined, 0, ['steam']), ['steam']);
  assert.deepEqual(ws.storesToDo({ steam: { outcome: 'added', at: 0 } }, 0, ['steam']), []);
});

test('ignores look-alike and unrelated links', () => {
  const t = ws.pickTargets([
    { href: 'https://evil.example/https://store.steampowered.com/app/1', row: '' },
    { href: 'https://www.nintendo.com.evil.example/x?nsuid=70010000000011', row: '' },
    { href: 'https://www.nintendo.com/fr-be/x', row: 'Switch Physical' },
  ]);
  assert.deepEqual(t, { steam: null, nintendo: null });
});

test('only unfinished stores are retried, and "missing" expires', () => {
  const day = 86400000;
  const now = 100 * day;
  assert.deepEqual(ws.storesToDo(undefined, now), ['steam', 'nintendo']);
  assert.deepEqual(ws.storesToDo({ steam: { outcome: 'added', at: 0 }, nintendo: { outcome: 'signin', at: now } }, now), ['nintendo']);
  assert.deepEqual(ws.storesToDo({ steam: { outcome: 'owned', at: 0 }, nintendo: { outcome: 'missing', at: now - day } }, now), []);
  assert.deepEqual(ws.storesToDo({ steam: { outcome: 'owned', at: 0 }, nintendo: { outcome: 'missing', at: now - 15 * day } }, now), ['nintendo']);
});

test('stale, future or malformed jobs are ignored', () => {
  assert.equal(ws.isFreshJob({ at: 1000, items: [] }, 2000), true);
  assert.equal(ws.isFreshJob({ at: 1000, items: [] }, 1000 + 6 * 60000), false);
  assert.equal(ws.isFreshJob({ at: 5000, items: [] }, 1000), false);
  assert.equal(ws.isFreshJob(null, 1000), false);
});

test('Steam: skips wishlisted and owned games, posts only the rest', async () => {
  const posted = [];
  const fetchFn = async (url, opts) => {
    if (url.startsWith('/dynamicstore')) return { ok: true, json: async () => ({ rgWishlist: [1], rgOwnedApps: [2] }) };
    posted.push([url, opts.method, opts.body.get('appid'), opts.body.get('sessionid')]);
    return { ok: true, json: async () => ({ success: opts.body.get('appid') === '3' }) };
  };
  const out = {};
  const items = [1, 2, 3, 4].map((n) => ({ slug: `g${n}`, appid: n }));
  await ws.runSteam(items, { fetchFn, sessionId: 'test', signedIn: true, report: (s, o) => (out[s] = o), pause: 0 });
  assert.deepEqual(out, { g1: 'already', g2: 'owned', g3: 'added', g4: 'failed' });
  assert.deepEqual(posted, [['/api/addtowishlist', 'POST', '3', 'test'], ['/api/addtowishlist', 'POST', '4', 'test']]);
});

test('Steam: signed out sends nothing', async () => {
  const out = {};
  await ws.runSteam([{ slug: 'a', appid: 1 }], {
    fetchFn: () => assert.fail('must not call Steam'), sessionId: 'x', signedIn: false, report: (s, o) => (out[s] = o),
  });
  assert.deepEqual(out, { a: 'signin' });
});

// entries: what the full list says per wishlist entry, by default just the wishlisted id itself.
const nintendoPage = (loggedIn, calls, wished = [], entries) => ({
  nindo: {
    store: { getters: { isUserLoggedIn: loggedIn } },
    na: {
      User: { prototype: { getUserWishlist: async (idsOnly) => (idsOnly || !Array.isArray(wished) ? wished : entries || wished.map((id) => ({ nsuid_txt: [id] }))) } },
      wishlist: {
        add: async (_z, nsuid) => {
          calls.push(nsuid);
          if (nsuid === 'dup') throw { detail: { error: { code: 1503 } } };
          if (nsuid === 'bad') throw new Error('Promise Timed Out');
        },
        delete: () => assert.fail('adding must never remove anything'),
      },
    },
  },
});

test('Nintendo: adds, treats 1503 as already listed, never deletes', async () => {
  const calls = [];
  const out = {};
  const items = ['new', 'dup', 'bad'].map((n) => ({ slug: n, nsuid: n, editions: [n] }));
  await ws.runNintendo(items, { page: nintendoPage(true, calls), report: (s, o) => (out[s] = o), pause: 0 });
  assert.deepEqual(out, { new: 'added', dup: 'already', bad: 'failed' });
  assert.deepEqual(calls, ['new', 'dup', 'bad']);
});

test('Nintendo: a game wishlisted in another edition is not added a second time', async () => {
  const { nintendo } = ws.pickTargets([
    { href: nin('70010000000012'), row: 'Switch 2 Digital' },
    { href: nin('70010000000011'), row: 'Switch Digital' },
    { href: nin('70050000000051'), row: 'Switch 2 Digital' },
  ]);
  assert.deepEqual(nintendo, { nsuid: '70010000000012', editions: ['70010000000012', '70010000000011'] });

  const run = async (wished) => {
    const calls = [];
    const out = {};
    await ws.runNintendo([{ slug: 'g', ...nintendo }], { page: nintendoPage(true, calls, wished), report: (s, o) => (out[s] = o), pause: 0, retryMs: 0 });
    return [out.g, calls];
  };
  assert.deepEqual(await run(['70010000000011']), ['already', []]);
  assert.deepEqual(await run([70010000000012]), ['already', []]);
  assert.deepEqual(await run(['70050000000051']), ['added', ['70010000000012']]); // only the upgrade pack is listed
  assert.deepEqual(await run([]), ['added', ['70010000000012']]);
  assert.deepEqual(await run(new Error('token')), ['failed', []]); // list unreadable: add nothing blindly
});

test('Nintendo: signed out and changed page are told apart, nothing is sent', async () => {
  const calls = [];
  const out = {};
  const report = (s, o) => (out[s] = o);
  await ws.runNintendo([{ slug: 'a', nsuid: '1' }], { page: nintendoPage(false, calls), report, readyMs: 10 });
  await ws.runNintendo([{ slug: 'b', nsuid: '1' }], { page: {}, report, readyMs: 10 });
  assert.deepEqual(out, { a: 'signin', b: 'failed' });
  assert.deepEqual(calls, []);
});

test('follows real next-page links only', () => {
  assert.equal(ws.hasNextPage(['/wishlist?view=grid', '/wishlist?view=list'], 1), false);
  assert.equal(ws.hasNextPage(['/wishlist?page=2', '/wishlist?page=2&view=grid'], 1), true);
  assert.equal(ws.hasNextPage(['/wishlist?page=1'], 2), false);
});

const pages = (list) => async (n) => ({ games: [], pager: [], ...(list[n - 1] || { status: 404 }) });

test('a 404 on page 2 ends the wishlist (Deku Deals links to it anyway)', async () => {
  const load = pages([{ status: 200, games: [['a', 'A'], ['b', 'B']], pager: ['/wishlist?page=2'] }]);
  assert.deepEqual(await ws.collectWishlist(load, 0), [{ slug: 'a', title: 'A' }, { slug: 'b', title: 'B' }]);
});

test('reads several pages, and never loops on a repeating page', async () => {
  const load = pages([
    { status: 200, games: [['a', 'A']], pager: ['/wishlist?page=2'] },
    { status: 200, games: [['b', 'B']], pager: ['/wishlist?page=3'] },
    { status: 200, games: [['b', 'B']], pager: ['/wishlist?page=4'] },
    { status: 200, games: [['z', 'Z']], pager: [] },
  ]);
  assert.deepEqual((await ws.collectWishlist(load, 0)).map((g) => g.slug), ['a', 'b']);
});

test('real errors are still reported, so a partial list is never treated as complete', async () => {
  await assert.rejects(ws.collectWishlist(pages([{ status: 404 }]), 0), /404/);
  await assert.rejects(ws.collectWishlist(pages([{ status: 200, games: [['a', 'A']], pager: ['?page=2'] }, { status: 503 }]), 0), /503/);
});

const deku = (catalog) => {
  const calls = { search: [], load: [] };
  return {
    calls,
    pause: 0,
    search: async (name) => (calls.search.push(name), catalog.filter((c) => c.hits.includes(name)).map(({ slug, title }) => ({ slug, title }))),
    loadItem: async (slug) => (calls.load.push(slug), { nsuids: catalog.find((c) => c.slug === slug).nsuids, action: '/x' }),
  };
};

test('import: matches on product id, not on the first or best-looking title', async () => {
  const d = deku([
    { slug: 'dlc', title: 'Lantern', hits: ['Lantern'], nsuids: ['70050000000001'] },
    { slug: 'game', title: 'Lantern (Switch)', hits: ['Lantern'], nsuids: ['70010000000041'] },
  ]);
  const m = await ws.findOnDeku({ title: 'Lantern™', master: '', nsuids: ['70010000000041'] }, d);
  assert.equal(m.slug, 'game');
  assert.equal(m.sure, true);
});

test('import: same title without the id is unsure, an unrelated result is no match', async () => {
  const item = { title: 'Café Quest', master: '', nsuids: ['1'] };
  const same = await ws.findOnDeku(item, deku([{ slug: 'cq', title: 'Cafe Quest', hits: ['Café Quest'], nsuids: ['2'] }]));
  assert.deepEqual([same.slug, same.sure], ['cq', false]);
  assert.equal(await ws.findOnDeku(item, deku([{ slug: 'x', title: 'Other', hits: ['Café Quest'], nsuids: ['2'] }])), null);
});

test('import: tries the English title first, then the local one, then without the edition suffix', () => {
  assert.deepEqual(ws.searchNames({ title: 'Jeu – Nintendo Switch 2 Edition', master: 'Game – Nintendo Switch 2 Edition' }), [
    'Game – Nintendo Switch 2 Edition', 'Jeu – Nintendo Switch 2 Edition', 'Game', 'Jeu',
  ]);
});

const readPage = (answers, loggedIn = true) => ({
  nindo: {
    store: { getters: { isUserLoggedIn: loggedIn, getUserWishlistNsuids: ['1', '2', '3'] } },
    na: { User: { prototype: { getUserWishlist: async () => answers.shift() } } },
  },
});

test('import: reads Nintendo entries, retries when it hands back an error, counts gaps', async () => {
  const r = await ws.readNintendo({ page: readPage([new Error('token'), [{ title: 'A', title_master_s: 'AA', nsuid_txt: ['1', '2'] }]]), retryMs: 0 });
  assert.deepEqual(r, { outcome: 'ok', items: [{ title: 'A', master: 'AA', nsuids: ['1', '2'] }], unread: 1 });
});

test('import: signed out, broken and empty are told apart', async () => {
  assert.deepEqual(await ws.readNintendo({ page: readPage([], false), readyMs: 5 }), { outcome: 'signin' });
  assert.deepEqual(await ws.readNintendo({ page: {}, readyMs: 5 }), { outcome: 'failed' });
  assert.deepEqual(await ws.readNintendo({ page: readPage([undefined, undefined, undefined]), retryMs: 0 }), { outcome: 'failed' });
  assert.equal((await ws.readNintendo({ page: readPage([[]]) })).outcome, 'ok');
});

test('import: an upgrade pack listed with a game never stands in for the game', async () => {
  const name = 'Star Harbor Nintendo Switch 2 Edition';
  const m = await ws.findOnDeku({ title: name, master: name, nsuids: ['70010000000012', '70050000000051'] }, deku([
    { slug: 'upgrade-pack', title: 'Star Harbor - Nintendo Switch 2 Edition Upgrade Pack', hits: [name, 'Star Harbor'], nsuids: ['70050000000051'] },
    { slug: 'game', title: 'Star Harbor', hits: ['Star Harbor'], nsuids: ['70010000000011', '70010000000012'] },
  ]));
  assert.deepEqual([m.slug, m.sure], ['game', true]);
  assert.deepEqual(ws.mainIds(['70070000000031', '70050000000001']), ['70070000000031']);
});

test('import: trademark signs do not glue words together', () => {
  assert.deepEqual(ws.searchNames({ title: 'SKY RACER™7: OPEN AIR', master: '' }), ['SKY RACER 7: OPEN AIR']);
  assert.deepEqual(ws.searchNames({ title: 'Night Ferry – Nintendo Switch™ 2 Edition', master: '' }), ['Night Ferry – Nintendo Switch 2 Edition', 'Night Ferry']);
});

// ---- games bought or removed in a store

const HOUR = 3600000;
const NOW = 1000 * HOUR;
const on = (outcome = 'already', at = 0) => ({ outcome, at });
const lists = (steam, nintendo) => ({ steam: steam && new Set(steam), nintendo: nintendo && new Set(nintendo) });
const ids = (steam, nintendo) => ({ steam, nintendo });
const goneOf = async (games, opts) => {
  const { gone, unsure } = await ws.findGone(games, { now: NOW, pause: 0, loadIds: () => assert.fail('no page needed'), ...opts });
  return [gone.map((g) => [g.slug, g.from]), [...unsure]];
};

test('gone: a game that left one store is found, one that is still listed needs no page', async () => {
  const games = [
    { slug: 'bought', record: { steam: on(), nintendo: on('added'), ids: ids(['1'], ['n1']) } },
    { slug: 'kept', record: { steam: on(), nintendo: on(), ids: ids(['2'], ['n2', 'n2b']) } },
  ];
  const loaded = [];
  const loadIds = async (slug) => (loaded.push(slug), ids(['1'], ['n1']));
  assert.deepEqual(await goneOf(games, { lists: lists(['1', '2'], ['n2b']), loadIds }), [[['bought', ['nintendo']]], []]);
  assert.deepEqual(loaded, ['bought']);
});

test('gone: only counts for games that were on the store wishlist before', async () => {
  const none = lists([], []);
  for (const outcome of ['owned', 'missing', 'failed', 'signin', 'package', 'gone']) {
    assert.deepEqual(await goneOf([{ slug: 'g', record: { steam: on(outcome), ids: ids(['1'], []) } }], { lists: none }), [[], []], outcome);
  }
  assert.deepEqual(await goneOf([{ slug: 'new' }], { lists: none }), [[], []]);
  assert.deepEqual(await goneOf([{ slug: 'g', record: { steam: on('added', NOW - 60000), ids: ids(['1'], []) } }], { lists: none }), [[], []], 'just copied');
});

test('gone: an unreadable store or page never makes a game look bought', async () => {
  const game = { slug: 'g', record: { steam: on(), nintendo: on(), ids: ids(['1'], ['n1']) } };
  assert.deepEqual(await goneOf([game], { lists: lists(['1'], null) }), [[], []]);
  assert.deepEqual(await goneOf([game], { lists: lists(null, null) }), [[], []]);
  const err = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await goneOf([game], { lists: lists(['1'], []), loadIds: async () => { throw new Error('500'); } }), [[], ['g']]);
    await assert.rejects(goneOf([game], { lists: lists(['1'], []), loadIds: async () => { throw Object.assign(new Error('slow down'), { stop: true }); } }), /slow down/);
  } finally {
    console.error = err;
  }
});

test('gone: a replaced product id, or records from before 1.3 without ids, are looked up first', async () => {
  const loadIds = async () => ids(['1'], ['new']);
  const replaced = { slug: 'g', record: { nintendo: on(), ids: ids([], ['old']) } };
  assert.deepEqual(await goneOf([replaced], { lists: lists([], ['new']), loadIds }), [[], []]);
  assert.deepEqual(await goneOf([replaced], { lists: lists([], ['old']) }), [[], []]);
  assert.deepEqual(await goneOf([{ slug: 'g', record: { nintendo: on() } }], { lists: lists([], ['new']), loadIds }), [[], []]);
  assert.deepEqual(await goneOf([{ slug: 'g', record: { nintendo: on() } }], { lists: lists([], []), loadIds }), [[['g', ['nintendo']]], []]);
  // Deku Deals no longer links to the store: that says nothing about the wishlist.
  assert.deepEqual(await goneOf([{ slug: 'g', record: { nintendo: on() } }], { lists: lists([], []), loadIds: async () => ids([], []) }), [[], ['g']]);
});

test('gone: it only has to leave a store that really has it', () => {
  const game = { from: ['nintendo'], ids: ids(['1'], ['n1']), record: { steam: on(), nintendo: on() } };
  assert.deepEqual(ws.storesToLeave(game, lists(['1'], [])), ['steam']);
  assert.deepEqual(ws.storesToLeave(game, lists(['9'], [])), []);
  assert.deepEqual(ws.storesToLeave(game, lists(null, [])), ['steam'], 'unreadable, but recorded as listed');
  assert.deepEqual(ws.storesToLeave({ ...game, record: { steam: on('signin') } }, lists(null, [])), [], 'never got there');
  assert.deepEqual(ws.storesToLeave({ ...game, from: ['steam'] }, lists([], ['n1']), ['steam']), [], 'country without Nintendo');
});

test('gone: most of a wishlist vanishing at once is suspicious, a few games are not', () => {
  const games = Array.from({ length: 10 }, (_, i) => ({ slug: `g${i}`, record: { steam: on(), nintendo: on() } }));
  const gone = (n) => games.slice(0, n).map((g) => ({ ...g, from: ['nintendo'] }));
  assert.deepEqual(ws.suspectStores(games, gone(10), NOW), ['nintendo']);
  assert.deepEqual(ws.suspectStores(games, gone(5), NOW), []);
  assert.deepEqual(ws.suspectStores(games.slice(0, 3), gone(3), NOW), []);
});

test('gone: "gone" is final, and a game that left Deku Deals is forgotten', () => {
  assert.deepEqual(ws.storesToDo({ steam: on('added'), nintendo: on('gone') }, NOW), []);
  assert.deepEqual(ws.forgetAbsent({ a: { steam: on() }, b: {} }, ['a', 'c']), { a: { steam: on() } });
});

test('product ids cover every edition, and a package has none', () => {
  assert.deepEqual(ws.productIds({ steam: { appid: 7 }, nintendo: { nsuid: 'n2', editions: ['n1', 'n2'] } }), ids(['7'], ['n2', 'n1']));
  assert.deepEqual(ws.productIds({ steam: { package: true }, nintendo: null }), ids([], []));
});

test('Steam: lists the wishlist, and removes only what is on it', async () => {
  const posted = [];
  const fetchFn = async (url, opts) => {
    if (url.startsWith('/dynamicstore')) return { ok: true, json: async () => ({ rgWishlist: [1, 2], rgOwnedApps: [5] }) };
    posted.push([url, opts.method, opts.body.get('appid'), opts.body.get('sessionid')]);
    return { ok: true, json: async () => ({ success: opts.body.get('appid') === '1' }) };
  };
  assert.deepEqual(await ws.listSteam({ fetchFn, signedIn: true }), { outcome: 'ok', ids: ['1', '2'], owned: ['5'] });
  assert.deepEqual(await ws.listSteam({ fetchFn, signedIn: false }), { outcome: 'signin' });
  const out = {};
  const items = [['a', '1'], ['b', '2'], ['c', '3']].map(([slug, id]) => ({ slug, ids: [id] }));
  await ws.removeSteam(items, { fetchFn, sessionId: 'test', signedIn: true, report: (s, o) => (out[s] = o), pause: 0 });
  assert.deepEqual(out, { a: 'removed', b: 'failed', c: 'absent' });
  assert.deepEqual(posted, [['/api/removefromwishlist', 'POST', '1', 'test'], ['/api/removefromwishlist', 'POST', '2', 'test']]);
  await ws.removeSteam(items, { fetchFn: () => assert.fail('must not call Steam'), sessionId: 'x', signedIn: false, report: (s, o) => (out[s] = o) });
  assert.equal(out.a, 'signin');
});

test('Nintendo: removes every listed edition, and nothing else', async () => {
  const run = async (wished, itemIds, { remove, entries } = {}) => {
    const deleted = [];
    const page = nintendoPage(true, [], wished, entries && entries.map((nsuid_txt) => ({ nsuid_txt })));
    page.nindo.na.wishlist.add = () => assert.fail('removing must never add');
    page.nindo.na.wishlist.delete = async (_z, id) => (deleted.push(id), remove && remove(id));
    const out = {};
    await ws.removeNintendo([{ slug: 'g', ids: itemIds }], { page, report: (s, o) => (out[s] = o), pause: 0, retryMs: 0 });
    return [out.g, deleted];
  };
  assert.deepEqual(await run(['n1', 'n2', 'other'], ['n1', 'n2', 'n3']), ['removed', ['n1', 'n2']]);
  assert.deepEqual(await run(['other'], ['n1']), ['absent', []]);
  assert.deepEqual(await run(new Error('token'), ['n1']), ['failed', []]);

  // Deku Deals links to the base game, while the bundle is what was wishlisted.
  const bundle = { entries: [['70070000000031', '70010000000011', '70050000000051']] };
  assert.deepEqual(await run(['70070000000031'], ['70010000000011'], bundle), ['removed', ['70070000000031']]);
  // The page of an upgrade pack must not take the game itself off the list.
  assert.deepEqual(await run(['70070000000031'], ['70050000000051'], bundle), ['absent', []]);
  const err = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await run(['n1'], ['n1'], { remove: () => { throw new Error('Promise Timed Out'); } }), ['failed', ['n1']]);
  } finally {
    console.error = err;
  }
});

test('Nintendo: a game wishlisted as a bundle also counts under its other ids', async () => {
  const [bundle, game, pack, other] = ['70070000000031', '70010000000011', '70050000000051', '70010000000077'];
  const list = (wished, entries) => ws.listNintendo({ page: nintendoPage(true, [], wished, entries.map((nsuid_txt) => ({ nsuid_txt }))), retryMs: 0 });
  const listed = await list([bundle], [[bundle, game, pack]]);
  assert.deepEqual([listed.ids, listed.unread], [[bundle, game, pack], 0]);
  // So it is neither called gone, nor added a second time.
  assert.deepEqual(await goneOf([{ slug: 'g', record: { nintendo: on(), ids: ids([], [game]) } }], { lists: lists([], listed.ids) }), [[], []]);
  const calls = [];
  const out = {};
  const page = nintendoPage(true, calls, [bundle], [{ nsuid_txt: [bundle, game] }]);
  await ws.runNintendo([{ slug: 'g', nsuid: game, editions: [game] }], { page, report: (s, o) => (out[s] = o), pause: 0, retryMs: 0 });
  assert.deepEqual([out.g, calls], ['already', []]);

  // Only the upgrade pack is wanted, for instance because the game was bought.
  assert.deepEqual((await list([pack], [[game, pack]])).ids, [pack]);
  // An entry the site cannot describe is counted under its own id, and reported.
  const gap = await list([game, other], [[game]]);
  assert.deepEqual([gap.ids, gap.unread], [[game, other], 1]);
});

test('lanes: a few at a time, every item once, and an error stops the rest', async () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
  const items = Array.from({ length: 20 }, (_, i) => i);
  const done = [];
  let active = 0;
  let most = 0;
  await ws.inLanes(items, async (i) => {
    most = Math.max(most, ++active);
    await tick();
    active--;
    done.push(i);
  }, { pause: 0 });
  assert.deepEqual([most, done.sort((a, b) => a - b)], [4, items]);

  const started = [];
  await assert.rejects(ws.inLanes(items, async (i) => {
    started.push(i);
    await tick();
    if (i === 1) throw new Error('slow down');
  }, { pause: 0 }), /slow down/);
  await tick();
  assert.ok(started.length <= 8, `${started.length} started`);
  await ws.inLanes([], () => assert.fail('nothing to do'));
});

test('gone: looks up only what is missing, and keeps the order of the wishlist', async () => {
  const games = ['a', 'b', 'c', 'd'].map((slug) => ({ slug, record: { nintendo: on(), ids: ids([], [slug]) } }));
  const seen = [];
  const slow = { a: 9, c: 3, d: 0 };
  const loadIds = async (slug) => (await new Promise((resolve) => setTimeout(resolve, slow[slug])), ids([], [slug]));
  const [gone] = await goneOf(games, { lists: lists([], ['b']), loadIds, onProgress: (n, total) => seen.push([n, total]) });
  assert.deepEqual(gone.map(([slug]) => slug), ['a', 'c', 'd']);
  assert.deepEqual(seen, [[1, 3], [2, 3], [3, 3]]);
});

test('pace: a burst goes through at once, the rest one per interval', async () => {
  const pace = ws.createPacer({ burst: 5, everyMs: 40 });
  const start = Date.now();
  const at = await Promise.all(Array.from({ length: 8 }, async () => (await pace(), Date.now() - start)));
  assert.ok(Math.max(...at.slice(0, 5)) < 35, `burst took ${at}`);
  [40, 80, 120].forEach((ms, i) => assert.ok(at[5 + i] >= ms - 5, `request ${6 + i} at ${at[5 + i]}`));
});

test('pace: "too many requests" is retried a few times, other answers are not', async () => {
  const run = async (statuses) => {
    let asked = 0;
    const ask = async () => ({ status: statuses[asked++], headers: new Map() });
    const res = await ws.askPolitely(ask, { pace: async () => {}, waits: [1, 1] });
    return [res.status, asked];
  };
  assert.deepEqual(await run([200]), [200, 1]);
  assert.deepEqual(await run([429, 429, 200]), [200, 3]);
  assert.deepEqual(await run([429, 429, 429, 200]), [429, 3]);
  assert.deepEqual(await run([403, 200]), [403, 1]);
});

test('gone: a game from an earlier import needs no page while Nintendo still lists it', async () => {
  const links = { '70010000000011': 'g', '70070000000031': 'g', '70010000000099': 'other' };
  const record = ws.addImportedIds({ nintendo: on() }, 'g', links);
  assert.deepEqual(record.ids, ids([], ['70010000000011', '70070000000031']));
  assert.deepEqual(await goneOf([{ slug: 'g', record }], { lists: lists([], ['70010000000011']) }), [[], []]);
  assert.equal(ws.addImportedIds(undefined, 'g', links), undefined);
  assert.deepEqual(ws.addImportedIds({ ids: ids([], ['x']) }, 'g', links).ids.nintendo, ['x']);
});
