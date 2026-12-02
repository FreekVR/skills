'use strict';
// Run with: node --test skills/guided-pr-review/tests/*.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseDiff, mergeHunks, checkFlows, checkGenerated, checkSince, checkComments, parseWatchArgs, detectGenerated } = require('../scripts/review-data.js');
const { execFileSync, spawnSync, spawn } = require('child_process');
const { reviewDir, writeSession, listReviews, removeReview, watchEvents, watchReview, stackStatus, setWaiting, readWaiting, agentStatus, readPreparing, setPreparing } = require('../scripts/reviews.js');

const DIFF = `diff --git a/src/cache.ts b/src/cache.ts
index 1111111..2222222 100644
--- a/src/cache.ts
+++ b/src/cache.ts
@@ -1,3 +1,3 @@ export class Cache {
-const TTL = 60;
+const TTL = 60 * 1000;
 const MAX = 10;
@@ -20 +20,2 @@ function evict() {
+  log('evicted');
   return;
diff --git a/docs/logo.png b/docs/logo.png
new file mode 100644
index 0000000..3333333
Binary files /dev/null and b/docs/logo.png differ
diff --git a/src/old.ts b/src/new.ts
similarity index 100%
rename from src/old.ts
rename to src/new.ts
`;

test('parseDiff returns one entry per hunk with line ranges', () => {
  const hunks = parseDiff(DIFF);
  const cache = hunks.filter((hunk) => hunk.file === 'src/cache.ts');
  assert.strictEqual(cache.length, 2);
  assert.deepStrictEqual(
    [cache[0].oldStart, cache[0].oldLines, cache[0].newStart, cache[0].newLines],
    [1, 3, 1, 3],
  );
  assert.deepStrictEqual([cache[1].oldLines, cache[1].newLines], [1, 2]);
  assert.strictEqual(cache[0].context, 'export class Cache {');
  assert.deepStrictEqual(cache[1].lines, ["+  log('evicted');", '   return;']);
});

// `name` is the path as Git writes it in the --- and +++ lines.
const pathDiff = (header, name) => `${header}
--- ${name.replace(/^/, 'a/')}
+++ ${name.replace(/^/, 'b/')}
@@ -1 +1 @@
-a
+b
`;

test('parseDiff reads a path with a space', () => {
  const [hunk] = parseDiff(pathDiff('diff --git a/my docs/read me.md b/my docs/read me.md', 'my docs/read me.md'));
  assert.strictEqual(hunk.file, 'my docs/read me.md');
  assert.strictEqual(hunk.oldFile, 'my docs/read me.md');
});

test('parseDiff reads a path with a double quote, which Git writes quoted', () => {
  const [hunk] = parseDiff(pathDiff('diff --git "a/x \\"y\\".txt" "b/x \\"y\\".txt"', 'x "y".txt'));
  assert.strictEqual(hunk.file, 'x "y".txt');
  assert.strictEqual(hunk.oldFile, 'x "y".txt');
});

test('parseDiff reads a rename with a space and keeps the old path', () => {
  const [hunk] = parseDiff('diff --git a/old name.txt b/new name.txt\nsimilarity index 100%\nrename from old name.txt\nrename to new name.txt\n');
  assert.strictEqual(hunk.status, 'renamed');
  assert.strictEqual(hunk.file, 'new name.txt');
  assert.strictEqual(hunk.oldFile, 'old name.txt');
});

test('parseDiff maps each file block to its own path', () => {
  const diff = pathDiff('diff --git a/a b.txt b/a b.txt', 'a b.txt') + pathDiff('diff --git a/c.txt b/c.txt', 'c.txt');
  assert.deepStrictEqual(parseDiff(diff).map((hunk) => hunk.file), ['a b.txt', 'c.txt']);
});

test('parseDiff gives the old path and the status of each file in a diff with an add, a rename and a delete', () => {
  const diff = [
    'diff --git a/add.txt b/add.txt', 'new file mode 100644', '--- /dev/null', '+++ b/add.txt', '@@ -0,0 +1 @@', '+x',
    'diff --git a/old name.txt b/new name.txt', 'similarity index 100%', 'rename from old name.txt', 'rename to new name.txt',
    'diff --git a/del.txt b/del.txt', 'deleted file mode 100644', '--- a/del.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
    '',
  ].join('\n');
  assert.deepStrictEqual(
    parseDiff(diff).map((hunk) => [hunk.file, hunk.oldFile, hunk.status]),
    [['add.txt', 'add.txt', 'added'], ['new name.txt', 'old name.txt', 'renamed'], ['del.txt', 'del.txt', 'removed']],
  );
});

