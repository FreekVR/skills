// The review directories in the per-user state directory: where they are, who reviews them, and their events.
// The review server bundles this file, so it MUST NOT have a command line of its own.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

function stateRoot() {
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'guided-pr-review');
}

function reviewDir(repository, number) {
  const [owner, repo] = repository.split('/');
  if (!owner || !repo || !/^\d+$/.test(String(number))) {
    throw new Error('Expected <owner>/<repo> <pr-number>');
  }
  return path.join(stateRoot(), owner, repo, String(number));
}

// A resume overwrites the file, so it always names the session that runs the review now.
// watcherPid is the process that prints the review's events to the agent; while it runs, an agent is connected.
function writeSession(dir, worktree = null, watcherPid = null, restart = false, resume = false) {
  const session = { sessionId: process.env.CLAUDE_CODE_SESSION_ID || null, cwd: process.cwd(), worktree, watcherPid };
  // A restart of a watch that ended keeps the time of the last event and the place in events.jsonl it read up to.
  // A resume keeps only the place, so it replays what the reviewer sent while no agent watched, with a fresh idle limit.
  // A first start reads from the end.
  const previous = restart || resume ? readJson(path.join(dir, 'session.json')) : null;
  if (restart && previous?.lastEventAt) session.lastEventAt = previous.lastEventAt;
  if (Number.isInteger(previous?.eventsOffset)) session.eventsOffset = previous.eventsOffset;
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(session) + '\n');
  return session;
}

// A file that is missing, or broken by a crash or a write still in progress, counts as absent,
// so one bad review directory does not hide the others.
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function subdirectories(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })) : [];
}

// A server that stopped without removing its URL, for example after a kill -9, no longer has a process.
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Calls onLine for each line added to the file after the watch started, or after startOffset when that is given: those
// lines are read at once. onOffset gets the byte offset up to which complete lines are read, after each read.
function watchEvents(file, onLine, interval = 300, startOffset = null, onOffset = () => {}) {
  let offset = startOffset ?? (fs.existsSync(file) ? fs.statSync(file).size : 0);
  let rest = '';
  const read = () => {
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (size <= offset) return;
    const handle = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(size - offset);
    fs.readSync(handle, buffer, 0, buffer.length, offset);
    fs.closeSync(handle);
    offset = size;
    const lines = (rest + buffer.toString('utf8')).split('\n');
    rest = lines.pop();
    lines.filter(Boolean).forEach(onLine);
    onOffset(offset - Buffer.byteLength(rest));
  };
  if (startOffset !== null) read();
  const timer = setInterval(read, interval);
  return () => clearInterval(timer);
}

// onIdle runs when no event other than check came, and reviewer.json did not change, for idleMinutes. The page sends a
// check every 5 minutes while it is open, so checks must not keep the agent alive. session.json keeps lastEventAt and
// eventsOffset (how far events.jsonl is read), so a restart of a watch that ended (restart: true) prints the events
// written in the gap and can tell at once that the review was quiet.
function watchReview(dir, print, interval = 300, { idleMinutes = 30, onIdle = () => {}, restart = false } = {}) {
  const sessionFile = path.join(dir, 'session.json');
  const idleMs = idleMinutes * 60000;
  const save = (fields) => {
    const session = readJson(sessionFile);
    if (session) writeAtomic(sessionFile, JSON.stringify({ ...session, ...fields }) + '\n');
  };
  const eventsFile = path.join(dir, 'events.jsonl');
  const saved = readJson(sessionFile);
  let lastEventAt = new Date(saved?.lastEventAt || Date.now());
  if (!saved?.lastEventAt) save({ lastEventAt: lastEventAt.toISOString() });
  const startOffset = restart && Number.isInteger(saved?.eventsOffset) ? saved.eventsOffset : null;
  let idle = false;
  const reviewerFile = path.join(dir, 'reviewer.json');
  const checkIdle = () => {
    if (idle) return;
    // Reading hunks, marking them seen and writing remarks change only reviewer.json, and send no event.
    // A Date keeps whole milliseconds only, so the time is rounded down to compare with lastEventAt.
    const changed = Math.floor(mtimeOf(reviewerFile));
    if (changed > lastEventAt.getTime()) {
      lastEventAt = new Date(changed);
      save({ lastEventAt: lastEventAt.toISOString() });
    }
    if (Date.now() - lastEventAt.getTime() < idleMs) return;
    idle = true;
    onIdle();
  };
  const stopEvents = watchEvents(eventsFile, (line) => {
    if (JSON.parse(line).type !== 'check') {
      lastEventAt = new Date();
      save({ lastEventAt: lastEventAt.toISOString() });
    }
    print(line);
  }, interval, startOffset, (eventsOffset) => save({ eventsOffset }));
  if (startOffset === null) save({ eventsOffset: fs.existsSync(eventsFile) ? fs.statSync(eventsFile).size : 0 });
  const timer = setInterval(checkIdle, interval);
  checkIdle();
  return () => {
    stopEvents();
    clearInterval(timer);
  };
}

