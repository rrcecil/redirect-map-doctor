#!/usr/bin/env node
// Checks a website move's redirect map: a CSV with an Old URL and a New URL column.
// Needs Node 20 or newer and nothing else. See README.md.

import { closeSync, existsSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const HELP = `Usage: node check-redirect-map.mjs <map.csv> [options]

Without --live, only the file is read and nothing is sent anywhere.

  --live            also request each old URL and compare the answer with the map
  --report <file>   write a CSV copy of the map with the results filled in
                    (replaces an older report, never any other file)
  --help            show this text

With --live (only use it with a map you trust):
  --host <name>     check only old URLs on this site, if the map covers several
  --max <number>    most rows to check, 1 to 5000 (default 500)
  --delay <ms>      gap between requests, 100 to 60000 (default 250)
  --timeout <s>     seconds to wait for each answer, 1 to 60 (default 10)

Exit code: 0 if there is nothing to fix, 1 if there is or the check couldn't run.`;

const USER_AGENT = 'redirect-map-doctor/1.0';
const AT_ONCE = 2; // rows checked side by side
const MAX_HOPS = 10; // redirects followed per row
const GIVE_UP_AFTER = 5; // requests in a row that the old site doesn't answer
const BUSY_LIMIT = 3; // 503 answers in a row from the old site
const SHOW = 40; // findings printed per section
const REDIRECTS = [301, 302, 303, 307, 308];
const LIVE_COLUMNS = ['Tested on', 'Code seen', 'Hops', 'Lands on'];
const VERDICTS = ['Fix', 'Look', 'OK', 'Not checked'];

class Stop extends Error {}

// ---------- Reading the CSV. Cells are only ever treated as text. ----------

function readText(path) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw new Stop(`Can't read ${path} (${error.code ?? 'unknown error'}).`);
  }
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    throw new Stop('This file is saved as UTF-16. Save it as "CSV UTF-8" and try again.');
  }
  try {
    // TextDecoder also drops a UTF-8 mark at the start of the file.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    console.log('Note: this file is not UTF-8, so it was read as Windows text. Accented letters may be wrong.\n');
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

// Returns one array of cells per spreadsheet row, blank rows included.
function parseCsv(text, separator) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let quoteRow = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && cell === '') {
      quoted = true;
      quoteRow = rows.length + 1;
    } else if (c === separator) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (quoted) throw new Stop(`Row ${quoteRow} opens a quote (") that is never closed, so the rows after it can't be read.`);
  if (cell !== '' || row.length) rows.push([...row, cell]);
  return rows;
}

// "Code (301 / 308 / 404 / 410)" counts as "Code"; "Code seen" does not.
function findColumn(header, name) {
  const wanted = name.toLowerCase();
  return header.findIndex((cell) => {
    const title = cell.trim().toLowerCase();
    return title === wanted || title.startsWith(`${wanted} (`);
  });
}

function loadMap(path) {
  const text = readText(path);
  for (const separator of [',', ';', '\t']) {
    // Look at the first line alone first, so the wrong separator can't trip over later rows.
    const [header = []] = parseCsv(text.split(/[\r\n]/, 1)[0].replaceAll('"', ''), separator);
    if (findColumn(header, 'Old URL') < 0 || findColumn(header, 'New URL') < 0) continue;
    const [titles, ...body] = parseCsv(text, separator);
    const at = Object.fromEntries(['Old URL', 'New URL', 'Code', 'Match'].map((name) => [name, findColumn(titles, name)]));
    const rows = [];
    body.forEach((cells, index) => {
      if (cells.every((cell) => cell.trim() === '')) return;
      const get = (name) => (cells[at[name]] ?? '').trim();
      const code = get('Code');
      const match = get('Match').toLowerCase();
      rows.push({
        number: index + 2, // the row number a spreadsheet shows
        cells,
        old: readUrl(get('Old URL')),
        new: readUrl(get('New URL')),
        code,
        saysRemoved: match === 'removed',
        removed: get('New URL') === '' && (/^(404|410)$/.test(code) || (code === '' && match === 'removed')),
        findings: [],
      });
    });
    if (!rows.length) throw new Stop('The map has column titles but no rows.');
    return { titles, rows, at, hasCode: at.Code >= 0 };
  }
  throw new Stop('Row 1 needs the column titles "Old URL" and "New URL". The template has them.');
}