test('parseDiff keeps a quoted header as the file name when git is missing, and does not throw', () => {
  const header = 'diff --git "a/x \\"y\\".txt" "b/x \\"y\\".txt"';
  const script = `const { parseDiff } = require(${JSON.stringify(path.join(__dirname, '../scripts/review-data.js'))});
    console.log(JSON.stringify(parseDiff(${JSON.stringify(pathDiff(header, 'x "y".txt'))}).map((h) => h.file)));`;
  const result = spawnSync(process.execPath, ['-e', script], { env: { PATH: '' }, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(JSON.parse(result.stdout).length, 1);
  assert.match(result.stderr, /warning: git could not list the diff paths/);
});

test('parseDiff falls back to the diff headers, with a warning, when git is missing', () => {
  const script = `const { parseDiff } = require(${JSON.stringify(path.join(__dirname, '../scripts/review-data.js'))});
    console.log(JSON.stringify(parseDiff(${JSON.stringify(pathDiff('diff --git a/src/a.txt b/src/a.txt', 'src/a.txt'))}).map((h) => h.file)));`;
  const result = spawnSync(process.execPath, ['-e', script], { env: { PATH: '' }, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(JSON.parse(result.stdout), ['src/a.txt']);
  assert.match(result.stderr, /warning: git could not list the diff paths/);
});

test('parseDiff joins the hunks of a file passed as whole into one hunk, with a header line at each gap', () => {
  const hunks = parseDiff(DIFF, new Set(['src/cache.ts']));
  const cache = hunks.filter((hunk) => hunk.file === 'src/cache.ts');
  assert.strictEqual(cache.length, 1);
  assert.deepStrictEqual(
    [cache[0].oldStart, cache[0].oldLines, cache[0].newStart, cache[0].newLines],
    [1, 20, 1, 21],
  );
  assert.deepStrictEqual(cache[0].lines, [
    '-const TTL = 60;', '+const TTL = 60 * 1000;', ' const MAX = 10;',
    '@@ -20 +20,2 @@ function evict() {', "+  log('evicted');", '   return;',
  ]);
  assert.strictEqual(hunks.filter((hunk) => hunk.file !== 'src/cache.ts').length, 2);
});

test('parseDiff keeps changes without hunks: binary files and pure renames', () => {
  const hunks = parseDiff(DIFF);
  const logo = hunks.find((hunk) => hunk.file === 'docs/logo.png');
  const rename = hunks.find((hunk) => hunk.file === 'src/new.ts');
  assert.strictEqual(logo.status, 'added');
  assert.strictEqual(logo.binary, true);
  assert.strictEqual(rename.status, 'renamed');
  assert.strictEqual(rename.oldFile, 'src/old.ts');
});

test('hunk IDs survive a line shift but change with the content', () => {
  const original = parseDiff(DIFF)[0].id;
  const shifted = parseDiff(DIFF.replace('@@ -1,3 +1,3 @@', '@@ -5,3 +5,3 @@'))[0].id;
  const edited = parseDiff(DIFF.replace('60 * 1000', '60_000'))[0].id;
  assert.strictEqual(shifted, original);
  assert.notStrictEqual(edited, original);
});

test('identical hunks in one file get distinct IDs', () => {
  const hunk = '@@ -1 +1 @@\n-a\n+b\n';
  const diff = `diff --git a/x b/x\n--- a/x\n+++ b/x\n${hunk}${hunk.replace('-1 +1', '-9 +9')}`;
  const [first, second] = parseDiff(diff);
  assert.notStrictEqual(first.id, second.id);
});

test('checkFlows reports hunks that are not placed and IDs that are not hunks', () => {
  const review = {
    hunks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    flows: [{ id: 'cache', steps: [{ hunkId: 'a', why: 'Start here.' }, { hunkId: 'z', why: '' }] }],
    notInAnyFlow: ['b'],
  };
  assert.deepStrictEqual(checkFlows(review), { missing: ['c'], unknown: ['z'], withoutWhy: ['cache:z'], stack: [], criteria: [], fixes: [] });
});

test('checkFlows passes when every hunk is placed, also in several flows', () => {
  const review = {
    hunks: [{ id: 'a' }, { id: 'b' }],
    flows: [
      { id: 'read', steps: [{ hunkId: 'a', why: 'Data enters.' }, { hunkId: 'b', why: 'Data is shown.' }] },
      { id: 'write', steps: [{ hunkId: 'a', why: 'Data is saved.' }] },
    ],
  };
  assert.deepStrictEqual(checkFlows(review), { missing: [], unknown: [], withoutWhy: [], stack: [], criteria: [], fixes: [] });
});

test('check rejects a resolved comment and a posted own comment without the AI take on whether it is fixed', () => {
  const fix = { verdict: 'fixed', note: 'Line 3 changed.' };
  const review = {
    hunks: [], flows: [],
    reviewComments: [
      { id: 'c1', resolved: true },
      { id: 'c2', resolved: true, fix },
      { id: 'c3', resolved: false },
    ],
    ownRemarks: [
      { id: 'gh-1', state: 'posted', resolved: true, resolvedBy: 'me' },
      { id: 'gh-2', state: 'posted', resolved: false },
      { id: 'gh-3', state: 'posted', resolved: true, fix },
      { id: 'gh-4', state: 'pending' },
    ],
  };
  assert.deepStrictEqual(checkFlows(review).fixes, [
    'comment c1 is resolved but has no fix',
    'own comment gh-1 is posted but has no fix',
    'own comment gh-2 is posted but has no fix',
  ]);
});

test('check rejects a comment without a line, and one whose hunkId is not the hunk that holds its line', () => {
  const review = {
    hunks: [
      { id: 'h1', file: 'src/a.ts', oldStart: 10, oldLines: 3, newStart: 12, newLines: 4 },
      { id: 'h2', file: 'src/b.ts', oldStart: 1, oldLines: 0, newStart: 1, newLines: 5 },
    ],
    reviewComments: [
      { id: 'c1', path: 'src/a.ts', line: 11, side: 'LEFT', hunkId: null },
      { id: 'c2', path: 'src/a.ts', line: 30, side: 'RIGHT', hunkId: null },
      { id: 'c3', path: 'src/a.ts', line: null, side: 'RIGHT', hunkId: null, outdated: true },
      { id: 'c4', path: 'src/a.ts', line: null, side: null, hunkId: null, subjectType: 'FILE' },
      { id: 'c5', path: 'src/a.ts', line: null, side: null, hunkId: null, subjectType: 'file' },
    ],
    ownRemarks: [
      { id: 'gh-1', state: 'pending', path: 'src/b.ts', line: null, side: 'RIGHT', hunkId: null },
      { id: 'gh-2', state: 'posted', path: 'src/a.ts', line: 15, side: 'RIGHT', hunkId: null },
      { id: 'gh-3', state: 'posted', path: 'src/b.ts', line: 3, side: 'RIGHT', hunkId: 'h2' },
      { id: 'gh-4', state: 'posted', path: 'src/a.ts', line: 16, side: 'RIGHT', hunkId: null },
      { id: 'gh-5', state: 'posted', path: 'src/a.ts', line: 13, side: 'RIGHT', hunkId: 'h2' },
    ],
  };
  assert.deepStrictEqual(checkComments(review), [
    'comment: comment c1 is in hunk h1, but its hunkId is null',
    'comment: own comment gh-1 has no line',
    'comment: own comment gh-2 is in hunk h1, but its hunkId is null',
    'comment: own comment gh-5 is in hunk h1, but its hunkId is h2',
  ]);
});

test('check rejects a finding in a stack without its stack verdict, and a fixed or worse verdict that names no PR', () => {
  const pr = (number) => ({ number, title: `PR ${number}`, url: '', state: 'open', draft: false, head: 'h', base: 'b' });
  const finding = (id, stack) => ({ id, hunkId: null, severity: 'minor', title: 't', body: 'b', rule: 'r', ...(stack && { stack }) });
  const review = {
    pr: { number: 15 }, hunks: [], flows: [], stack: { prs: [pr(15), pr(16)] },
    findings: [
      finding('f1'),
      finding('f2', { verdict: 'untouched', prs: [16], note: '' }),
      finding('f3', { verdict: 'fixed', prs: [16], note: 'PR 16 sets the TTL.' }),
      finding('f4', { verdict: 'fixed', pr: 16, prs: [16], note: 'PR 16 sets the TTL.' }),
      finding('f5', { verdict: 'gone', prs: [16] }),
    ],
  };
  assert.deepStrictEqual(checkFlows(review).stack, [
    'finding f1 has no stack verdict',
    'finding f3 is fixed in the stack but names no pr',
    'finding f5 has the unknown stack verdict gone',
  ]);
  assert.deepStrictEqual(checkFlows({ ...review, stack: undefined }).stack, []);
});

test('check rejects a stack field that a single PR should not have', () => {
  const pr = (number) => ({ number, title: `PR ${number}`, url: '', state: 'open', draft: false, head: 'h', base: 'b' });
  const base = { pr: { number: 15 }, hunks: [], flows: [] };
  const one = checkFlows({ ...base, stack: { prs: [pr(15)] } }).stack;
  const empty = checkFlows({ ...base, stack: { prs: [pr(15), pr(16)], coverage: [], outsideTickets: [] } }).stack;
  const foreign = checkFlows({ ...base, stack: { prs: [pr(16), pr(17)] } }).stack;
  assert.ok(one.length === 1 && one[0].includes('fewer than 2'));
  assert.strictEqual(empty.length, 2);
  assert.ok(foreign.length === 1 && foreign[0].includes('15'));
  assert.deepStrictEqual(checkFlows({ ...base, stack: { prs: [pr(15), pr(16)] } }).stack, []);
  assert.deepStrictEqual(checkFlows(base).stack, []);
  assert.deepStrictEqual(checkFlows({ ...base, stack: { number: 1 } }).stack, ['stack has fewer than 2 PRs, leave the stack field out']);
});

test('reviewDir uses XDG_STATE_HOME with one folder per repository and PR', (t) => {
  const previous = process.env.XDG_STATE_HOME;
  t.after(() => { if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous; });
  process.env.XDG_STATE_HOME = '/state';
  assert.strictEqual(reviewDir('acme/widget', 17), path.join('/state', 'guided-pr-review', 'acme', 'widget', '17'));
});

test('reviewDir rejects input that is not <owner>/<repo> and a PR number', () => {
  assert.throws(() => reviewDir('widget', 17));
  assert.throws(() => reviewDir('acme/widget', 'abc'));
});

test('mergeHunks keeps explanations of unchanged hunks only', () => {
  const previous = [{ id: 'a', lines: [], explanation: 'old a', explanationMore: 'more a' }, { id: 'gone', lines: ['+gone'], explanation: 'x' }];
  const merged = mergeHunks([{ id: 'a', lines: [] }, { id: 'b', lines: [] }], previous);
  assert.deepStrictEqual(merged, [
    { id: 'a', lines: [], explanation: 'old a', explanationMore: 'more a' },
    { id: 'b', lines: [] },
  ]);
});

test('writeSession records the agent session, the directory it runs from and the worktree', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-'));
  const before = process.env.CLAUDE_CODE_SESSION_ID;
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = before; });
  process.env.CLAUDE_CODE_SESSION_ID = 'abc-123';
  writeSession(dir, '/clones/shop-pr-7');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')), { sessionId: 'abc-123', cwd: process.cwd(), worktree: '/clones/shop-pr-7', watcherPid: null });
  delete process.env.CLAUDE_CODE_SESSION_ID;
  assert.deepStrictEqual(writeSession(dir, null, 42), { sessionId: null, cwd: process.cwd(), worktree: null, watcherPid: 42 });
});

test('listReviews lists each review directory with a review.json and whether an agent watches it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-root-'));
  const write = (dir, file, content) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, file), JSON.stringify(content));
  };
  write('acme/shop/7', 'review.json', { pr: { title: 'Add a cache' }, remote: { state: 'merged' } });
  write('acme/shop/7', 'session.json', { sessionId: 's1', cwd: '/work', worktree: null, watcherPid: process.pid });
  write('acme/shop/8', 'review.json', { pr: { title: 'Fix the cache' } });
  write('acme/shop/8', 'session.json', { sessionId: null, cwd: '/work', worktree: '/clones/shop-pr-8' });
  write('acme/shop/9', 'reviewer.json', {});
  write('acme/api/1', 'review.json', { pr: { title: 'Old review' } });
  assert.deepStrictEqual(listReviews(root).map(({ dir, lastActivity, ...review }) => review), [
    { owner: 'acme', repo: 'api', number: 1, title: 'Old review', state: 'open', session: null, agentConnected: false },
    { owner: 'acme', repo: 'shop', number: 7, title: 'Add a cache', state: 'merged', session: { sessionId: 's1', cwd: '/work', worktree: null, watcherPid: process.pid }, agentConnected: true },
    { owner: 'acme', repo: 'shop', number: 8, title: 'Fix the cache', state: 'open', session: { sessionId: null, cwd: '/work', worktree: '/clones/shop-pr-8' }, agentConnected: false },
  ]);
});

test('listReviews leaves out a review whose review.json is broken, and reads a broken session.json as missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-root-'));
  const write = (dir, file, content) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, file), content);
  };
  write('acme/shop/7', 'review.json', '{"pr":');
  write('acme/shop/8', 'review.json', JSON.stringify({ pr: { title: 'Fix the cache' } }));
  write('acme/shop/8', 'session.json', '{"sessionId":');
  assert.deepStrictEqual(listReviews(root).map(({ dir, lastActivity, ...review }) => review), [
    { owner: 'acme', repo: 'shop', number: 8, title: 'Fix the cache', state: 'open', session: null, agentConnected: false },
  ]);
});

test('listReviews gives each review the time of its last activity: the newest change of review.json, reviewer.json or events.jsonl', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-root-'));
  const dir = path.join(root, 'acme/shop/7');
  fs.mkdirSync(dir, { recursive: true });
  const at = (file, iso) => {
    fs.writeFileSync(path.join(dir, file), '{}');
    fs.utimesSync(path.join(dir, file), new Date(iso), new Date(iso));
  };
  at('review.json', '2026-10-01T10:00:00Z');
  at('reviewer.json', '2026-10-03T10:00:00Z');
  at('events.jsonl', '2026-10-02T10:00:00Z');
  at('session.json', '2026-10-09T10:00:00Z');
  assert.strictEqual(listReviews(root)[0].lastActivity, '2026-10-03T10:00:00.000Z');
});

