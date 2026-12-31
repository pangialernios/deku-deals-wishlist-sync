![Wishlist Sync: add a game once, copy it to every wishlist. Three piles of game cases for Deku Deals, Steam and Nintendo, with the same new game landing on each.](docs/banner.png)

# Wishlist Sync: Deku Deals to Steam and Nintendo eShop

You spot a game you want. Do you add it on Steam, on the Nintendo eShop, or on [Deku Deals](https://www.dekudeals.com), where you follow the prices? With this userscript you add it to Deku Deals, from your phone or your PC, and copy it to the other two with one click.

It also works backwards: games you wishlisted on the eShop years ago can be imported into Deku Deals, so you get price alerts for those too.

**[Install Wishlist Sync](https://raw.githubusercontent.com/pangialernios/deku-deals-wishlist-sync/main/wishlist-sync.user.js)** (needs [Tampermonkey](https://www.tampermonkey.net))

> [!IMPORTANT]
> The Nintendo side works for **Belgium, France, Germany, the Netherlands, Spain and the UK**. See [Which countries work?](#which-countries-work)

## See it in action

**Sync wishlist** lists every Deku Deals game that isn't on Steam or Nintendo yet. Untick what you don't want, then copy the rest.

![The Sync wishlist panel on a Deku Deals wishlist, listing 53 games to copy to Steam and Nintendo](docs/sync-wishlist.png)

**Import from Nintendo** finds your eShop wishlist on Deku Deals. Games are matched by Nintendo's own product ID, so a French or German title still finds the right page. If only the title matches, the game stays unticked for you to check.

<img src="docs/import-from-nintendo.png" width="592" alt="The Import from Nintendo panel, with matched games ticked and an uncertain match left unticked">

<sub>The first picture is a real wishlist. The second uses example data to show every kind of result.</sub>

## How it works

![Three situations. You find a new game: add it on Deku Deals and press Sync wishlist to copy it to Steam and Nintendo. You have an eShop wishlist: press Import from Nintendo to bring those games to Deku Deals. You have a Steam wishlist: link Steam on your Deku Deals account page, no script needed.](docs/how-it-works.png)

- **It clears out what you bought.** Buy a game in one store, and Sync offers to take it off the other wishlists too. See [below](#what-happens-when-i-buy-or-remove-a-game).
- **It asks first.** You see the full list and choose what gets copied. Nothing is ever removed without a click.
- **It skips what you have.** Games you already wishlisted in any edition, or own on Steam, are left alone.
- **It prefers the right edition.** Switch 2 comes before Switch, and the base game before a bundle.
- **It stays in your browser.** There is no server and no tracking. The script uses the sites you are already signed in to and never sees your passwords.

## Install

1. Add [Tampermonkey](https://www.tampermonkey.net) to your browser. In Chrome, open the extension's details page and turn on **Allow User Scripts**.
2. Open the [install link](https://raw.githubusercontent.com/pangialernios/deku-deals-wishlist-sync/main/wishlist-sync.user.js) and confirm.
3. Sign in to Deku Deals, [Steam](https://store.steampowered.com) and [Nintendo](https://www.nintendo.com) in the same browser. Set Deku Deals to the same country as your Nintendo account.
4. Open your [Deku Deals wishlist](https://www.dekudeals.com/wishlist). The two buttons are at the bottom right.

Try it with one game first: **Untick all**, tick one, copy it.

Your phone needs nothing installed. Add games on Deku Deals there, and sync when you are next at your PC.

## Questions

### Can I sync my Steam wishlist to Deku Deals?

Yes, and you don't need this script for it. Deku Deals has **Steam account linking** on its [account page](https://www.dekudeals.com/account).

### What happens when I buy or remove a game?

When you press **Sync wishlist**, the script first looks at your Steam and Nintendo wishlists. If a game used to be on one of them and no longer is, you bought it or removed it there. It is then not copied any further, and Sync offers to remove it from Deku Deals and the other store.

- **Remove ticked games** takes them off everywhere.
- **Untick a game** to keep it where it still is. You won't be asked about it again.
- **Not now** leaves everything as it is and asks again next time.

A few things to know:

- This works for games that this browser has already synced or imported. It can't tell that a game is gone if it never saw it there.
- The first sync after installing version 1.3 can take about a minute longer, because it looks up every game once.
- Removing a game on Deku Deals does not remove it from the stores.
- A game that Steam sells as a package has to be removed from Steam by hand. If you linked Steam on Deku Deals, it can come back otherwise.
- If you add a bought game to Deku Deals again later, it counts as a new game.

### Can it sync by itself?

Yes. Click the Tampermonkey icon on a Deku Deals page and switch on **Automatic sync**. New games are then copied when you visit Deku Deals, at most every 30 minutes and without asking. Removing games you bought still waits for your click. It is off by default.

### What do the results mean?

| Result | Meaning |
| --- | --- |
| ✓ added | Now on that store's wishlist |
| ✓ already there | It was on the wishlist before, in this or another edition |
| ✓ you own it | Already in your Steam library |
| ✓ removed | No longer on any of the wishlists |
| – no longer there | You bought or removed it in that store, and chose to keep it elsewhere |
| – not on this store | Deku Deals has no link to that store. Checked again after two weeks |
| ! package, add by hand | Steam sells it as a package, which can't be wishlisted |
| – country not supported | Nintendo sync doesn't cover your Deku Deals country yet |
| ✗ sign in first | Sign in to that store, then sync again |
| ✗ failed | Not recorded, so the next sync tries again |

### Which countries work?

Belgium, France, Germany, the Netherlands, Spain and the UK. The script follows the country at the top of Deku Deals. It has been used with a Belgian account; the other five are new, so please [report anything odd](https://github.com/pangialernios/deku-deals-wishlist-sync/issues).

Elsewhere, copying to Steam still works and the Nintendo part is switched off. To try another European country, add its `@match` line and an entry in `NINTENDO_SITES` near the top of the script.

### Which browsers work?

It has been used in Chrome on Windows. Other browsers with Tampermonkey may work but are untested.

## Under the hood

To read, add or remove games, the script opens a background tab on each store and uses the same functions the site's own buttons use. On Steam that includes the session ID from the page's cookie, which is only sent back to Steam. Results are kept in Tampermonkey's storage on your PC. Requests are spaced out to go easy on the sites.

Everything is in one file, [`wishlist-sync.user.js`](wishlist-sync.user.js), with no dependencies. Run the tests with Node:

```sh
node --test
```

If a site changes its pages, something may stop working. Please [report it](https://github.com/pangialernios/deku-deals-wishlist-sync/issues).

## Disclaimer

This is an unofficial fan project, not affiliated with or endorsed by Deku Deals, Valve or Nintendo. Names, trademarks and cover art belong to their owners. Use it at your own risk.

[MIT licence](LICENSE)