// ---------- URLs ----------

// Hides the login in any address inside a text: https://name:secret@site becomes https://***@site.
// With a colon in the site part, as in https://name:12#secret@site, the login may run on past a / ? or #.
const LOGIN = /(https?:[\\/]*|[a-z][a-z0-9+.-]{0,30}:\/\/)(?:[^\\/?#]*@|[^\\/?#@]*:.*@)/gi;
// Works word by word and stops at the last @, so long text stays quick.
const hideLogin = (text) => text.replace(/\S+/g, (word) => {
  const end = word.lastIndexOf('@') + 1;
  return end ? word.slice(0, end).replace(LOGIN, '$1***@') + word.slice(end) : word;
});
// In a cell that isn't a valid address, there's no telling where a login ends, so everything up to the
// last @ goes. An @ in the path, as in site.com/@name, stays.
function hideAll(text) {
  const [scheme] = text.match(/^[a-z][a-z0-9+.-]*:[\\/]+/i) ?? [''];
  const end = text.lastIndexOf('@');
  const before = text.slice(scheme.length, end);
  const login = end >= scheme.length && (before.includes(':') || !/[\\/?#]/.test(before));
  return login ? `${scheme}***${text.slice(end)}` : hideLogin(text);
}

function readUrl(raw) {
  const url = parseUrl(raw);
  return { ...url, raw, text: url.problem ? hideAll(raw) : hideLogin(raw) };
}

function parseUrl(text) {
  if (text === '') return { blank: true };
  if (!/^https?:\/\/[^/]/i.test(text)) return { problem: 'It needs the full address, starting with https:// or http://.' };
  if (/[\s\\]/.test(text)) return { problem: 'It has a space, line break or backslash in it.' };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { problem: "It isn't a valid web address." };
  }
  if (url.username || url.password) {
    return { problem: 'It has a username or password in it. Take that out.' };
  }
  if (/^https?:\/\/[^/?#]*:\d*[/?#].*@/i.test(text)) {
    return { problem: 'It has a port number and an @, so part of it could be a login. If not, write the @ as %40.' };
  }
  if (!/[.:]/.test(url.hostname) && url.hostname !== 'localhost') {
    return { problem: "It isn't a full site name." };
  }
  return { url };
}

// One spelling per address: host in lower case, %c3 as %C3. Path case and the last slash still count.
const full = (url) => url.href.replace(/%[0-9a-f]{2}/gi, (code) => code.toUpperCase());
const key = (url) => full(url).split('#')[0];
const site = (url) => url.hostname.replace(/^www\./, '');
const isHome = (url) => url.search === '' && /^\/((home|homepage|index|default)(\.\w+)?)?\/?$/i.test(url.pathname);
const isSample = (url) => /(^|\.)example\.(com|net|org)$/.test(url.hostname);

// ---------- Checking the file ----------

const fix = (row, kind, text) => row.findings.push({ level: 'fix', kind, text });
const look = (row, kind, text) => row.findings.push({ level: 'look', kind, text });

function checkFile({ rows, hasCode }) {
  const whole = { findings: [] };
  const byOld = new Map();

  for (const row of rows) {
    if (row.old.blank) fix(row, 'blank-old', 'Old URL is blank.');
    else if (row.old.problem) fix(row, 'bad-url', `Old URL: ${row.old.problem}`);
    else {
      const first = byOld.get(key(row.old.url));
      if (!first) byOld.set(key(row.old.url), row);
      else checkDuplicate(row, first);
      if (row.old.url.hash) look(row, 'hash-in-old', 'Browsers never send the part after #, so a server redirect can\'t act on it.');
    }

    if (row.new.problem) fix(row, 'bad-url', `New URL: ${row.new.problem}`);
    if (row.new.blank && !row.removed) {
      fix(row, 'blank-new', 'New URL is blank. Add one, or set Code to 404 or 410 if the page is going on purpose.');
    }
    if (!row.new.blank && (row.saysRemoved || /^(404|410)$/.test(row.code))) {
      fix(row, 'mixed-message', 'The row has a New URL but is also marked as removed. Pick one.');
    } else if (!row.new.blank && hasCode) {
      if (row.code === '') look(row, 'no-code', 'Code is blank. Some hosts treat that as a temporary 302. Use 301 or 308.');
      else if (/^(302|303|307)$/.test(row.code)) look(row, 'temporary-code', `${row.code} is a temporary redirect. Use 301 or 308 for a page that moved for good.`);
      else if (!/^(301|308)$/.test(row.code)) fix(row, 'bad-code', `Code "${row.code}" isn't one of 301, 308, 404 or 410.`);
    }
  }

  const moved = rows.filter((row) => row.old.url && row.new.url);
  followInMap(moved, byOld);

  const toHome = moved.filter((row) => isHome(row.new.url) && !isHome(row.old.url));
  for (const row of toHome) look(row, 'to-homepage', 'Goes to the homepage. Use the closest matching page, or 404 or 410 if there is none.');
  if (toHome.length > 1 && toHome.length > moved.length / 2) {
    fix(whole, 'mostly-homepage', `${toHome.length} of ${moved.length} redirects go to the homepage. Search engines may treat those as missing pages.`);
  }
  return whole;
}

function checkDuplicate(row, first) {
  const where = `Already on row ${first.number}`;
  if (row.removed && first.removed) return look(row, 'duplicate', `${where}, also as removed. One of them can go.`);
  if (row.new.blank && first.new.blank) return fix(row, 'duplicate', `${where}, and New URL is blank on both. Keep one.`);
  const same = row.new.url && first.new.url ? full(row.new.url) === full(first.new.url) : row.new.raw === first.new.raw;
  if (same) return look(row, 'duplicate', `${where} with the same New URL. One of them can go.`);
  return fix(row, 'duplicate', `${where} with a different New URL. Keep one.`);
}

// Follows each New URL through the rest of the map. Every address is worked out once and
// remembered, so a long chain costs no more than a short one.
function followInMap(moved, byOld) {
  // For an address in the map: how many redirects follow it, and how that ends.
  const known = new Map();

  function workOut(start) {
    const path = [];
    const placeOf = new Map();
    let here = start;
    let end;
    for (;;) {
      if (known.has(here)) { end = known.get(here); break; }
      if (placeOf.has(here)) {
        const circle = path.splice(placeOf.get(here));
        for (const row of circle) known.set(key(row.old.url), { hops: circle.length, loop: true, inside: true });
        end = known.get(here);
        break;
      }
      const row = byOld.get(here);
      if (!row) { end = { hops: 0 }; break; }
      if (row.removed) { end = { hops: 0, removedOn: row.number }; break; }
      if (!row.new.url) { end = { hops: 0, unknown: true }; break; } // that row has its own finding
      placeOf.set(here, path.length);
      path.push(row);
      here = key(row.new.url);
    }
    for (const row of path.reverse()) {
      end = end.loop
        ? { hops: 0, loop: true }
        : { ...end, hops: end.hops + 1, finalText: end.finalText ?? row.new.text };
      known.set(key(row.old.url), end);
    }
    return end;
  }

  for (const row of moved) {
    const start = key(row.old.url);
    if (key(row.new.url) === start) {
      fix(row, 'self', "Old URL and New URL are the same address. If the page isn't moving, it doesn't need a row.");
      continue;
    }
    if (byOld.get(start) !== row) continue; // a duplicate: only the first row is followed
    const end = known.get(start) ?? workOut(start);
    if (end.inside) fix(row, 'loop', `Comes back to itself after ${end.hops} redirects, so the page never loads.`);
    else if (end.loop) fix(row, 'loop', 'Leads into a loop further along, so the page never loads.');
    else if (end.removedOn) fix(row, 'to-removed', `Goes to an address that row ${end.removedOn} removes.`);
    else if (!end.unknown && end.hops > 1) fix(row, 'chain', `Takes ${end.hops} redirects to arrive. Send it straight to ${end.finalText}`);
  }
}

// ---------- Checking the live site ----------

function request(url, method, timeout) {
  return new Promise((resolve) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const sent = client.request(target, {
      method,
      headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
      signal: AbortSignal.timeout(timeout),
    }, (answer) => {
      answer.on('error', () => {});
      if (method === 'HEAD') answer.resume();
      else answer.destroy(); // the status and headers are all we need
      resolve({ status: answer.statusCode, location: answer.headers.location });
    });
    sent.on('error', (error) => resolve({
      error: error.name === 'AbortError' ? `no answer within ${count(timeout / 1000, 'second')}` : `the request failed (${error.code ?? error.message})`,
      dropped: error.code === 'ECONNRESET',
    }));
    // A 101 answer switches the connection to something that isn't a web page.
    sent.on('upgrade', (answer, socket) => {
      socket.destroy();
      resolve({ status: answer.statusCode });
    });
    // Last resort, so no answer at all can leave a row waiting. Does nothing if one of the above came first.
    sent.on('close', () => resolve({ error: 'the connection closed without an answer' }));
    sent.end();
  });
}

function makeAsker({ delay, timeout }, oldSite) {
  const answers = new Map(); // each address is asked for once, however many rows lead to it
  const state = { stopped: '' };
  const leaveAlone = new Set(); // other sites that said 429
  let nextSlot = 0;
  let silent = 0;
  let busy = 0;

  async function send(url, method) {
    const now = Date.now();
    const slot = Math.max(now, nextSlot);
    nextSlot = slot + delay;
    await sleep(slot - now);
    if (state.stopped) return { stopped: true };
    return request(url, method, timeout);
  }

  async function ask(url) {
    const name = new URL(url).host;
    if (leaveAlone.has(name)) return { error: 'not requested, because this site already said it was getting too many requests (429)' };
    let answer = await send(url, 'HEAD');
    // Some servers mishandle HEAD, so an error is confirmed with GET. A busy server isn't asked twice.
    if (answer.dropped || (answer.status >= 400 && ![410, 429, 503].includes(answer.status))) answer = await send(url, 'GET');
    if (answer.stopped) return answer;

    // Only the old site can stop the run. Trouble on a page it redirects to is a finding on that row.
    if (site(new URL(url)) !== oldSite) {
      if (answer.status === 429) leaveAlone.add(name);
      return answer;
    }
    silent = answer.error ? silent + 1 : 0;
    busy = answer.status === 503 ? busy + 1 : 0;
    if (busy >= BUSY_LIMIT) state.stopped ||= `${name} said it was too busy (503) ${BUSY_LIMIT} times in a row`;
    if (silent >= GIVE_UP_AFTER) state.stopped ||= `${name} didn't answer ${GIVE_UP_AFTER} requests in a row`;
    if (answer.status === 429) {
      state.stopped ||= `${name} said it was getting too many requests (429)`;
      return { stopped: true };
    }
    return answer;
  }

  state.ask = (url) => {
    if (!answers.has(key(url))) answers.set(key(url), ask(key(url)));
    return answers.get(key(url));
  };
  return state;
}

// Follows one old URL, one redirect at a time.
async function trace(start, asker) {
  const result = { codes: [], hops: 0 };
  const seen = new Set();
  let here = new URL(key(start));
  for (;;) {
    seen.add(key(here));
    result.lands = here;
    const answer = await asker.ask(here);
    if (answer.stopped) return { stopped: true };
    if (answer.error) return { ...result, error: answer.error };
    result.codes.push(answer.status);
    if (!REDIRECTS.includes(answer.status) || !answer.location) return result;
    if (result.hops === MAX_HOPS) return { ...result, tooMany: true };
    let next;
    try {
      next = new URL(readLocation(answer.location), here);
    } catch {
      return { ...result, error: "it redirects to something that isn't a valid address" };
    }
    if (!/^https?:$/.test(next.protocol)) return { ...result, error: "it redirects to something that isn't a web page" };
    next.username = '';
    next.password = '';
    if (!next.hash) next.hash = here.hash;
    result.hops++;
    here = next;
    if (seen.has(key(here))) return { ...result, lands: here, loop: true };
  }
}

// Node reads headers as Latin-1. Most servers that send accents mean UTF-8.
function readLocation(value) {
  const text = Buffer.from(value, 'latin1').toString('utf8');
  return text.includes('\uFFFD') ? value : text;
}

function judge(row, seen) {
  const first = seen.codes[0];
  const last = seen.codes.at(-1);
  if (seen.error) return fix(row, 'live-no-answer', `At ${seen.lands.href}: ${seen.error}.`);
  if (seen.loop) return fix(row, 'live-loop', `Goes in circles: after ${count(seen.hops, 'redirect')} it is back at ${seen.lands.href}`);
  if (seen.tooMany) return fix(row, 'live-chain', `Still redirecting after ${MAX_HOPS} redirects.`);

  if (row.removed) {
    if (first !== 404 && first !== 410) fix(row, 'live-not-removed', `The map says removed, so 404 or 410 is right. It answered ${first}.`);
    return;
  }
  if (!row.new.url) return; // nothing to compare with; the file check already flagged it
  if (seen.hops === 0) {
    return fix(row, 'live-no-redirect', first === 200 ? 'The old page still loads. No redirect is in place.' : `No redirect. It answered ${first}${refusal(first)}.`);
  }
  const wantsTemporary = /^(302|303|307)$/.test(row.code);
  const isTemporary = first !== 301 && first !== 308;
  if (wantsTemporary !== isTemporary) {
    fix(row, 'live-code', `The first redirect is a ${first}, which is ${isTemporary ? 'temporary' : 'permanent'}. The map wants ${row.code || '301 or 308'}.`);
  }
  if (seen.hops > 1) fix(row, 'live-chain', `Takes ${seen.hops} redirects (${seen.codes.slice(0, -1).join(', ')}). One is right.`);
  if (key(seen.lands) !== key(row.new.url)) {
    const slash = key(seen.lands).replace(/\/$/, '') === key(row.new.url).replace(/\/$/, '');
    fix(row, 'live-wrong-page', `Lands on ${seen.lands.href}${slash ? ' (only the last slash differs)' : isHome(seen.lands) ? ' (the homepage)' : ''}. The map says ${row.new.text}`);
  } else if (full(seen.lands) !== full(row.new.url)) {
    look(row, 'live-hash', `The right page, but the part after # differs: it lands on ${seen.lands.href}`);
  }
  if (last !== 200) fix(row, 'live-landing-error', `The page it lands on answered ${last}${refusal(last)}, not 200.`);
}

const refusal = (status) => ([401, 403].includes(status) ? ' (the server may be refusing scripts; try it in a browser)' : '');

async function checkLive(rows, whole, options) {
  let queue = rows.filter((row) => row.old.url);
  const unreadable = rows.length - queue.length;
  for (const row of queue.filter((row) => isSample(row.old.url))) {
    fix(row, 'live-sample', 'example.com is a made-up address, so it was not requested. Delete the sample rows.');
  }
  queue = queue.filter((row) => !isSample(row.old.url));

  if (options.host) {
    const wanted = options.host.toLowerCase().replace(/^www\./, '');
    const before = queue.length;
    queue = queue.filter((row) => site(row.old.url) === wanted);
    if (!queue.length) throw new Stop(`No old URL in the map is on ${options.host}.`);
    if (queue.length < before) console.log(`Left out ${count(before - queue.length, 'row')} on other sites, as asked with --host.`);
  }
  const sites = [...new Set(queue.map((row) => site(row.old.url)))];
  if (sites.length > 1) {
    throw new Stop(`--live checks one site at a time, and the old URLs are on ${sites.length}: ${sites.slice(0, 5).join(', ')}${sites.length > 5 ? ', ...' : ''}\nPick one with --host. Nothing was requested.`);
  }
  if (unreadable) console.log(`Left out ${count(unreadable, 'row')} with no usable Old URL.`);
  if (!queue.length) {
    console.log('No old URL to request.\n');
    return;
  }

  const over = queue.length - options.max;
  if (over > 0) {
    queue = queue.slice(0, options.max);
    fix(whole, 'live-not-checked', `Only ${count(options.max, 'row')} requested, the most --max allows. ${over} more not checked.`);
  }

  console.log(`Requesting ${count(queue.length, 'old URL')} on ${sites[0]}, no faster than one request every ${options.delay} ms.\n`);
  const asker = makeAsker(options, sites[0]);
  let next = 0;
  let shown = 0;
  async function worker() {
    while (next < queue.length && !asker.stopped) {
      const row = queue[next++];
      row.seen = await trace(row.old.url, asker);
      if (!row.seen.stopped) judge(row, row.seen);
      while (shown < queue.length && queue[shown].seen) printSeen(queue[shown++]);
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, worker));

  const missed = queue.filter((row) => !row.seen || row.seen.stopped);
  if (missed.length) fix(whole, 'live-not-checked', `Stopped early: ${asker.stopped}. ${queue.length - missed.length} of ${count(queue.length, 'row')} checked, ${missed.length} not. Try again later, with a longer --delay.`);
  for (const row of missed) row.seen = undefined;
  console.log();
}

// ---------- Output ----------

const count = (number, word) => `${number} ${word}${number === 1 ? '' : 's'}`;
// Control characters in a cell could otherwise change what the terminal shows.
const plain = (text) => hideLogin(String(text)).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?');
const verdict = (row) => (row.findings.some((f) => f.level === 'fix') ? 'Fix' : row.findings.length ? 'Look' : 'OK');

function printSeen(row) {
  if (row.seen.stopped) return;
  const mark = row.findings.some((f) => f.kind.startsWith('live-') && f.level === 'fix') ? 'FIX' : 'OK ';
  console.log(plain(`  ${mark}  row ${row.number}: ${row.old.text}`));
  const codes = row.seen.codes.join(' > ') || 'no answer';
  console.log(plain(`       ${codes}, ${count(row.seen.hops, 'hop')}, ends at ${row.seen.lands.href}`));
}

function printFindings(title, level, rows, whole) {
  const all = [whole, ...rows].flatMap((row) => row.findings.filter((f) => f.level === level).map((f) => ({ ...f, row })));
  if (!all.length) return 0;
  console.log(`${title} (${all.length})`);
  for (const { row, kind, text } of all.slice(0, SHOW)) {
    const where = row === whole ? 'whole map' : `row ${row.number}`;
    console.log(plain(`  ${where}, ${kind}${row === whole ? '' : `: ${row.old.text || '(blank)'}`}`));
    console.log(plain(`      ${text}`));
  }
  if (all.length > SHOW) console.log(`  ...and ${all.length - SHOW} more. Use --report to get them all.`);
  console.log();
  return all.length;
}

// Spreadsheets can run a cell that starts with one of these, so it gets a ' in front.
function csvCell(value) {
  let text = hideLogin(String(value ?? ''));
  if (/^\s*[=+\-@]/.test(text) || /^[\t\r]/.test(text)) text = `'${text}`;
  return /[",;\t\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

// True for a file this script wrote earlier: its opening mark, its columns, and only its own words under Result.
function isReport(path) {
  const text = readFileSync(path, 'utf8');
  if (text === '') return true; // nothing to lose
  if (!text.startsWith('\uFEFF')) return false;
  let rows;
  try {
    rows = parseCsv(text.slice(1), ',');
  } catch {
    return false;
  }
  const [titles, ...body] = rows;
  if (['Old URL', 'New URL', 'Result', 'Findings'].some((name) => findColumn(titles, name) < 0)) return false;
  const result = findColumn(titles, 'Result');
  return body.every((cells) => ['', ...VERDICTS].includes(cells[result] ?? ''));
}

// Runs before any request, so a bad --report path can't waste a whole --live run.
function prepareReport(path) {
  const exists = existsSync(path);
  let mine;
  try {
    closeSync(openSync(path, exists ? 'r+' : 'wx'));
    if (!exists) unlinkSync(path); // only a test; the real one is written at the end
    mine = !exists || isReport(path);
  } catch (error) {
    throw new Stop(`Can't write ${path} (${error.code ?? 'unknown error'}). Check the folder exists and the file isn't open in another program. Nothing was requested.`);
  }
  if (!mine) throw new Stop(`${path} already exists and isn't a report from this script. Give --report another name. Nothing was requested.`);
  return exists ? 'w' : 'wx';
}

function writeReport(path, mode, map, live) {
  const titles = [...map.titles];
  const place = (name) => {
    const found = findColumn(titles, name);
    return found >= 0 ? found : titles.push(name) - 1;
  };
  const liveAt = live ? LIVE_COLUMNS.map(place) : [];
  const resultAt = place('Result');
  const findingsAt = place('Findings');
  const now = new Date();
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');

  const lines = [];
  for (const row of map.rows) {
    // Blank rows stay, so "row 7" is row 7 in the report too.
    while (lines.length + 2 < row.number) lines.push(titles.map(() => ''));
    const cells = Array.from({ length: Math.max(titles.length, row.cells.length) }, (_, i) => row.cells[i] ?? '');
    if (row.old.problem) cells[map.at['Old URL']] = row.old.text;
    if (row.new.problem) cells[map.at['New URL']] = row.new.text;
    if (live) {
      const seen = row.seen;
      const values = seen ? [today, seen.codes[0] ?? 'no answer', seen.hops, seen.lands.href] : ['', '', '', ''];
      liveAt.forEach((column, i) => { cells[column] = values[i]; });
    }
    cells[resultAt] = live && !row.seen && verdict(row) !== 'Fix' ? 'Not checked' : verdict(row);
    cells[findingsAt] = row.findings.map((f) => `${f.kind}: ${f.text}`).join(' | ');
    lines.push(cells);
  }
  // The mark at the start tells Excel the file is UTF-8.
  const text = `\uFEFF${[titles, ...lines].map((cells) => cells.map(csvCell).join(',')).join('\r\n')}\r\n`;
  try {
    writeFileSync(path, text, { flag: mode });
  } catch (error) {
    throw new Stop(`Can't write ${path} (${error.code ?? 'unknown error'}). Is it open in another program?`);
  }
  console.log(`Report written to ${path}`);
}

// ---------- Start ----------

function readNumber(value, name, low, high) {
  if (!/^\d+$/.test(value) || Number(value) < low || Number(value) > high) {
    throw new Stop(`--${name} needs a whole number from ${low} to ${high}.`);
  }
  return Number(value);
}

function readOptions() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        live: { type: 'boolean', default: false },
        report: { type: 'string' },
        host: { type: 'string' },
        max: { type: 'string', default: '500' },
        delay: { type: 'string', default: '250' },
        timeout: { type: 'string', default: '10' },
        help: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    throw new Stop(`${error.message}\n\n${HELP}`);
  }
  const { values, positionals } = parsed;
  if (values.help) return { help: true };
  if (positionals.length !== 1) throw new Stop(HELP);
  const path = positionals[0];
  if (values.report !== undefined) {
    if (!/\.csv$/i.test(values.report)) throw new Stop('The --report file name needs to end in .csv');
    if (existsSync(path) && existsSync(values.report) && realpathSync.native(path) === realpathSync.native(values.report)) {
      throw new Stop('--report would overwrite the map itself. Give it another name.');
    }
  }
  return {
    path,
    live: values.live,
    report: values.report,
    host: values.host,
    max: readNumber(values.max, 'max', 1, 5000),
    delay: readNumber(values.delay, 'delay', 100, 60000),
    timeout: readNumber(values.timeout, 'timeout', 1, 60) * 1000,
  };
}

async function main() {
  const options = readOptions();
  if (options.help) return console.log(HELP);

  const map = loadMap(options.path);
  const reportMode = options.report && prepareReport(options.report);
  const whole = checkFile(map);
  const removed = map.rows.filter((row) => row.removed).length;
  console.log(`${count(map.rows.length, 'row')} in ${options.path}, ${removed} marked as removed\n`);
  if (options.live) await checkLive(map.rows, whole, options);

  const toFix = printFindings('TO FIX', 'fix', map.rows, whole);
  const toLook = printFindings('WORTH A LOOK', 'look', map.rows, whole);
  if (options.report) writeReport(options.report, reportMode, map, options.live);
  console.log(`Result: ${toFix} to fix, ${toLook} worth a look.${options.live ? '' : ' The file only; nothing was requested.'}`);
  process.exitCode = toFix ? 1 : 0;
}

try {
  await main();
} catch (error) {
  if (!(error instanceof Stop)) throw error;
  console.error(error.message.split('\n').map(plain).join('\n'));
  process.exitCode = 1;
}