// A review directory with a big PR's worktree in a fresh repository.
function reviewWithWorktree() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-rm-'));
  const clone = path.join(base, 'clone');
  const git = (...args) => execFileSync('git', args, { cwd: clone, stdio: 'pipe' });
  fs.mkdirSync(clone);
  git('init', '-q');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'a');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'a');
  const worktree = path.join(base, 'pr-7');
  git('worktree', 'add', '-q', '--detach', worktree);
  const dir = path.join(base, 'state/acme/shop/7');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify({ pr: { localPath: worktree } }));
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ sessionId: null, cwd: base, worktree }));
  return { base, clone, worktree, dir, git };
}

test('removeReview deletes the review directory and removes its worktree through git', () => {
  const { clone, worktree, dir, git } = reviewWithWorktree();
  removeReview(dir);
  assert.strictEqual(fs.existsSync(dir), false);
  assert.strictEqual(fs.existsSync(worktree), false);
  assert.doesNotMatch(String(git('worktree', 'list')), /pr-7/);
  assert.strictEqual(fs.existsSync(clone), true);
});

test('removeReview keeps the review directory when git refuses to remove the worktree, and says why', () => {
  const { worktree, dir } = reviewWithWorktree();
  fs.writeFileSync(path.join(worktree, 'a.txt'), 'changed');
  assert.throws(() => removeReview(dir), /modified or untracked files/);
  assert.strictEqual(fs.existsSync(dir), true);
  assert.strictEqual(fs.existsSync(worktree), true);
});

test('removeReview leaves a main clone alone and deletes only the review directory', () => {
  const { clone, dir } = reviewWithWorktree();
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ sessionId: null, cwd: clone, worktree: null }));
  fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify({ pr: { localPath: clone } }));
  removeReview(dir);
  assert.strictEqual(fs.existsSync(dir), false);
  assert.strictEqual(fs.existsSync(path.join(clone, 'a.txt')), true);
});

test('removeReview refuses while an agent watches the review', () => {
  const { dir } = reviewWithWorktree();
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ sessionId: 's1', cwd: '/work', worktree: null, watcherPid: process.pid }));
  assert.throws(() => removeReview(dir), /agent/);
  assert.strictEqual(fs.existsSync(dir), true);
});

test('watchEvents passes on each line added after the watch started, also a line written in two parts', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-')), 'events.jsonl');
  fs.writeFileSync(file, '{"old":true}\n');
  const lines = [];
  const stop = watchEvents(file, (line) => lines.push(line), 20);
  t.after(stop);
  fs.appendFileSync(file, '{"type":"ask"}\n{"type":');
  await new Promise((resolve) => setTimeout(resolve, 80));
  fs.appendFileSync(file, '"check"}\n');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepStrictEqual(lines, ['{"type":"ask"}', '{"type":"check"}']);
});

function idleDir(t, session) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (session) fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(session));
  return dir;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lastEventAtOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).lastEventAt;

// A limit of 0.01 minutes is 600 ms; each step waits at least 300 ms.
const LIMIT = 0.01;

test('watchReview calls onIdle when no event came for the idle limit, and sets lastEventAt at the start', async (t) => {
  const dir = idleDir(t, { watcherPid: 1 });
  let idle = 0;
  t.after(watchReview(dir, () => {}, 20, { idleMinutes: LIMIT, onIdle: () => idle++ }));
  assert.ok(lastEventAtOf(dir));
  await sleep(300);
  assert.strictEqual(idle, 0);
  await sleep(600);
  assert.strictEqual(idle, 1);
});

test('watchReview does not reset the idle timer on a check event', async (t) => {
  const dir = idleDir(t, { watcherPid: 1 });
  let idle = 0;
  t.after(watchReview(dir, () => {}, 20, { idleMinutes: LIMIT, onIdle: () => idle++ }));
  const started = lastEventAtOf(dir);
  await sleep(300);
  fs.appendFileSync(path.join(dir, 'events.jsonl'), '{"type":"check"}\n');
  await sleep(600);
  assert.strictEqual(lastEventAtOf(dir), started);
  assert.strictEqual(idle, 1);
});

test('watchReview resets the idle timer on another event', async (t) => {
  const dir = idleDir(t, { watcherPid: 1 });
  let idle = 0;
  t.after(watchReview(dir, () => {}, 20, { idleMinutes: LIMIT, onIdle: () => idle++ }));
  const started = lastEventAtOf(dir);
  await sleep(400);
  fs.appendFileSync(path.join(dir, 'events.jsonl'), '{"type":"ask"}\n');
  await sleep(400);
  assert.notStrictEqual(lastEventAtOf(dir), started);
  assert.strictEqual(idle, 0);
});

test('watchReview resets the idle timer when the reviewer changes reviewer.json', async (t) => {
  const dir = idleDir(t, { watcherPid: 1 });
  let idle = 0;
  t.after(watchReview(dir, () => {}, 20, { idleMinutes: LIMIT, onIdle: () => idle++ }));
  const started = lastEventAtOf(dir);
  await sleep(400);
  fs.writeFileSync(path.join(dir, 'reviewer.json'), '{"seen":["h1"]}');
  await sleep(400);
  assert.notStrictEqual(lastEventAtOf(dir), started);
  assert.strictEqual(idle, 0);
  await sleep(600);
  assert.strictEqual(idle, 1);
});

test('watchReview saves the time of a reviewer.json change once, not on every tick', async (t) => {
  const dir = idleDir(t, { watcherPid: 1 });
  t.after(watchReview(dir, () => {}, 20, { idleMinutes: LIMIT }));
  await sleep(50);
  fs.writeFileSync(path.join(dir, 'reviewer.json'), '{"seen":["h1"]}');
  await sleep(100);
  const saved = fs.statSync(path.join(dir, 'session.json')).mtimeMs;
  await sleep(200);
  assert.strictEqual(fs.statSync(path.join(dir, 'session.json')).mtimeMs, saved);
});

test('watchReview with restart is not idle when reviewer.json changed after lastEventAt', (t) => {
  const dir = idleDir(t, { watcherPid: null, lastEventAt: new Date(Date.now() - 31 * 60000).toISOString(), eventsOffset: 0 });
  fs.writeFileSync(path.join(dir, 'reviewer.json'), '{"seen":["h1"]}');
  let idle = 0;
  t.after(watchReview(dir, () => {}, 20, { restart: true, onIdle: () => idle++ }));
  assert.strictEqual(idle, 0);
});

test('watchReview with restart prints the events written while no watch ran, and is not idle then', async (t) => {
  const old = new Date(Date.now() - 5 * 60000).toISOString();
  const dir = idleDir(t, { watcherPid: null, lastEventAt: old, eventsOffset: 0 });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"type":"check"}\n{"type":"ask","n":1}\n');
  const lines = [];
  let idle = 0;
  t.after(watchReview(dir, (line) => lines.push(line), 20, { restart: true, onIdle: () => idle++ }));
  assert.deepStrictEqual(lines, ['{"type":"check"}', '{"type":"ask","n":1}']);
  assert.strictEqual(idle, 0);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).eventsOffset, fs.statSync(path.join(dir, 'events.jsonl')).size);
});

test('watchReview without restart starts at the end of events.jsonl and saves the offset it reads to', async (t) => {
  const dir = idleDir(t, { watcherPid: 1 });
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, '{"type":"ask","n":1}\n');
  const lines = [];
  t.after(watchReview(dir, (line) => lines.push(line), 20));
  fs.appendFileSync(file, '{"type":"ask","n":2}\n');
  await sleep(300);
  assert.deepStrictEqual(lines, ['{"type":"ask","n":2}']);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')).eventsOffset, fs.statSync(file).size);
});

test('watchReview is idle at once when lastEventAt is older than the limit, and runs on when it is recent', (t) => {
  const old = idleDir(t, { watcherPid: 1, lastEventAt: new Date(Date.now() - 31 * 60000).toISOString() });
  let idle = 0;
  t.after(watchReview(old, () => {}, 20, { onIdle: () => idle++ }));
  assert.strictEqual(idle, 1);
  const recentAt = new Date(Date.now() - 5 * 60000).toISOString();
  const recent = idleDir(t, { watcherPid: 1, lastEventAt: recentAt });
  let idleRecent = 0;
  t.after(watchReview(recent, () => {}, 20, { onIdle: () => idleRecent++ }));
  assert.strictEqual(idleRecent, 0);
  assert.strictEqual(lastEventAtOf(recent), recentAt);
});

test('writeSession keeps lastEventAt and eventsOffset of the session it replaces only on a restart', (t) => {
  const kept = { lastEventAt: '2026-01-01T00:00:00.000Z', eventsOffset: 12 };
  const dir = idleDir(t, { watcherPid: 1, ...kept });
  const fresh = writeSession(dir, null, 2);
  assert.deepStrictEqual([fresh.lastEventAt, fresh.eventsOffset], [undefined, undefined]);
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(kept));
  const restarted = writeSession(dir, null, 2, true);
  assert.deepStrictEqual([restarted.lastEventAt, restarted.eventsOffset], [kept.lastEventAt, kept.eventsOffset]);
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(kept));
  const resumed = writeSession(dir, null, 2, false, true);
  assert.deepStrictEqual([resumed.lastEventAt, resumed.eventsOffset], [undefined, kept.eventsOffset]);
});

test('watch --resume prints the events sent while no watch ran, and is not idle at once after a long pause', (t) => {
  const dir = idleDir(t, { watcherPid: null, lastEventAt: new Date(Date.now() - 3 * 24 * 3600000).toISOString(), eventsOffset: 0 });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"type":"ask","n":1}\n');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), 'watch', dir, '--resume'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  return new Promise((resolve) => setTimeout(resolve, 1500)).then(() => {
    assert.match(out, /EVENT \{"type":"ask","n":1\}/);
    assert.doesNotMatch(out, /IDLE/);
  });
});