function listReviews(root = stateRoot()) {
  const reviews = [];
  for (const owner of subdirectories(root)) {
    for (const repo of subdirectories(path.join(root, owner))) {
      for (const number of subdirectories(path.join(root, owner, repo))) {
        const dir = path.join(root, owner, repo, number);
        const review = readJson(path.join(dir, 'review.json'));
        if (!review) continue;
        const session = readJson(path.join(dir, 'session.json'));
        const { connected } = agentStatus(dir);
        reviews.push({
          owner, repo, number: Number(number), dir,
          title: review.pr?.title || '',
          state: review.remote?.state || 'open',
          session,
          agentConnected: connected,
          lastActivity: lastActivity(dir),
        });
      }
    }
  }
  return reviews;
}

// The time the agent or the reviewer last changed the review, or sent an event; session.json is left out, a restart writes it.
function lastActivity(dir) {
  const times = ['review.json', 'reviewer.json', 'events.jsonl'].map((file) => mtimeOf(path.join(dir, file)));
  return new Date(Math.max(...times)).toISOString();
}

// Get the time a file last changed, in milliseconds, or 0 when it does not exist.
function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

// Delete a review: first its worktree, through git, then its directory. A main clone is never removed, and a review
// whose agent runs is kept. When git refuses, for example over uncommitted changes, the error says why and nothing is deleted.
function removeReview(dir) {
  if (agentStatus(dir).connected) throw new Error('The agent of this review is running. Stop it first.');
  const worktree = readJson(path.join(dir, 'session.json'))?.worktree || readJson(path.join(dir, 'review.json'))?.pr?.localPath;
  if (worktree && fs.existsSync(worktree)) {
    const git = (...args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', stdio: 'pipe' }).trim();
    try {
      const [gitDir, commonDir] = git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir').split('\n');
      if (gitDir !== commonDir) execFileSync('git', ['--git-dir', commonDir, 'worktree', 'remove', worktree], { encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      throw new Error(String(error.stderr || error.message).trim(), { cause: error });
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

// Write to a temporary file first, so the agent never reads a half-written file.
function writeAtomic(file, content) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content);
  fs.renameSync(temporary, file);
}

// Only a file that the pull request changes and keeps is served, so the page cannot read anything else on disk.
function changedFile(dir, asked) {
  const review = readJson(path.join(dir, 'review.json'));
  const hunk = review?.hunks.find((candidate) => candidate.file === asked && candidate.status !== 'removed');
  return hunk ? { path: hunk.file, localPath: review.pr?.localPath } : null;
}

function revealInFolder(file) {
  const [command, args] = process.platform === 'darwin' ? ['open', ['-R', file]]
    : process.platform === 'win32' ? ['explorer', [`/select,${file}`]]
    : ['xdg-open', [path.dirname(file)]];
  return new Promise((resolve, reject) => execFile(command, args, (error) => (error ? reject(error) : resolve())));
}

// True while an agent's watch process runs for any review; reads only the small session.json files.
function anyAgentConnected(root = stateRoot()) {
  for (const owner of subdirectories(root)) {
    for (const repo of subdirectories(path.join(root, owner))) {
      for (const number of subdirectories(path.join(root, owner, repo))) {
        const pid = readJson(path.join(root, owner, repo, number, 'session.json'))?.watcherPid;
        if (pid && isRunning(pid)) return true;
      }
    }
  }
  return false;
}

// The verdict of the reviewer's last final review that GitHub accepted, as the large button of that PR's page shows it:
// null once a new round started, by the reviewer or because the PR's head commit changed since that review.
// Keep it in line with postedReview and startRoundOnNewCommits in app/utils/posting.js; the page cannot load this file.
function stackPostedVerdict(review, reviewer) {
  const sent = (reviewer.sent || []).filter((event) => event.type === 'post' && event.kind === 'final');
  const accepted = sent.filter((event) => (review?.posts || []).some((post) => post.eventId === event.id && post.status === 'posted'));
  const last = accepted.at(-1);
  if (!last || last.id === reviewer.reopenedAfter || last.headSha !== review.pr?.headSha) return null;
  // A post from before posts kept their payload, without a saved verdict, still counts as posted.
  return last.payload?.verdict || reviewer.verdict || 'posted';
}

// What the stack bar shows for each PR: whether it has a review, how far the reviewer is, and the verdict of a posted review.
function stackStatus(owner, repo, numbers, root = stateRoot()) {
  return numbers.filter((number) => /^\d+$/.test(String(number))).map((number) => {
    const dir = path.join(root, owner, repo, String(number));
    const review = readJson(path.join(dir, 'review.json'));
    const reviewer = readJson(path.join(dir, 'reviewer.json')) || {};
    const hunkIds = new Set((review?.hunks || []).map((hunk) => hunk.id));
    const watcherPid = readJson(path.join(dir, 'session.json'))?.watcherPid;
    const criteria = {};
    for (const ticket of review?.context?.tickets || []) {
      for (const criterion of ticket.acceptanceCriteria || []) criteria[criterion.id] = criterion.verdict;
    }
    return {
      number,
      page: `/${owner}/${repo}/${number}`,
      hasReview: Boolean(review),
      preparing: Boolean(readPreparing(dir)),
      agentConnected: Boolean(watcherPid && isRunning(watcherPid)),
      hunks: hunkIds.size,
      seen: (reviewer.seen || []).filter((id) => hunkIds.has(id)).length,
      remarks: (reviewer.remarks || []).length,
      posted: review ? stackPostedVerdict(review, reviewer) : null,
      criteria,
    };
  });
}

// The agent writes the question it waits on into every review it handles, so each review page can show it.
function setWaiting(dirs, question) {
  for (const dir of dirs) {
    if (question === null) fs.rmSync(path.join(dir, 'waiting'), { force: true });
    else writeAtomic(path.join(dir, 'waiting'), JSON.stringify({ question, since: new Date().toISOString() }) + '\n');
  }
}

function readWaiting(dir) {
  return readJson(path.join(dir, 'waiting'));
}

// The step the agent works on while it prepares this review, or null when it does not prepare it.
// The file may be empty: the agent prepares it without naming a step. `from` is the PR number of the review
// whose page started this one with start-review.
function readPreparing(dir) {
  const file = path.join(dir, 'preparing');
  if (!fs.existsSync(file)) return null;
  const data = readJson(file);
  return { step: data?.step || null, since: data?.since || null, ...(Number.isInteger(data?.from) && { from: data.from }) };
}

// A new step keeps `from`, so the page shows the agent of that review until this review has a watch of its own.
function setPreparing(dir, step) {
  if (step === null) return fs.rmSync(path.join(dir, 'preparing'), { force: true });
  const from = readPreparing(dir)?.from;
  writeAtomic(path.join(dir, 'preparing'), JSON.stringify({ step, since: new Date().toISOString(), ...(from && { from }) }) + '\n');
}

// Whether an agent watches this review, the question the agent waits on,
// whether the agent still prepares the review, and the session to resume when no agent runs.
// Until a review that another review's page started has a watch of its own, the agent of that other review stands in.
function agentStatus(dir) {
  const preparing = readPreparing(dir);
  let session = readJson(path.join(dir, 'session.json'));
  const live = (candidate) => Boolean(candidate?.watcherPid && isRunning(candidate.watcherPid));
  if (!live(session) && preparing?.from) session = readJson(path.join(path.dirname(dir), String(preparing.from), 'session.json'));
  return {
    session: session ? { sessionId: session.sessionId || null, cwd: session.cwd || null } : null,
    connected: live(session),
    waiting: readWaiting(dir),
    preparing,
  };
}

module.exports = { removeReview, stackStatus, setWaiting, readWaiting, readPreparing, setPreparing, agentStatus, stateRoot, reviewDir, writeSession, readJson, isRunning, watchEvents, watchReview, listReviews, anyAgentConnected, writeAtomic, changedFile, revealInFolder };
