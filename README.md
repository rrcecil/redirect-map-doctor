# Redirect map template and checker

A spreadsheet for planning a website move, and a script that tells you what's wrong with it: old addresses listed twice, loops, chains, missing or broken URLs, and pages that all get sent to the homepage.

One row per old address, with the new address beside it. Run the script on the file before launch, then run it with `--live` once the redirects are on to compare each one with the map.

## 30-second start

You need [Node.js](https://nodejs.org/) 20 or newer. There is nothing to install.

1. Download this project and open a terminal in its folder.
2. Try it on the sample, which has mistakes in it on purpose:

   ```
   node check-redirect-map.mjs examples/sample-map.csv
   ```

3. Open `redirect-map-template.csv` in Excel, Google Sheets or Numbers. Delete the sample rows, add your own, and save it as a CSV named `redirect-map.csv` in the same folder. Then:

   ```
   node check-redirect-map.mjs redirect-map.csv
   ```

## What it prints

This is the real output for the sample in step 2:

```
12 rows in examples/sample-map.csv, 1 marked as removed

TO FIX (7)
  row 4, duplicate: https://www.example.com/lawn-care.html
      Already on row 2 with a different New URL. Keep one.
  row 5, chain: https://www.example.com/contact-us
      Takes 2 redirects to arrive. Send it straight to https://www.example.com/contact/
  row 7, loop: https://www.example.com/spring
      Comes back to itself after 2 redirects, so the page never loads.
  row 8, loop: https://www.example.com/seasonal
      Comes back to itself after 2 redirects, so the page never loads.
  row 9, self: https://www.example.com/about/
      Old URL and New URL are the same address. If the page isn't moving, it doesn't need a row.
  row 10, blank-new: https://www.example.com/team
      New URL is blank. Add one, or set Code to 404 or 410 if the page is going on purpose.
  row 11, bad-url: www.example.com/faq
      Old URL: It needs the full address, starting with https:// or http://.

WORTH A LOOK (2)
  row 12, to-homepage: https://www.example.com/gallery
      Goes to the homepage. Use the closest matching page, or 404 or 410 if there is none.
  row 13, temporary-code: https://www.example.com/quote
      302 is a temporary redirect. Use 301 or 308 for a page that moved for good.

Result: 7 to fix, 2 worth a look. The file only; nothing was requested.
```

Row numbers match your spreadsheet, where the column titles are row 1. The exit code is 1 if there is anything to fix and 0 if not, so a build can stop on it. "Worth a look" doesn't fail a build.

## Filling in the map

The script reads four columns and leaves the rest alone. They can be in any order.

| Column | What goes in it |
| --- | --- |
| Old URL | The full old address, starting with `https://` or `http://`. Required. |
| New URL | The full address of the closest page on the new site. Blank if the page is going on purpose. |
| Code | 301 or 308 for a page that moved, 404 or 410 for one that's gone. |
| Match | Same page, Merged or Removed. Only "Removed" changes the check. |

The other columns in the template are for your own tracking and for the live results. There's more on filling them in, and on the order to do a move in, in the [website migration checklist](https://ryancecil.dev/blog/website-migration-checklist/) the template comes from.

## Checking the live site

```
node check-redirect-map.mjs redirect-map.csv --live
```

This requests each old URL, follows its redirects one at a time, and prints the status codes, the number of redirects (hops) and the final address. A row passes if it answers 301 or 308 and arrives at its New URL in one hop with a 200, or if a removed page answers 404 or 410. If the map itself says 302, 303 or 307, a temporary redirect passes.

**Only use `--live` with a map you trust.** It requests every address the map lists and follows wherever they redirect, so a map someone else made could point your computer at private addresses on your own network.

Use it on a site you run or have permission to check. It is built to be gentle:

- One site per run. `www` and non-`www` count as the same site. If the map covers several, pick one with `--host old-site.com`. Redirects are followed wherever they lead, including to another site.
- 500 rows at most, unless you raise it with `--max` (up to 5000). Rows left out are reported as not checked, and the run doesn't pass.
- At least 250 ms between requests, and 2 rows at a time. Change the gap with `--delay`, 100 ms or more.
- Each request waits 10 seconds at most (`--timeout`). Each row follows 10 redirects at most.
- It asks for headers only (HEAD). It sends a normal GET if the server drops the connection or answers HEAD with an error (other than 410, 429 or 503).
- It stops if the old site says 429 (too many requests), says 503 (too busy) three times in a row, or leaves 5 requests in a row unanswered. It then says how many rows were checked and shows what it found in them.
- Trouble on another site that a row redirects to is a finding on that row and doesn't stop the run. If that site says 429, it isn't asked again.
- It sends no cookies, logins or form data. It calls itself `redirect-map-script/1.0`.

Each redirect and each landing page is a request too, so expect about two per row.

## Saving a report

```
node check-redirect-map.mjs redirect-map.csv --live --report report.csv
```

The report is a copy of your map with Result and Findings columns added. With `--live` it also fills in Tested on, Code seen, Hops and Lands on. An older report with the same name is replaced. The script won't replace any other file, and it never changes your map. It tests that it can write the report before it requests anything. The two findings about the whole map (`mostly-homepage` and `live-not-checked`) are printed but aren't in the report.

A cell that starts with `=`, `+`, `-` or `@` gets a `'` in front of it in the report, so a spreadsheet shows it as text and doesn't run it as a formula. If an address has a login in it, like `https://name:password@site`, the login is replaced with `***` in the report and on screen.

## What each finding means

To fix (exit code 1):

| Finding | Meaning |
| --- | --- |
| `blank-old` | There's no Old URL on the row. |
| `blank-new` | There's no New URL, and nothing says the page was removed. |
| `bad-url` | The address isn't complete or valid. |
| `duplicate` | The same Old URL is on an earlier row with a different New URL, or New URL is blank on both. |
| `self` | The row redirects an address to itself. |
| `loop` | The redirects go in a circle, so the page never loads. |
| `chain` | The New URL is itself redirected by another row. Point the row at the final page. |
| `to-removed` | The New URL is a page that another row removes. |
| `mixed-message` | The row has a New URL but is marked as removed. |
| `bad-code` | The code isn't a redirect, 404 or 410. |
| `mostly-homepage` | More than half of the redirects go to the homepage. |
| `live-no-redirect` | The old address doesn't redirect. |
| `live-code` | The redirect is temporary and the map wants permanent, or the other way round. |
| `live-chain` | It took more than one redirect to arrive. |
| `live-loop` | The live redirects go in a circle. |
| `live-wrong-page` | It arrived somewhere other than the New URL. |
| `live-landing-error` | The page it arrived at didn't answer 200. |
| `live-not-removed` | The map says the page is gone, but it didn't answer 404 or 410. |
| `live-no-answer` | The request failed or took too long, or the redirect points at something that isn't a web address. |
| `live-not-checked` | Some rows weren't requested, because of `--max` or because the run stopped early. |
| `live-sample` | An example.com row is still in the map. It wasn't requested. |

Worth a look (exit code 0 if there is nothing else):

| Finding | Meaning |
| --- | --- |
| `duplicate` | The same Old URL is listed twice, going to the same place. |
| `to-homepage` | This page goes to the homepage. |
| `no-code` | Code is blank. Some hosts then use a temporary 302. |
| `temporary-code` | The code is 302, 303 or 307. |
| `hash-in-old` | The Old URL has a `#` part, which browsers never send to the server. |
| `live-hash` | It arrived at the right page, but the part after `#` is different. |

## Limits

- It can't tell you which old addresses are missing from the map, or whether a New URL is a good match. It only checks what's in the file.
- If an Old URL is listed twice, only the first of those rows is followed for loops and chains.
- It checks one address per row. It doesn't understand wildcard or pattern rules.
- `/about` and `/about/` are different addresses, and so are `/About` and `/about`. Add a row for each form your old site used.
- `--live` sees what a simple script sees. It doesn't run JavaScript, so it misses redirects made by a page's own code. A site that blocks scripts may answer 403 to it and still work in a browser.
- `--live` trusts the server's answer to HEAD unless it's an error. A few servers answer HEAD and GET differently.
- It doesn't change your site or write redirect rules.

## Tests

```
node --test
```

The tests use a small server on your own computer and don't touch the internet.

## License

[MIT](LICENSE)