test('parseWatchArgs reads the worktree, idle-minutes and restart flags', () => {
  assert.deepStrictEqual(parseWatchArgs(['d', '--idle-minutes', '2', '--restart', '--worktree', '/w']), { dir: 'd', worktree: '/w', idleMinutes: 2, restart: true, resume: false });
  assert.deepStrictEqual(parseWatchArgs(['d']), { dir: 'd', worktree: null, idleMinutes: undefined, restart: false, resume: false });
  assert.deepStrictEqual(parseWatchArgs(['d', '--resume']), { dir: 'd', worktree: null, idleMinutes: undefined, restart: false, resume: true });
  assert.strictEqual(parseWatchArgs(['d', '--restart', '--resume']), null);
  assert.strictEqual(parseWatchArgs(['d', '--idle-minutes', 'x']), null);
  assert.strictEqual(parseWatchArgs(['d', '--other', '1']), null);
});

test('watch --restart prints IDLE and exits 0 when the last event is older than --idle-minutes', (t) => {
  const dir = idleDir(t, { watcherPid: null, lastEventAt: new Date(Date.now() - 5 * 60000).toISOString() });
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), 'watch', dir, '--idle-minutes', '1', '--restart'], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout.trim(), 'IDLE');
});

test('watch without --restart ignores an old lastEventAt and runs', async (t) => {
  const dir = idleDir(t, { watcherPid: null, lastEventAt: new Date(Date.now() - 5 * 60000).toISOString() });
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), 'watch', dir, '--idle-minutes', '1'], { stdio: 'ignore' });
  t.after(() => child.kill());
  await sleep(600);
  assert.strictEqual(child.exitCode, null);
  assert.ok(Date.now() - new Date(lastEventAtOf(dir)).getTime() < 60000);
});

function stackRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-stack-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirOf = (number) => path.join(root, 'example-org', 'sample-widget', String(number));
  const write = (number, name, content) => {
    fs.mkdirSync(dirOf(number), { recursive: true });
    fs.writeFileSync(path.join(dirOf(number), name), typeof content === 'string' ? content : JSON.stringify(content));
  };
  return { root, dirOf, write };
}

test('agentStatus reports a live agent, a dead one and a waiting question', (t) => {
  const { dirOf: dir, write } = stackRoot(t);
  write(1, 'review.json', {});
  assert.deepStrictEqual(agentStatus(dir(1)), { session: null, connected: false, waiting: null, preparing: null });
  write(2, 'session.json', { sessionId: 'sample-session', cwd: '/sample/dir', watcherPid: process.pid });
  assert.strictEqual(agentStatus(dir(2)).connected, true);
  assert.deepStrictEqual(agentStatus(dir(2)).session, { sessionId: 'sample-session', cwd: '/sample/dir' });
  const dead = spawnSync(process.execPath, ['-e', '']);
  write(3, 'session.json', { watcherPid: dead.pid });
  assert.strictEqual(agentStatus(dir(3)).connected, false);
  write(5, 'review.json', {});
  setWaiting([dir(5)], 'Which angles?');
  assert.strictEqual(agentStatus(dir(5)).waiting.question, 'Which angles?');
});

test('agentStatus of a review that waits for its agent reports the agent of the review the start came from', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(15, 'session.json', { sessionId: 'session-15', cwd: '/work', watcherPid: process.pid });
  write(16, 'preparing', { step: 'Waiting for the agent to start', since: '2026-11-04T10:00:00Z', from: 15 });
  const status = agentStatus(dirOf(16));
  assert.deepStrictEqual([status.connected, status.session], [true, { sessionId: 'session-15', cwd: '/work' }]);
  assert.strictEqual(status.preparing.from, 15);
  write(17, 'preparing', { step: 'Waiting for the agent to start', from: 15 });
  write(17, 'session.json', { sessionId: 'session-17', cwd: '/other', watcherPid: process.pid });
  assert.strictEqual(agentStatus(dirOf(17)).session.sessionId, 'session-17');
  write(18, 'preparing', { step: 'Waiting for the agent to start', from: 19 });
  assert.deepStrictEqual([agentStatus(dirOf(18)).connected, agentStatus(dirOf(18)).session], [false, null]);
});

test('setPreparing keeps the review the start came from', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(16, 'preparing', { step: 'Waiting for the agent to start', since: '2026-11-04T10:00:00Z', from: 15 });
  setPreparing(dirOf(16), 'reading the PR');
  assert.deepStrictEqual([readPreparing(dirOf(16)).step, readPreparing(dirOf(16)).from], ['reading the PR', 15]);
});

test("stackStatus reports each PR's review directory", (t) => {
  const { root, write } = stackRoot(t);
  const hunks = (n) => Array.from({ length: n }, (_, i) => ({ id: `h${i + 1}` }));
  write(14, 'review.json', { pr: { headSha: 'new' }, hunks: hunks(3), posts: [{ eventId: 'e1', status: 'posted' }] });
  write(14, 'reviewer.json', { sent: [{ id: 'e1', type: 'post', kind: 'final', headSha: 'new', payload: { verdict: 'APPROVE' } }] });
  write(15, 'review.json', { pr: { headSha: 'a' }, hunks: hunks(2) });
  write(15, 'reviewer.json', { seen: ['h1', 'removed'], remarks: [{ id: 'r1' }, { id: 'r2' }] });
  write(16, 'preparing', '');
  const status = stackStatus('example-org', 'sample-widget', [14, 15, 16, 17], root);
  const expected = [
    { number: 14, page: '/example-org/sample-widget/14', hasReview: true, posted: 'APPROVE', hunks: 3 },
    { number: 15, hasReview: true, seen: 1, remarks: 2, posted: null },
    { number: 16, hasReview: false, preparing: true },
    { number: 17, hasReview: false, preparing: false },
  ];
  expected.forEach((entry, index) => assert.deepStrictEqual(Object.fromEntries(Object.keys(entry).map((key) => [key, status[index][key]])), entry));
});

test('stackStatus skips a number that is not a PR number', (t) => {
  const { root } = stackRoot(t);
  assert.deepStrictEqual(stackStatus('example-org', 'sample-widget', ['../../../other', 14], root).map((entry) => entry.number), [14]);
});

test('waiting and answered print usage and exit 2 for an empty question or a missing directory', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(14, 'review.json', {});
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), ...args], { encoding: 'utf8' });
  for (const args of [['waiting', '', dirOf(14)], ['waiting', 'Q?', dirOf(99)], ['answered', dirOf(99)]]) {
    const result = run(...args);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /Usage/);
  }
});

test('stackStatus does not count a review posted before the latest commits', (t) => {
  const { root, write } = stackRoot(t);
  write(14, 'review.json', { pr: { headSha: 'new' }, hunks: [], posts: [{ eventId: 'e1', status: 'posted' }] });
  write(14, 'reviewer.json', { sent: [{ id: 'e1', type: 'post', kind: 'final', headSha: 'old', payload: { verdict: 'APPROVE' } }] });
  assert.strictEqual(stackStatus('example-org', 'sample-widget', [14], root)[0].posted, null);
});

test('stackStatus does not count a posted review once the reviewer started a new round', (t) => {
  const { root, write } = stackRoot(t);
  write(14, 'review.json', { pr: { headSha: 'a' }, hunks: [], posts: [{ eventId: 'e1', status: 'posted' }] });
  write(14, 'reviewer.json', { sent: [{ id: 'e1', type: 'post', kind: 'final', headSha: 'a', payload: { verdict: 'APPROVE' } }], reopenedAfter: 'e1' });
  assert.strictEqual(stackStatus('example-org', 'sample-widget', [14], root)[0].posted, null);
});

test('stackStatus gives the verdict of the last posted final review, and the saved verdict for a post without a payload', (t) => {
  const { root, write } = stackRoot(t);
  const posts = [{ eventId: 'e1', status: 'posted' }, { eventId: 'e2', status: 'posted' }, { eventId: 'e3', status: 'error' }];
  write(14, 'review.json', { pr: { headSha: 'a' }, hunks: [], posts });
  write(14, 'reviewer.json', { sent: [
    { id: 'e1', type: 'post', kind: 'final', headSha: 'a', payload: { verdict: 'APPROVE' } },
    { id: 'e2', type: 'post', kind: 'final', headSha: 'a', payload: { verdict: 'REQUEST_CHANGES' } },
    { id: 'e3', type: 'post', kind: 'final', headSha: 'a', payload: { verdict: 'COMMENT' } },
  ] });
  write(15, 'review.json', { pr: { headSha: 'a' }, hunks: [], posts: [{ eventId: 'e1', status: 'posted' }] });
  write(15, 'reviewer.json', { sent: [{ id: 'e1', type: 'post', kind: 'final', headSha: 'a' }], verdict: 'COMMENT' });
  assert.deepStrictEqual(stackStatus('example-org', 'sample-widget', [14, 15], root).map((entry) => entry.posted), ['REQUEST_CHANGES', 'COMMENT']);
});

test("stackStatus gives each criterion's verdict", (t) => {
  const { root, write } = stackRoot(t);
  write(16, 'review.json', { hunks: [], context: { tickets: [{ acceptanceCriteria: [{ id: 'WX-42#3', verdict: 'met' }] }] } });
  assert.deepStrictEqual(stackStatus('example-org', 'sample-widget', [16], root)[0].criteria, { 'WX-42#3': 'met' });
});

