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

const nintendoPage = (loggedIn, calls, wished = []) => ({
  nindo: {
    store: { getters: { isUserLoggedIn: loggedIn } },
    na: {
      User: { prototype: { getUserWishlist: async (idsOnly) => (idsOnly ? wished : assert.fail('only ids are needed')) } },
      wishlist: {
        add: async (_z, nsuid) => {
          calls.push(nsuid);
          if (nsuid === 'dup') throw { detail: { error: { code: 1503 } } };
          if (nsuid === 'bad') throw new Error('Promise Timed Out');
        },
        delete: () => assert.fail('must never remove anything'),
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
