// Run with: node --test
// Everything goes through the command line, the way a person would use it.
// --live only ever talks to a small server this file starts on 127.0.0.1.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, 'check-redirect-map.mjs');
const template = join(root, 'redirect-map-template.csv');
const folder = mkdtempSync(join(tmpdir(), 'redirect-map-'));
after(() => rmSync(folder, { recursive: true, force: true }));

const run = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [script, ...args], (error, stdout, stderr) => {
    resolve({ code: error ? error.code : 0, out: stdout, err: stderr });
  });
});

let files = 0;
function save(content) {
  const path = join(folder, `map-${++files}.csv`);
  writeFileSync(path, content);
  return path;
}
const map = (...rows) => save(`Old URL,New URL,Code,Match\n${rows.join('\n')}\n`);
const has = (result, row, kind) => assert.match(result.out, new RegExp(`row ${row}, ${kind}:`), result.out + result.err);
const hasNot = (result, kind) => assert.doesNotMatch(result.out, new RegExp(`, ${kind}\\b`), result.out);
const A = 'https://www.example.com';

describe('the file', () => {
  test('the template passes as it is, with its twelve columns', async () => {
    const titles = readFileSync(template, 'utf8').split(/\r?\n/)[0].split(',').map((title) => title.replace(/ \(.*/, ''));
    assert.deepEqual(titles, ['Old URL', 'New URL', 'Code', 'Match', 'Found in', 'Clicks', 'Status', 'Tested on', 'Code seen', 'Hops', 'Lands on', 'Notes']);
    const result = await run(template);
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /9 rows .* 1 marked as removed/);
    assert.match(result.out, /0 to fix, 0 worth a look/);
  });

  test('the README shows the real output for the sample', async () => {
    const sample = join(root, 'examples', 'sample-map.csv');
    const result = await run(sample);
    assert.equal(result.code, 1);
    const readme = readFileSync(join(root, 'README.md'), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(readme.includes(result.out.replace(sample, 'examples/sample-map.csv').trim()), 'the README is out of date');
  });

  test('duplicates: same target is a look, different target is a fix', async () => {
    const same = await run(map(`${A}/a,${A}/x,301,`, `https://WWW.example.com/a,${A}/x,301,`));
    has(same, 3, 'duplicate');
    assert.equal(same.code, 0);
    const different = await run(map(`${A}/a,${A}/x,301,`, `${A}/a,${A}/y,301,`));
    has(different, 3, 'duplicate');
    assert.equal(different.code, 1);
  });

  test('a last slash or a capital letter in the path makes a different address', async () => {
    const result = await run(map(`${A}/a,${A}/x,301,`, `${A}/a/,${A}/x,301,`, `${A}/A,${A}/x,301,`));
    assert.match(result.out, /0 to fix, 0 worth a look/);
  });

  test('self, loops and what leads into them', async () => {
    const result = await run(map(`${A}/self,${A}/self,301,`, `${A}/a,${A}/b,301,`, `${A}/b,${A}/a,301,`, `${A}/in,${A}/a,301,`));
    has(result, 2, 'self');
    has(result, 3, 'loop');
    has(result, 4, 'loop');
    has(result, 5, 'loop');
    assert.equal(result.code, 1);
  });

  test('chains name the final page, and a chain into a removed page is flagged', async () => {
    const result = await run(map(`${A}/a,${A}/b,301,`, `${A}/b,${A}/c,301,`, `${A}/c,${A}/end,301,`, `${A}/x,${A}/gone,301,`, `${A}/gone,,410,`));
    has(result, 2, 'chain');
    assert.match(result.out, /Takes 3 redirects to arrive. Send it straight to https:\/\/www\.example\.com\/end\n/);
    has(result, 3, 'chain');
    has(result, 5, 'to-removed');
  });

  test('blank and malformed URLs', async () => {
    const result = await run(map(
      `,${A}/x,301,`, `${A}/a,,301,`, `/b,${A}/x,301,`, `${A}/c,https://,301,`,
      `${A}/d d,${A}/x,301,`, `ftp://www.example.com/e,${A}/x,301,`, `${A}/f,https://example/x,301,`,
    ));
    has(result, 2, 'blank-old');
    has(result, 3, 'blank-new');
    for (const row of [4, 5, 6, 7, 8]) has(result, row, 'bad-url');
  });

  test('a login inside an address is flagged and not printed', async () => {
    const result = await run(map(`https://someone:hunter2@www.example.com/a,${A}/x,301,`));
    has(result, 2, 'bad-url');
    assert.doesNotMatch(result.out, /hunter2/);
  });

  test('codes, and rows that say two things', async () => {
    const result = await run(map(
      `${A}/a,${A}/x,,`, `${A}/b,${A}/x,302,`, `${A}/c,${A}/x,200,`, `${A}/d,${A}/x,410,`,
      `${A}/e,${A}/x,301,Removed`, `${A}/f,,,Removed`, `${A}/g,,404,`,
    ));
    has(result, 2, 'no-code');
    has(result, 3, 'temporary-code');
    has(result, 4, 'bad-code');
    has(result, 5, 'mixed-message');
    has(result, 6, 'mixed-message');
    assert.doesNotMatch(result.out, /row [78],/);
  });

  test('one row to the homepage is a look, most of the map is a fix', async () => {
    const one = await run(map(`${A}/home,${A}/,301,`, `${A}/a,${A}/,301,`, `${A}/b,${A}/x,301,`));
    has(one, 3, 'to-homepage');
    assert.doesNotMatch(one.out, /row 2,/);
    assert.equal(one.code, 0);
    const most = await run(map(`${A}/a,${A}/,301,`, `${A}/b,${A}/,301,`, `${A}/c,${A}/x,301,`));
    assert.match(most.out, /whole map, mostly-homepage/);
    assert.equal(most.code, 1);
    const long = await run(map(...Array.from({ length: 60 }, (_, i) => `${A}/${i},${A}/,200,`)));
    assert.match(long.out, /whole map, mostly-homepage/, 'the whole-map finding is never cut off');
    assert.match(long.out, /\.\.\.and 21 more/);
  });
});

describe('reading CSV', () => {
  test('UTF-8 mark, Windows line endings, quotes, commas, line breaks in a cell, blank rows', async () => {
    const path = save(`\uFEFF"Old URL","New URL",Notes\r\n"${A}/a,b",${A}/x,"one ""two"", three\r\nfour"\r\n\r\n,,\r\n${A}/c,${A}/c,\r\n`);
    const result = await run(path);
    assert.match(result.out, /^2 rows/);
    has(result, 5, 'self'); // the row number a spreadsheet would show
    assert.match(result.out, /1 to fix/);
  });

  test('semicolons and tabs work too, in any column order', async () => {
    for (const s of [';', '\t']) {
      const result = await run(save(`Notes${s}New URL${s}Old URL\nhi${s}${A}/x${s}${A}/a\n`));
      assert.equal(result.code, 0, result.err);
      assert.match(result.out, /^1 row in/);
    }
  });

  test('clear messages when the file cannot be used', async () => {
    const cases = [
      [join(folder, 'missing.csv'), /Can't read/],
      [save(''), /Row 1 needs the column titles/],
      [save('from,to\n/a,/b\n'), /Row 1 needs the column titles/],
      [save('Old URL,New URL\n'), /no rows/],
      [save(`Old URL,New URL\n"${A}/a,${A}/b\n`), /Row 2 opens a quote/],
      [save(Buffer.from('\uFEFFOld URL,New URL\n', 'utf16le')), /UTF-16/],
    ];
    for (const [path, message] of cases) {
      const result = await run(path);
      assert.match(result.err, message);
      assert.equal(result.code, 1);
    }
  });

  test('control characters in a cell never reach the terminal', async () => {
    const result = await run(map(`\u001b[2Jhttps,${A}/x,301,`));
    assert.doesNotMatch(result.out, /\u001b/);
  });
});

describe('the report', () => {
  test('keeps every column, adds the result, and defuses formulas', async () => {
    const path = save(`Old URL,New URL,Notes\n${A}/a,${A}/x,"=HYPERLINK(""https://example.com"")"\n${A}/b,${A}/b,+1\n${A}/c,${A}/x,-1\n${A}/d,${A}/x,@x\n${A}/e,${A}/x," =1"\n`);
    const report = join(folder, 'report.csv');
    const result = await run(path, '--report', report);
    assert.equal(result.code, 1);
    const lines = readFileSync(report, 'utf8').split('\r\n');
    assert.equal(lines[0], '\uFEFFOld URL,New URL,Notes,Result,Findings');
    assert.equal(lines[1], `${A}/a,${A}/x,"'=HYPERLINK(""https://example.com"")",OK,`);
    assert.match(lines[2], /,'\+1,Fix,"self: /);
    assert.match(lines[3], /,'-1,OK,$/);
    assert.match(lines[4], /,'@x,OK,$/);
    assert.match(lines[5], /,' =1,OK,$/);
    assert.equal((await run(report)).code, 1, 'a report can be checked again');
  });

  test('will not overwrite the map, or a file that is not a .csv', async () => {
    const path = map(`${A}/a,${A}/x,301,`);
    const original = readFileSync(path, 'utf8');
    assert.match((await run(path, '--report', path)).err, /overwrite the map/);
    assert.match((await run(path, '--report', script)).err, /end in \.csv/);
    assert.equal(readFileSync(path, 'utf8'), original);
  });
});

describe('--live', () => {
  let server;
  let base;
  let requests = [];
  const live = (path, ...more) => run(path, '--live', '--delay', '100', ...more);
  const asked = (path) => requests.filter((r) => r.url === path).map((r) => r.method).join(' ');

  before(async () => {
    const redirects = {
      '/moved': [301, '/new'], '/moved308': [308, '/new'], '/temp': [302, '/new'], '/two': [301, '/moved'],
      '/wrong': [301, '/other'], '/slash': [301, '/new/'], '/home-instead': [301, '/'], '/loop1': [301, '/loop2'], '/loop2': [301, '/loop1'],
      '/to-missing': [301, '/missing'], '/to-hash': [301, '/new#part'], '/to-mail': [301, 'mailto:x'], '/removed-moved': [301, '/new'],
      '/accent': [301, Buffer.from('/caf\u00e9', 'utf8').toString('latin1')],
    };
    server = http.createServer((request, response) => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, at: Date.now() });
      const send = (status, headers) => { response.writeHead(status, headers); response.end(); };
      const { url, method } = request;
      if (url === '/silent') return;
      if (url === '/busy') return send(429);
      if (url === '/forever' || url.startsWith('/forever/')) return send(301, { Location: `${url}/x` });
      if (url === '/no-head' && method === 'HEAD') return send(405);
      if (url === '/drops-head' && method === 'HEAD') return request.socket.destroy();
      if (url === '/no-head' || url === '/drops-head') return send(301, { Location: '/new' });
      if (redirects[url]) return send(redirects[url][0], { Location: redirects[url][1], 'Set-Cookie': 'a=b' });
      if (['/', '/new', '/new/', '/other', '/still-here', '/caf%C3%A9'].includes(url)) return send(200);
      if (url === '/gone') return send(410);
      return send(404);
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => { server.closeAllConnections(); server.close(); });
  beforeEach(() => { requests = []; });

  test('correct rows pass, and the report gets the four test columns', async () => {
    const path = save(`Old URL,New URL,Code,Tested on,Code seen,Hops,Lands on,Notes\n${base}/moved,${base}/new,301,,,,,n1\n${base}/moved308,${base}/new,301,,,,,n2\n${base}/gone,,410,,,,,n3\n${base}/missing,,404,,,,,n4\n${base}/accent,${base}/caf\u00e9,301,,,,,n5\n`);
    const report = join(folder, 'live.csv');
    const result = await live(path, '--report', report);
    assert.equal(result.code, 0, result.out + result.err);
    assert.match(result.out, /OK {3}row 2: .*\/moved\n +301 > 200, 1 hop, ends at .*\/new\n/);
    const lines = readFileSync(report, 'utf8').split('\r\n');
    assert.match(lines[1], /,301,\d{4}-\d\d-\d\d,301,1,http:\/\/127\.0\.0\.1:\d+\/new,n1,OK,$/);
    assert.match(lines[3], /,410,\d{4}-\d\d-\d\d,410,0,.*\/gone,n3,OK,$/);
  });

  test('each thing that can be wrong', async () => {
    const to = `${base}/new,301,`;
    const result = await live(map(
      `${base}/temp,${to}`, `${base}/two,${to}`, `${base}/wrong,${to}`, `${base}/slash,${to}`, `${base}/home-instead,${to}`,
      `${base}/loop1,${to}`, `${base}/to-missing,${base}/missing,301,`, `${base}/still-here,${to}`, `${base}/nothing,${to}`,
      `${base}/removed-moved,,410,`, `${base}/to-hash,${to}`, `${base}/to-mail,${to}`, `${base}/forever,${to}`,
    ));
    has(result, 2, 'live-code');
    has(result, 3, 'live-chain');
    has(result, 4, 'live-wrong-page');
    has(result, 5, 'live-wrong-page');
    assert.match(result.out, /only the last slash differs/);
    assert.match(result.out, /\(the homepage\)/);
    has(result, 7, 'live-loop');
    has(result, 8, 'live-landing-error');
    has(result, 9, 'live-no-redirect');
    has(result, 10, 'live-no-redirect');
    has(result, 11, 'live-not-removed');
    has(result, 12, 'live-hash');
    has(result, 13, 'live-no-answer');
    has(result, 14, 'live-chain');
    assert.ok(requests.filter((r) => r.url.startsWith('/forever')).length <= 11);
    assert.equal(result.code, 1);
  });

  test('is polite: HEAD first, GET only if needed, a gap, no repeats, plain headers', async () => {
    const to = `${base}/new,301,`;
    const result = await live(map(`${base}/moved,${to}`, `${base}/moved308,${to}`, `${base}/no-head,${to}`, `${base}/drops-head,${to}`));
    assert.equal(result.code, 0, result.out);
    assert.equal(asked('/moved'), 'HEAD');
    assert.equal(asked('/no-head'), 'HEAD GET');
    assert.equal(asked('/drops-head'), 'HEAD GET');
    assert.equal(asked('/new'), 'HEAD');
    const span = requests.at(-1).at - requests[0].at;
    assert.ok(span >= (requests.length - 1) * 100 - 60, `${requests.length} requests in ${span} ms`);
    for (const { headers } of requests) {
      assert.deepEqual(Object.keys(headers).sort(), ['accept', 'connection', 'host', 'user-agent']);
      assert.equal(headers['user-agent'], 'redirect-map-script/1.0');
    }
  });

  test('stops when the server says 429, and does not call it a pass', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => `${base}/gone?${i},,410,`);
    const result = await live(map(`${base}/busy,${base}/new,301,`, ...rows));
    assert.match(result.out, /live-not-checked\n +Stopped early: .*429/);
    assert.ok(requests.length <= 3, `${requests.length} requests`);
    assert.equal(result.code, 1);
  });

  test('reports a timeout', async () => {
    const result = await live(map(`${base}/silent,${base}/new,301,`), '--timeout', '1');
    has(result, 2, 'live-no-answer');
    assert.match(result.out, /no answer within 1 second\./);
  });

  test('gives up when nothing answers', async () => {
    const closed = http.createServer();
    await new Promise((resolve) => { closed.listen(0, '127.0.0.1', resolve); });
    const dead = `http://127.0.0.1:${closed.address().port}`;
    await new Promise((resolve) => { closed.close(resolve); });
    const result = await live(map(...Array.from({ length: 12 }, (_, i) => `${dead}/${i},${dead}/x${i},301,`)));
    assert.match(result.out, /Stopped early: 5 requests in a row got no answer/);
    assert.equal(result.code, 1);
  });

  test('--max caps the rows, and the rest are not called a pass', async () => {
    const result = await live(map(`${base}/moved,${base}/new,301,`, `${base}/moved308,${base}/new,301,`), '--max', '1');
    assert.equal(asked('/moved308'), '');
    assert.match(result.out, /Only 1 row requested/);
    assert.equal(result.code, 1);
  });

  test('one site at a time, picked with --host', async () => {
    const path = map(`${base}/moved,${base}/new,301,`, `http://localhost:1/a,${base}/new,301,`);
    const refused = await live(path);
    assert.match(refused.err, /one site at a time/);
    assert.equal(refused.code, 1);
    assert.equal(requests.length, 0);
    const picked = await live(path, '--host', '127.0.0.1');
    assert.equal(picked.code, 0, picked.out);
    assert.match(picked.out, /Left out 1 row on other sites/);
  });

  test('sample rows are never requested', async () => {
    const result = await live(template);
    has(result, 2, 'live-sample');
    assert.match(result.out, /No old URL to request/);
    assert.equal(result.code, 1);
  });

  test('without --live nothing is requested', async () => {
    await run(map(`${base}/moved,${base}/new,301,`));
    assert.equal(requests.length, 0);
  });
});

test('bad options are refused, and --help works', async () => {
  for (const args of [[], [template, 'extra'], [template, '--nope'], [template, '--live', '--delay', '5'], [template, '--live', '--max', '99999']]) {
    const result = await run(...args);
    assert.equal(result.code, 1);
    assert.ok(result.err);
  }
  assert.equal((await run('--help')).code, 0);
});