test('setWaiting writes and removes the marker in every review', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(14, 'review.json', {});
  write(15, 'review.json', {});
  const dirs = [dirOf(14), dirOf(15)];
  setWaiting(dirs, 'Which angles?');
  dirs.forEach((dir) => assert.strictEqual(readWaiting(dir).question, 'Which angles?'));
  setWaiting(dirs, null);
  dirs.forEach((dir) => assert.strictEqual(readWaiting(dir), null));
});

test('watch refuses a review that another live process watches', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(14, 'review.json', {});
  writeSession(dirOf(14), null, process.pid);
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), 'watch', dirOf(14)], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 4);
  assert.match(result.stdout + result.stderr, /held:/);
});

test('waiting and answered set and remove the marker from the command line', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(14, 'review.json', {});
  const run = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), ...args]);
  run('waiting', 'Which angles?', dirOf(14));
  assert.strictEqual(readWaiting(dirOf(14)).question, 'Which angles?');
  run('answered', dirOf(14));
  assert.strictEqual(readWaiting(dirOf(14)), null);
});

test('readPreparing reads the step, treats an empty file as preparing without a step and a missing file as not preparing', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(14, 'review.json', {});
  assert.strictEqual(readPreparing(dirOf(14)), null);
  write(15, 'preparing', '');
  assert.deepStrictEqual(readPreparing(dirOf(15)), { step: null, since: null });
  write(16, 'preparing', { step: 'running the AI reviews', since: '2026-11-04T10:00:00Z' });
  assert.deepStrictEqual(readPreparing(dirOf(16)), { step: 'running the AI reviews', since: '2026-11-04T10:00:00Z' });
  assert.deepStrictEqual(agentStatus(dirOf(16)).preparing, { step: 'running the AI reviews', since: '2026-11-04T10:00:00Z' });
});

test('preparing and prepared set and remove the marker from the command line', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(14, 'review.json', {});
  const run = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), ...args]);
  run('preparing', dirOf(14), 'running the AI reviews');
  assert.strictEqual(readPreparing(dirOf(14)).step, 'running the AI reviews');
  assert.ok(readPreparing(dirOf(14)).since);
  run('prepared', dirOf(14));
  assert.strictEqual(readPreparing(dirOf(14)), null);
});

test('checked records the head commit of the review as checked, and prints usage without a head commit', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(14, 'review.json', { pr: { headSha: 'abc123' }, hunks: [] });
  write(15, 'review.json', { pr: {} });
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), ...args], { encoding: 'utf8' });
  assert.strictEqual(run('checked', dirOf(14)).status, 0);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dirOf(14), 'review.json'), 'utf8')), { pr: { headSha: 'abc123' }, hunks: [], checkedSha: 'abc123' });
  for (const args of [['checked', dirOf(15)], ['checked', dirOf(99)], ['checked']]) assert.strictEqual(run(...args).status, 2);
});

test('preparing and prepared print usage and exit 2 for an empty step or a missing directory', (t) => {
  const { dirOf, write } = stackRoot(t);
  write(14, 'review.json', {});
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), ...args], { encoding: 'utf8' });
  for (const args of [['preparing', dirOf(14), ''], ['preparing', dirOf(99), 'step'], ['preparing', dirOf(14)], ['prepared', dirOf(99)], ['prepared']]) {
    const result = run(...args);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /Usage/);
  }
});

test('check wants one finding for the whole PR for each criterion that is not met, and none for another verdict', () => {
  const criterion = (id, verdict) => ({ id, verdict });
  const finding = (id, extra = {}) => ({ hunkId: null, rule: 'acceptance-criteria', title: `${id} Caches nothing`, ...extra });
  const review = (criteria, findings) => ({ hunks: [], context: { tickets: [{ acceptanceCriteria: criteria }] }, findings });
  assert.deepStrictEqual(checkFlows({ hunks: [] }).criteria, []);
  assert.deepStrictEqual(checkFlows(review([criterion('WX-42#1', 'met')], [])).criteria, []);
  assert.deepStrictEqual(checkFlows(review([criterion('WX-42#2', 'not-met')], [finding('WX-42#2')])).criteria, []);
  assert.deepStrictEqual(checkFlows(review([criterion('WX-42#2', 'not-met')], [])).criteria, ['WX-42#2 is not met but has no finding for the whole PR']);
  // A finding on a hunk, or with another rule, does not count.
  assert.strictEqual(checkFlows(review([criterion('WX-42#2', 'not-met')], [finding('WX-42#2', { hunkId: 'a' })])).criteria.length, 1);
  assert.strictEqual(checkFlows(review([criterion('WX-42#2', 'not-met')], [finding('WX-42#2', { rule: 'other' })])).criteria.length, 1);
  assert.deepStrictEqual(checkFlows(review([criterion('WX-42#1', 'met'), criterion('WX-42#10', 'not-met')], [finding('WX-42#10')])).criteria, []);
  assert.deepStrictEqual(checkFlows(review([criterion('WX-42#1', 'not-met'), criterion('WX-42#10', 'not-met')], [finding('WX-42#10')])).criteria, ['WX-42#1 is not met but has no finding for the whole PR']);
  assert.deepStrictEqual(checkFlows(review([criterion('WX-42#2', 'not-met')], [{ rule: 'acceptance-criteria', title: 'WX-42#2 Caches nothing' }])).criteria, []);
  assert.deepStrictEqual(checkFlows(review([criterion('WX-42#1', 'met'), criterion('WX-42#3', 'elsewhere')], [finding('WX-42#1'), finding('WX-42#3')])).criteria, ['WX-42#1 has a finding but is met', 'WX-42#3 has a finding but is elsewhere']);
});

test('check exits 1 and prints the criteria problems', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-check-')), 'review.json');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify({ hunks: [], findings: [], context: { tickets: [{ acceptanceCriteria: [{ id: 'WX-42#2', verdict: 'not-met' }] }] } }));
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), 'check', file], { encoding: 'utf8' });
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /criteria: WX-42#2 is not met but has no finding for the whole PR/);
});

function runReviewData(t, files, ...args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-diff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), ...args.map((arg) => arg.replace(/^@/, dir + path.sep))], { encoding: 'utf8' });
  return { ...result, dir };
}

test('check --diff passes when review.json holds exactly the hunks of the diff', (t) => {
  const hunks = runReviewData(t, { 'pr.diff': DIFF }, 'hunks', '@pr.diff', '@review.json');
  assert.strictEqual(hunks.status, 0);
  const review = JSON.parse(fs.readFileSync(path.join(hunks.dir, 'review.json'), 'utf8'));
  review.notInAnyFlow = review.hunks.map((hunk) => hunk.id);
  const result = runReviewData(t, { 'pr.diff': DIFF, 'review.json': JSON.stringify(review) }, 'check', '@review.json', '--diff', '@pr.diff');
  assert.strictEqual(result.status, 0);
  assert.match(result.stdout, /^ok/m);
});

test('check --diff reports a hunk that review.json dropped and a hunk that is not in the diff', (t) => {
  const hunks = parseDiff(DIFF);
  const dropped = hunks[0];
  const review = { hunks: [...hunks.slice(1), { id: 'zzzzzzzz', file: 'src/extra.ts', lines: ['+extra'] }], notInAnyFlow: [...hunks.slice(1).map((hunk) => hunk.id), 'zzzzzzzz'] };
  const result = runReviewData(t, { 'pr.diff': DIFF, 'review.json': JSON.stringify(review) }, 'check', '@review.json', '--diff', '@pr.diff');
  assert.strictEqual(result.status, 1);
  assert.ok(result.stdout.includes(`diff: hunk ${dropped.id} of ${dropped.file} is not in review.json`));
  assert.ok(result.stdout.includes('diff: hunk zzzzzzzz is not in the diff'));
});

test('hunks writes the --whole files, and check --diff reads them so a whole file keeps one ID', (t) => {
  const hunks = runReviewData(t, { 'pr.diff': DIFF }, 'hunks', '@pr.diff', '@review.json', '--whole', 'src/cache.ts');
  const review = JSON.parse(fs.readFileSync(path.join(hunks.dir, 'review.json'), 'utf8'));
  assert.deepStrictEqual(review.wholeFiles, ['src/cache.ts']);
  assert.strictEqual(review.hunks.filter((hunk) => hunk.file === 'src/cache.ts').length, 1);
  review.notInAnyFlow = review.hunks.map((hunk) => hunk.id);
  const result = runReviewData(t, { 'pr.diff': DIFF, 'review.json': JSON.stringify(review) }, 'check', '@review.json', '--diff', '@pr.diff');
  assert.strictEqual(result.status, 0);
  delete review.wholeFiles;
  const without = runReviewData(t, { 'pr.diff': DIFF, 'review.json': JSON.stringify(review) }, 'check', '@review.json', '--diff', '@pr.diff');
  assert.strictEqual(without.status, 1);
});

const TWO_FILES_DIFF = ['a', 'b', 'c'].map((name) => `diff --git a/${name} b/${name}
--- a/${name}
+++ b/${name}
@@ -1 +1 @@
-x
+y
@@ -20 +20 @@
-x
+y
`).join('');

test('hunks keeps the whole files of earlier runs', (t) => {
  const first = runReviewData(t, { 'pr.diff': TWO_FILES_DIFF }, 'hunks', '@pr.diff', '@review.json', '--whole', 'a');
  const second = runReviewData(t, { 'pr.diff': TWO_FILES_DIFF, 'review.json': fs.readFileSync(path.join(first.dir, 'review.json'), 'utf8') }, 'hunks', '@pr.diff', '@review.json', '--whole', 'b');
  assert.strictEqual(second.status, 0);
  const review = JSON.parse(fs.readFileSync(path.join(second.dir, 'review.json'), 'utf8'));
  assert.deepStrictEqual(review.wholeFiles, ['a', 'b']);
  assert.strictEqual(review.hunks.filter((hunk) => hunk.file === 'a').length, 1);
  assert.strictEqual(review.hunks.filter((hunk) => hunk.file === 'b').length, 1);
  assert.strictEqual(review.hunks.filter((hunk) => hunk.file === 'c').length, 2);
});

test('hunks makes every file in generated.files one hunk', (t) => {
  const review = { generated: { files: [{ path: 'c', reason: 'name' }] } };
  const result = runReviewData(t, { 'pr.diff': TWO_FILES_DIFF, 'review.json': JSON.stringify(review) }, 'hunks', '@pr.diff', '@review.json');
  assert.strictEqual(result.status, 0);
  const written = JSON.parse(fs.readFileSync(path.join(result.dir, 'review.json'), 'utf8'));
  assert.deepStrictEqual(written.wholeFiles, ['c']);
  assert.strictEqual(written.hunks.filter((hunk) => hunk.file === 'c').length, 1);
});

test('check names the command that repairs a diff or wholeFiles problem', (t) => {
  const hunks = parseDiff(DIFF);
  const review = { hunks: [...hunks.slice(1), { id: 'zzzzzzzz', file: 'src/extra.ts', lines: ['+extra'] }], notInAnyFlow: [], generated: { files: [{ path: 'src/cache.ts', reason: 'name' }] } };
  const result = runReviewData(t, { 'pr.diff': DIFF, 'review.json': JSON.stringify(review) }, 'check', '@review.json', '--diff', '@pr.diff');
  const lines = result.stdout.split('\n').filter((line) => line.startsWith('diff:') || line.startsWith('generated:'));
  assert.ok(lines.includes('generated: src/cache.ts is not in wholeFiles; run hunks again'), lines.join('\n'));
  assert.ok(lines.some((line) => line.startsWith('diff: hunk ') && line.endsWith(' is not in review.json; run hunks again')), lines.join('\n'));
  assert.ok(lines.includes('diff: hunk zzzzzzzz is not in the diff; run hunks again'), lines.join('\n'));
});

test('static writes one page with review.json in it and a < in the review escaped', () => {
  const { review: fixture } = require('./e2e/fixture.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-static-'));
  const data = fixture();
  data.context.summary = 'Ends the script early: </script><b>bold</b> and $& stays text.';
  fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify(data));
  const out = path.join(dir, 'review.html');
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'review-data.js'), 'static', dir, out], { encoding: 'utf8', env: { ...process.env, NITRO_PORT: '1' } });
  assert.strictEqual(result.status, 0, result.stderr);
  const html = fs.readFileSync(out, 'utf8');
  const embedded = html.match(/<script>window\.__GUIDED_REVIEW_STATIC__=(.*?)<\/script>/)[1];
  assert.ok(!embedded.includes('<'));
  assert.deepStrictEqual(JSON.parse(embedded), data);
  // The page loads nothing from the server: no script or stylesheet points to /_nuxt/.
  assert.ok(!/(?:src|href)="\/_nuxt\//.test(html));
  fs.rmSync(dir, { recursive: true, force: true });
});

function makeRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generated-'));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

test('detectGenerated: .gitattributes linguist-generated wins, and false or a leading minus unsets it', () => {
  const root = makeRoot({ '.gitattributes': 'src/gen/** linguist-generated\nsrc/gen/keep.ts -linguist-generated\nlib/*.js linguist-generated=false\n' });
  assert.deepEqual(detectGenerated(['src/gen/a.ts', 'src/gen/keep.ts', 'lib/x.js'], root),
    [{ path: 'src/gen/a.ts', reason: 'gitattributes', detail: '.gitattributes' }]);
});

test('detectGenerated: a path in a .openapi-generator/FILES list is generated, relative to that folder\'s parent', () => {
  const root = makeRoot({ 'client/.openapi-generator/FILES': 'api.ts\nmodels/Forecast.ts\n' });
  assert.deepEqual(detectGenerated(['client/models/Forecast.ts'], root),
    [{ path: 'client/models/Forecast.ts', reason: 'generator-list', detail: 'client/.openapi-generator/FILES' }]);
});

test('detectGenerated: a marker in the first 5 lines of the head version', () => {
  const root = makeRoot({
    'runtime.ts': '/* eslint-disable */\n// Code generated by tool. DO NOT EDIT.\n',
    'b.ts': 'a\nb\nc\nd\ne\n// @generated\n',
  });
  assert.deepEqual(detectGenerated(['runtime.ts', 'b.ts'], root),
    [{ path: 'runtime.ts', reason: 'header' }]);
});

test('detectGenerated: lockfiles and snapshots by name, also when deleted', () => {
  const root = makeRoot({});
  assert.deepEqual(detectGenerated(['package-lock.json', 'src/__snapshots__/Card.test.tsx.snap'], root).map((f) => f.reason), ['name', 'name']);
});

test('detectGenerated: a deleted file without a head version is checked by name and attributes only', () => {
  const root = makeRoot({});
  assert.deepEqual(detectGenerated(['src/gone.ts'], root), []);
});

test('detectGenerated: a root folder that does not exist gives no generator list and does not fail', () => {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'generated-')), 'files');
  assert.deepEqual(detectGenerated(['package-lock.json'], root).map((f) => f.reason), ['name']);
});

test('detectGenerated: the first signal that matches gives the reason', () => {
  const root = makeRoot({ '.gitattributes': '*.json linguist-generated\n' });
  assert.equal(detectGenerated(['package-lock.json'], root)[0].reason, 'gitattributes');
});

test('detectGenerated: a deeper .gitattributes overrides the one above it', () => {
  const root = makeRoot({ '.gitattributes': '*.ts linguist-generated\n', 'src/.gitattributes': 'a.ts -linguist-generated\n' });
  assert.deepEqual(detectGenerated(['src/a.ts', 'src/b.ts'], root).map((f) => f.path), ['src/b.ts']);
});

test('generated command prints the detected files of a diff as JSON', () => {
  const root = makeRoot({});
  const diffFile = path.join(root, 'pr.diff');
  fs.writeFileSync(diffFile, 'diff --git a/yarn.lock b/yarn.lock\nindex 1..2 100644\n--- a/yarn.lock\n+++ b/yarn.lock\n@@ -1 +1 @@\n-a\n+b\n');
  const out = execFileSync('node', [path.join(__dirname, '../scripts/review-data.js'), 'generated', diffFile, root], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), [{ path: 'yarn.lock', reason: 'name' }]);
});

test('detectGenerated: ** in the middle of a .gitattributes pattern matches any number of folders, also none', () => {
  const root = makeRoot({ '.gitattributes': 'src/**/gen/*.ts linguist-generated\n' });
  const files = ['src/a/b/gen/x.ts', 'src/gen/x.ts', 'src/gen/sub/x.ts'];
  assert.deepEqual(detectGenerated(files, root).map((f) => f.path), ['src/a/b/gen/x.ts', 'src/gen/x.ts']);
});

test('detectGenerated: a leading slash anchors a .gitattributes pattern to its folder', () => {
  const root = makeRoot({ '.gitattributes': '/gen.ts linguist-generated\n' });
  assert.deepEqual(detectGenerated(['gen.ts', 'src/gen.ts'], root).map((f) => f.path), ['gen.ts']);
});

const generatedReview = (extra = {}) => ({
  hunks: [{ id: 'h9', file: 'src/c.ts' }, { id: 'h1', file: 'src/a.ts' }, { id: 'h2', file: 'src/b.ts' }],
  wholeFiles: ['src/a.ts', 'src/c.ts'],
  flows: [],
  ...extra,
});

test('checkFlows: a hunk of a generated file counts as placed', () => {
  const review = generatedReview({
    hunks: [{ id: 'h9', file: 'src/c.ts' }],
    generated: { files: [{ path: 'src/c.ts', reason: 'header' }], summary: '', sourceHunkIds: [] },
  });
  assert.deepStrictEqual(checkFlows(review).missing, []);
});

test('checkGenerated: names each problem', () => {
  const review = generatedReview({
    notInAnyFlow: ['h9'],
    generated: {
      files: [
        { path: 'src/nope.ts', reason: 'header' },
        { path: 'src/a.ts', reason: 'guess' },
        { path: 'src/b.ts', reason: 'name' },
        { path: 'src/c.ts', reason: 'confirmed' },
      ],
      summary: '',
      sourceHunkIds: ['h0'],
    },
  });
  assert.deepStrictEqual(checkGenerated(review), [
    'generated: src/nope.ts is not a file in the diff',
    'generated: src/a.ts has the unknown reason "guess"',
    'generated: src/b.ts is not in wholeFiles; run hunks again',
    'generated: hunk h9 of src/c.ts is in notInAnyFlow; the group holds it',
    'generated: sourceHunkIds has h0, which is not a hunk',
  ]);
});

test('checkGenerated: a review without generated has no problems', () => {
  assert.deepStrictEqual(checkGenerated({ hunks: [] }), []);
});

const fileDiff = (file, from, to, oldFile = file) => `diff --git a/${oldFile} b/${file}
${oldFile === file ? '' : `similarity index 90%\nrename from ${oldFile}\nrename to ${file}\n`}--- a/${oldFile}
+++ b/${file}
@@ -1 +1 @@
-${from}
+${to}
`;
// The PR's diff at the commit of the user's review, and now: a.ts changed since, b.ts is the same, c.ts moved to lib/c.ts.
const OLD_DIFF = fileDiff('a.ts', 'x', 'y') + fileDiff('b.ts', 'x', 'y') + fileDiff('c.ts', 'x', 'c');
const NEW_DIFF = fileDiff('a.ts', 'x', 'z') + fileDiff('b.ts', 'x', 'y') + fileDiff('lib/c.ts', 'x', 'c', 'c.ts');
const sinceReview = (extra = {}) => ({
  pr: { headSha: 'head2' },
  viewer: { login: 'me' },
  reviews: [
    { id: 1, author: 'me', state: 'CHANGES_REQUESTED', commitId: 'old1', submittedAt: '2026-11-01T09:00:00Z' },
    { id: 2, author: 'me', state: 'COMMENTED', commitId: 'head1', submittedAt: '2026-11-02T09:00:00Z' },
    { id: 3, author: 'someone-else', state: 'APPROVED', commitId: 'other', submittedAt: '2026-11-03T09:00:00Z' },
  ],
  hunks: parseDiff(NEW_DIFF),
  ...extra,
});
const readReview = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'review.json'), 'utf8'));

test('since prints the commit of the newest own review, in any state, and writes from and to', (t) => {
  const result = runReviewData(t, { 'review.json': JSON.stringify(sinceReview()) }, 'since', '@review.json');
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout.trim(), 'from head1');
  assert.deepStrictEqual(readReview(result.dir).changesSince, { from: 'head1', to: 'head2' });
});

test('since prints none and removes changesSince when the user has no submitted review', (t) => {
  const review = sinceReview({ reviews: [{ id: 3, author: 'someone-else', state: 'APPROVED', commitId: 'other', submittedAt: '2026-11-03T09:00:00Z' }], changesSince: { from: 'x', to: 'y', summary: 's' } });
  const result = runReviewData(t, { 'review.json': JSON.stringify(review) }, 'since', '@review.json');
  assert.strictEqual(result.stdout.trim(), 'none');
  assert.strictEqual(readReview(result.dir).changesSince, undefined);
});

test('since with both diffs lists the files changed or moved since the review, and leaves out the same ones', (t) => {
  const result = runReviewData(t, { 'review.json': JSON.stringify(sinceReview()), 'old.diff': OLD_DIFF, 'new.diff': NEW_DIFF }, 'since', '@review.json', '@old.diff', '@new.diff');
  assert.strictEqual(result.status, 0);
  const { hunks, ...since } = readReview(result.dir).changesSince;
  assert.deepStrictEqual(since, {
    from: 'head1',
    to: 'head2',
    files: [{ path: 'a.ts' }, { path: 'lib/c.ts', previousPath: 'c.ts' }],
  });
  // The hunk of lib/c.ts only moved, so it keeps its ID and is not a changed hunk.
  assert.deepStrictEqual(Object.keys(hunks), [parseDiff(NEW_DIFF)[0].id]);
  assert.match(result.stdout, /^a\.ts$/m);
  assert.match(result.stdout, /^lib\/c\.ts \(moved from c\.ts\)$/m);
});

test('since leaves out a file whose hunk only moved to another line', (t) => {
  const shifted = NEW_DIFF.replace('diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@', 'diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -9 +9 @@');
  const result = runReviewData(t, { 'review.json': JSON.stringify(sinceReview()), 'old.diff': OLD_DIFF, 'new.diff': shifted }, 'since', '@review.json', '@old.diff', '@new.diff');
  assert.ok(!readReview(result.dir).changesSince.files.some((file) => file.path === 'b.ts'));
});

test('since reads both diffs with the whole files of review.json', (t) => {
  const twoHunks = (last) => `diff --git a/w.ts b/w.ts\n--- a/w.ts\n+++ b/w.ts\n@@ -1 +1 @@\n-x\n+y\n@@ -20 +20 @@\n-x\n+${last}\n`;
  const review = sinceReview({ wholeFiles: ['w.ts'] });
  const same = runReviewData(t, { 'review.json': JSON.stringify(review), 'old.diff': twoHunks('y'), 'new.diff': twoHunks('y') }, 'since', '@review.json', '@old.diff', '@new.diff');
  assert.deepStrictEqual(readReview(same.dir).changesSince.files, []);
  const changed = runReviewData(t, { 'review.json': JSON.stringify(review), 'old.diff': twoHunks('y'), 'new.diff': twoHunks('z') }, 'since', '@review.json', '@old.diff', '@new.diff');
  assert.deepStrictEqual(readReview(changed.dir).changesSince.files, [{ path: 'w.ts' }]);
});

test('since keeps the summaries when it runs again for the same review and head commit, and drops them for another', (t) => {
  const written = { from: 'head1', to: 'head2', summary: '- All of it.', files: [{ path: 'a.ts', summary: 'The value is z.' }, { path: 'lib/c.ts', previousPath: 'c.ts', summary: 'Moved.' }] };
  const again = runReviewData(t, { 'review.json': JSON.stringify(sinceReview({ changesSince: written })), 'old.diff': OLD_DIFF, 'new.diff': NEW_DIFF }, 'since', '@review.json', '@old.diff', '@new.diff');
  assert.deepStrictEqual({ ...readReview(again.dir).changesSince, hunks: undefined }, { ...written, hunks: undefined });
  const newer = runReviewData(t, { 'review.json': JSON.stringify(sinceReview({ changesSince: { ...written, to: 'head1b' } })), 'old.diff': OLD_DIFF, 'new.diff': NEW_DIFF }, 'since', '@review.json', '@old.diff', '@new.diff');
  assert.deepStrictEqual({ ...readReview(newer.dir).changesSince, hunks: undefined }, { from: 'head1', to: 'head2', files: [{ path: 'a.ts' }, { path: 'lib/c.ts', previousPath: 'c.ts' }], hunks: undefined });
});

test('checkSince names a file that is not in the diff, a file without summary, and a from that is not the newest own review', () => {
  const review = sinceReview({ changesSince: { from: 'old1', to: 'head2', summary: 's', files: [{ path: 'gone.ts', summary: 'x' }, { path: 'a.ts' }] } });
  assert.deepStrictEqual(checkSince(review), [
    'since: changesSince.from is not the commit of the newest review by the user; run since again',
    'since: gone.ts is not a file in the diff; run since again',
    'since: a.ts has no summary',
  ]);
});

test('checkSince passes a list that matches, and a review without changesSince', () => {
  assert.deepStrictEqual(checkSince(sinceReview({ changesSince: { from: 'head1', to: 'head2', summary: 's', files: [{ path: 'a.ts', summary: 'z' }] } })), []);
  assert.deepStrictEqual(checkSince(sinceReview()), []);
});

test('checkSince wants no changesSince without an own review', () => {
  assert.deepStrictEqual(checkSince(sinceReview({ reviews: [], changesSince: { from: 'head1', to: 'head2', summary: 's' } })), [
    'since: changesSince.from is not the commit of the newest review by the user; run since again',
  ]);
});

test('check exits 1 and prints the since problems', (t) => {
  const review = sinceReview({ notInAnyFlow: parseDiff(NEW_DIFF).map((hunk) => hunk.id), changesSince: { from: 'head1', to: 'head2', summary: 's', files: [{ path: 'a.ts' }] } });
  const result = runReviewData(t, { 'review.json': JSON.stringify(review) }, 'check', '@review.json');
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /^since: a\.ts has no summary$/m);
});

test('since lists a file that only lost a hunk since the review', (t) => {
  const twoHunks = `diff --git a/r.ts b/r.ts\n--- a/r.ts\n+++ b/r.ts\n@@ -1 +1 @@\n-x\n+y\n@@ -20 +20 @@\n-x\n+z\n`;
  const oneHunk = `diff --git a/r.ts b/r.ts\n--- a/r.ts\n+++ b/r.ts\n@@ -1 +1 @@\n-x\n+y\n`;
  const result = runReviewData(t, { 'review.json': JSON.stringify(sinceReview()), 'old.diff': twoHunks, 'new.diff': oneHunk }, 'since', '@review.json', '@old.diff', '@new.diff');
  assert.deepStrictEqual(readReview(result.dir).changesSince.files, [{ path: 'r.ts' }]);
});

test('checkSince wants a summary when there are changed files', () => {
  const review = sinceReview({ changesSince: { from: 'head1', to: 'head2', files: [{ path: 'a.ts', summary: 'z' }] } });
  assert.deepStrictEqual(checkSince(review), ['since: changesSince has files but no summary']);
});

// The diff from the review commit to the head commit: a.ts changed its first line since then, and a line far below.
const SINCE_DIFF = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-y
+z
@@ -40 +40 @@
-p
+q
`;

test('since with a since diff writes the lines of each changed hunk that changed since the review, and no unchanged hunk', (t) => {
  const result = runReviewData(t, { 'review.json': JSON.stringify(sinceReview()), 'old.diff': OLD_DIFF, 'new.diff': NEW_DIFF, 'since.diff': SINCE_DIFF }, 'since', '@review.json', '@old.diff', '@new.diff', '@since.diff');
  assert.strictEqual(result.status, 0);
  const next = parseDiff(NEW_DIFF);
  const id = (file) => next.find((hunk) => hunk.file === file).id;
  assert.deepStrictEqual(readReview(result.dir).changesSince.hunks, {
    [id('a.ts')]: { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-y', '+z'] },
  });
});

test('since joins two parts of the since diff in one hunk with a header line, and writes {} without a since diff', (t) => {
  const wide = `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,3 @@\n-x\n+z\n a\n-x\n+w\n`;
  const since = `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-y\n+z\n@@ -3 +3 @@\n-v\n+w\n`;
  const joined = runReviewData(t, { 'review.json': JSON.stringify(sinceReview()), 'old.diff': OLD_DIFF, 'new.diff': wide, 'since.diff': since }, 'since', '@review.json', '@old.diff', '@new.diff', '@since.diff');
  const [hunk] = parseDiff(wide);
  assert.deepStrictEqual(readReview(joined.dir).changesSince.hunks[hunk.id], { oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: ['-y', '+z', '@@ -3,1 +3,1 @@', '-v', '+w'] });
  const without = runReviewData(t, { 'review.json': JSON.stringify(sinceReview()), 'old.diff': OLD_DIFF, 'new.diff': wide }, 'since', '@review.json', '@old.diff', '@new.diff');
  assert.deepStrictEqual(readReview(without.dir).changesSince.hunks, { [hunk.id]: {} });
});

test('checkSince names a key in hunks that is not a hunk', () => {
  const [hunk] = parseDiff(NEW_DIFF);
  const review = sinceReview({ changesSince: { from: 'head1', to: 'head2', summary: 's', files: [], hunks: { [hunk.id]: {}, gone1: {} } } });
  assert.deepStrictEqual(checkSince(review), ['since: hunks has gone1, which is not a hunk; run since again']);
});

// A file that the PR adds, with the lines a, b and c in two hunks of a whole-less diff.
const addedFile = (file, first = 'a', last = 'c') => `diff --git a/${file} b/${file}
new file mode 100644
--- /dev/null
+++ b/${file}
@@ -0,0 +1,2 @@
+${first}
+b
@@ -0,0 +20,1 @@
+${last}
`;

test('hunks: the hunks of a file that only moved keep their IDs and explanations', (t) => {
  const first = runReviewData(t, { 'pr.diff': addedFile('src/A.php') }, 'hunks', '@pr.diff', '@review.json');
  const review = readReview(first.dir);
  review.hunks.forEach((hunk) => { hunk.explanation = `About ${hunk.id}.`; });
  const moved = runReviewData(t, { 'pr.diff': addedFile('lib/A.php'), 'review.json': JSON.stringify(review) }, 'hunks', '@pr.diff', '@review.json');
  const after = readReview(moved.dir).hunks;
  assert.deepStrictEqual(after.map((hunk) => [hunk.id, hunk.file, hunk.explanation]), review.hunks.map((hunk) => [hunk.id, 'lib/A.php', `About ${hunk.id}.`]));
});

test('hunks: a whole file that moved keeps its ID and explanation, and its new path is whole too', (t) => {
  const first = runReviewData(t, { 'pr.diff': addedFile('src/A.php') }, 'hunks', '@pr.diff', '@review.json', '--whole', 'src/A.php');
  const review = readReview(first.dir);
  const [hunk] = review.hunks;
  hunk.explanation = 'About the whole file.';
  const moved = runReviewData(t, { 'pr.diff': addedFile('lib/A.php'), 'review.json': JSON.stringify(review) }, 'hunks', '@pr.diff', '@review.json');
  const after = readReview(moved.dir);
  assert.deepStrictEqual(after.hunks.map((one) => [one.id, one.file, one.explanation]), [[hunk.id, 'lib/A.php', 'About the whole file.']]);
  assert.ok(after.wholeFiles.includes('lib/A.php'));
});

test('hunks: a moved file with one changed hunk keeps the ID of its unchanged hunk only', (t) => {
  const first = runReviewData(t, { 'pr.diff': addedFile('src/A.php') }, 'hunks', '@pr.diff', '@review.json');
  const before = readReview(first.dir).hunks;
  const moved = runReviewData(t, { 'pr.diff': addedFile('lib/A.php', 'a', 'd'), 'review.json': JSON.stringify(readReview(first.dir)) }, 'hunks', '@pr.diff', '@review.json');
  const after = readReview(moved.dir).hunks;
  assert.strictEqual(after[0].id, before[0].id);
  assert.notStrictEqual(after[1].id, before[1].id);
});

test('hunks: equal hunks in two moved files get new IDs, so they cannot swap', (t) => {
  const first = runReviewData(t, { 'pr.diff': addedFile('src/A.php') + addedFile('src/B.php') }, 'hunks', '@pr.diff', '@review.json');
  const before = new Set(readReview(first.dir).hunks.map((hunk) => hunk.id));
  const moved = runReviewData(t, { 'pr.diff': addedFile('lib/A.php') + addedFile('lib/B.php'), 'review.json': JSON.stringify(readReview(first.dir)) }, 'hunks', '@pr.diff', '@review.json');
  assert.ok(readReview(moved.dir).hunks.every((hunk) => !before.has(hunk.id)));
});

test('check --diff passes after a file moved and hunks kept its IDs', (t) => {
  const first = runReviewData(t, { 'pr.diff': addedFile('src/A.php') }, 'hunks', '@pr.diff', '@review.json');
  const moved = runReviewData(t, { 'pr.diff': addedFile('lib/A.php'), 'review.json': JSON.stringify(readReview(first.dir)) }, 'hunks', '@pr.diff', '@review.json');
  const review = readReview(moved.dir);
  review.notInAnyFlow = review.hunks.map((hunk) => hunk.id);
  const result = runReviewData(t, { 'pr.diff': addedFile('lib/A.php'), 'review.json': JSON.stringify(review) }, 'check', '@review.json', '--diff', '@pr.diff');
  assert.strictEqual(result.stdout, 'ok: every hunk is placed\n');
});

test('since: a file that the PR adds and that moved since the review gets its old path, also when all its hunks changed', (t) => {
  const rename = 'diff --git a/src/A.php b/lib/A.php\nsimilarity index 80%\nrename from src/A.php\nrename to lib/A.php\n';
  const changed = `${rename}--- a/src/A.php\n+++ b/lib/A.php\n@@ -1 +1 @@\n-a\n+x\n@@ -20 +20 @@\n-c\n+d\n`;
  const files = { 'review.json': JSON.stringify(sinceReview()), 'old.diff': addedFile('src/A.php') };
  const result = runReviewData(t, { ...files, 'new.diff': addedFile('lib/A.php', 'x', 'd'), 'since.diff': changed }, 'since', '@review.json', '@old.diff', '@new.diff', '@since.diff');
  const since = readReview(result.dir).changesSince;
  assert.deepStrictEqual(since.files, [{ path: 'lib/A.php', previousPath: 'src/A.php' }]);
  assert.deepStrictEqual(Object.values(since.hunks).map((hunk) => hunk.lines), [['-a', '+x'], ['-c', '+d']]);
  const onlyMoved = runReviewData(t, { ...files, 'new.diff': addedFile('lib/A.php'), 'since.diff': rename.replace('80%', '100%') }, 'since', '@review.json', '@old.diff', '@new.diff', '@since.diff');
  assert.deepStrictEqual(readReview(onlyMoved.dir).changesSince.files, [{ path: 'lib/A.php', previousPath: 'src/A.php' }]);
  assert.deepStrictEqual(readReview(onlyMoved.dir).changesSince.hunks, {});
});

test('mergeHunks: a binary file that left the PR does not give its ID to another binary file', () => {
  const binary = (file) => `diff --git a/${file} b/${file}\nnew file mode 100644\nindex 0000000..3333333\nBinary files /dev/null and b/${file} differ\n`;
  const [logo] = parseDiff(binary('img/logo.png'));
  const [diagram] = mergeHunks(parseDiff(binary('docs/diagram.png')), [{ ...logo, explanation: 'The logo.' }]);
  assert.notStrictEqual(diagram.id, logo.id);
  assert.strictEqual(diagram.explanation, undefined);
});

test('check --diff reports a review.json that still has the old path of a moved file', (t) => {
  const first = runReviewData(t, { 'pr.diff': addedFile('src/A.php') }, 'hunks', '@pr.diff', '@review.json');
  const review = readReview(first.dir);
  review.notInAnyFlow = review.hunks.map((hunk) => hunk.id);
  const result = runReviewData(t, { 'pr.diff': addedFile('lib/A.php'), 'review.json': JSON.stringify(review) }, 'check', '@review.json', '--diff', '@pr.diff');
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /^diff: hunk \S+ of lib\/A\.php is not in review\.json; run hunks again$/m);
});

test('since keys a hunk that changed after the review and then moved by its ID in review.json', (t) => {
  // Reviewed with a and b; a resume saw c and b in src/A.php; then the file moved with the same lines.
  const resumed = runReviewData(t, { 'pr.diff': addedFile('src/A.php', 'c') }, 'hunks', '@pr.diff', '@review.json');
  const moved = runReviewData(t, { 'pr.diff': addedFile('lib/A.php', 'c'), 'review.json': JSON.stringify({ ...sinceReview(), hunks: readReview(resumed.dir).hunks }) }, 'hunks', '@pr.diff', '@review.json');
  const review = readReview(moved.dir);
  const since = 'diff --git a/src/A.php b/lib/A.php\nsimilarity index 80%\nrename from src/A.php\nrename to lib/A.php\n--- a/src/A.php\n+++ b/lib/A.php\n@@ -1 +1 @@\n-a\n+c\n';
  const result = runReviewData(t, { 'review.json': JSON.stringify(review), 'old.diff': addedFile('src/A.php'), 'new.diff': addedFile('lib/A.php', 'c'), 'since.diff': since }, 'since', '@review.json', '@old.diff', '@new.diff', '@since.diff');
  assert.deepStrictEqual(Object.keys(readReview(result.dir).changesSince.hunks), [review.hunks[0].id]);
  assert.deepStrictEqual(checkSince({ ...readReview(result.dir), changesSince: { ...readReview(result.dir).changesSince, summary: 's', files: [{ path: 'lib/A.php', summary: 's' }] } }), []);
});
