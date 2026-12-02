#!/usr/bin/env node
// Usage:
//   node review-data.js dir <owner>/<repo> <pr-number>   Create and print the review directory.
//   node review-data.js hunks <diff-file> <review-file> [--whole <path>]...
//                                                        Write the hunks of a unified diff into review.json, keeping
//                                                        the explanations of hunks that did not change. Each file
//                                                        passed with --whole, in this or an earlier run, or listed in
//                                                        generated.files, becomes one hunk.
//   node review-data.js generated <diff-file> <root>     Print the generated files of a diff as JSON, found by signal. The root
//                                                        holds the head version of the files at their repo paths.
//   node review-data.js check <review-file> [--diff <diff-file>]
//                                                        Check that every hunk is in a flow or in "notInAnyFlow",
//                                                        and that every comment has its line and the hunk of that line.
//                                                        With --diff, also check that the hunks of review.json are
//                                                        the hunks of that diff.
//   node review-data.js since <review-file> [<old-diff> <new-diff> [<since-diff>]]
//                                                        Write changesSince.from and to for the user's newest submitted
//                                                        review and print "from <commit>", or remove changesSince and
//                                                        print "none". With the PR's diff at that commit and now, also
//                                                        write and print the files changed or moved since then, and
//                                                        write the hunks changed since then, each with its lines of the
//                                                        diff from that commit to the head commit.
//   node review-data.js stack <owner>/<repo> <pr-number> Print the stack of a PR as JSON, or "null" when it is in no stack.
//                                                        Exit 3 and print the split when the branches above it split.
//   node review-data.js own-diff <clone> <old-head> <first-subject>
//                                                        Print the diff of a PR's own commits from before a rebase,
//                                                        found by the subject of its first commit.
//   node review-data.js waiting <question> <review-dir>...
//                                                        Show the question the agent waits on in each review page.
//   node review-data.js answered <review-dir>...         Remove that question from each review page.
//   node review-data.js preparing <review-dir> "<step>"  Show in the review page that the agent still prepares the review,
//                                                        and what it does now.
//   node review-data.js prepared <review-dir>            Remove that notice from the review page.
//   node review-data.js checked <review-dir>             Record that the hunks of the PR's head commit (pr.headSha) went
//                                                        through steps 3 to 5, in checkedSha.
//   node review-data.js list                             Print the reviews that are not deleted, with their page URL
//                                                        while the review server runs.
//   node review-data.js watch <review-dir> [--worktree <path>] [--idle-minutes <n>] [--restart | --resume]
//                                                        Record this session in session.json, then print each new
//                                                        event in events.jsonl as an "EVENT <json>" line until stopped.
//                                                        Exit 4 when another running process watches this review.
//                                                        When no event other than "check" came and reviewer.json did
//                                                        not change for <n> minutes (default 30), it prints "IDLE"
//                                                        and exits 0.
//                                                        With --restart, which an agent uses only to restart a watch
//                                                        that ended, it also prints the events written while no
//                                                        watch ran, keeps the time of the last such event or change
//                                                        and prints "IDLE" at once when it is older than the limit. With
//                                                        --resume, which an agent uses when it resumes a review, it
//                                                        also prints the events written while no watch ran, with a
//                                                        fresh limit. Without either, it starts at the end of
//                                                        events.jsonl with a fresh limit.
//   node review-data.js static <review-dir> <out-file>   Write the review page with the review.json of <review-dir> as
//                                                        one HTML file that opens without the review server. The page
//                                                        has no agent: no questions, no longer explanations, no posts.
//                                                        It needs only the committed assets/review-page.html.
//   node review-data.js shell [<out-file>]               Write assets/review-page.html from the local build; the build
//                                                        script runs it.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFileSync, spawn } = require('child_process');
const { fromGitHubStack, fromBranches, approvedBy } = require('./stack.js');
const { ownDiff } = require('./own-diff.js');
const { sourceHash } = require('./build-stamp.js');

const { stateRoot, reviewDir, writeSession, readJson, isRunning, watchReview, listReviews, setWaiting, setPreparing, writeAtomic } = require('./reviews.js');

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

// Ask Git for the path of every file in the diff, in order. Git unquotes paths with spaces, quotes and
// non-ASCII characters. `git apply` lists only the new path of a rename, so a second run on the reversed
// diff gives the old one. Returns null when Git is missing or fails, or lists another number of files.
function gitPaths(text, expected) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-pr-review-'));
  try {
    const list = (reverse) => {
      const args = ['apply', ...(reverse ? ['-R'] : []), '--numstat', '-z'];
      const out = execFileSync('git', args, { cwd, input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
      const parts = out.split('\0');
      parts.pop();
      // Each file is `added\tdeleted\tpath`, and Git ends the path with the NUL.
      const files = parts.map((entry) => entry.split('\t').slice(2).join('\t'));
      // The reversed diff lists its files in reverse order.
      return reverse ? files.reverse() : files;
    };
    const paths = list(false);
    const oldPaths = list(true);
    return paths.length === expected && oldPaths.length === expected ? { paths, oldPaths } : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function parseDiff(text, whole = new Set()) {
  const blocks = text.split('\n').filter((line) => line.startsWith('diff --git ')).length;
  const git = blocks ? gitPaths(text, blocks) : null;
  if (blocks && !git) process.stderr.write('warning: git could not list the diff paths, using the diff headers\n');
  let blockIndex = 0;
  const hunks = [];
  let file = null;
  let current = null;

  const finishFile = () => {
    // A rename, mode change or binary file has no hunk, but it is still a change the reviewer must see.
    if (file && !file.hasHunks) {
      hunks.push({ file: file.path, oldFile: file.oldPath, status: file.status, binary: file.binary, lines: [] });
    }
  };

  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      finishFile();
      const match = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      // A quoted header does not match; the fallback then keeps the raw header text as the file name.
      const [oldPath, newPath] = git ? [git.oldPaths[blockIndex], git.paths[blockIndex]]
        : match ? [match[1], match[2]] : [line.slice('diff --git '.length), line.slice('diff --git '.length)];
      blockIndex++;
      file = { oldPath, path: newPath, status: 'modified', hasHunks: false, binary: false };
      current = null;
    } else if (!file) {
      continue;
    } else if (line.startsWith('new file mode')) {
      file.status = 'added';
    } else if (line.startsWith('deleted file mode')) {
      file.status = 'removed';
    } else if (line.startsWith('rename from ')) {
      file.status = 'renamed';
    } else if (line.startsWith('Binary files ')) {
      file.binary = true;
    } else if (HUNK_HEADER.test(line)) {
      const [, oldStart, oldLines, newStart, newLines, context] = HUNK_HEADER.exec(line);
      current = {
        file: file.path,
        oldFile: file.oldPath,
        status: file.status,
        oldStart: Number(oldStart),
        oldLines: oldLines === undefined ? 1 : Number(oldLines),
        newStart: Number(newStart),
        newLines: newLines === undefined ? 1 : Number(newLines),
        context: context.trim(),
        header: line,
        lines: [],
      };
      file.hasHunks = true;
      hunks.push(current);
    } else if (current && /^[ +\-\\]/.test(line)) {
      current.lines.push(line);
    }
  }
  finishFile();
  return assignIds(joinWhole(hunks, whole).map(({ header, ...hunk }) => hunk));
}

// A file the reviewer checks as one unit keeps one hunk. Each later hunk's header stays in the lines,
// so the review page can number the lines after a gap.
function joinWhole(hunks, whole) {
  const joined = new Map();
  return hunks.filter((hunk) => {
    if (!whole.has(hunk.file) || !hunk.header) return true;
    const first = joined.get(hunk.file);
    if (!first) {
      joined.set(hunk.file, hunk);
      return true;
    }
    first.lines.push(hunk.header, ...hunk.lines);
    first.oldLines = hunk.oldStart + hunk.oldLines - first.oldStart;
    first.newLines = hunk.newStart + hunk.newLines - first.newStart;
    return false;
  });
}


// The ID depends on the file and the changed content only, so a hunk keeps its ID when other hunks
// move it to another line number, and gets a new ID when its own content changes.
function assignIds(hunks) {
  const seen = new Map();
  return hunks.map((hunk) => {
    const content = [hunk.file, hunk.status, ...hunk.lines].join('\n');
    const base = crypto.createHash('sha1').update(content).digest('hex').slice(0, 12);
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    return { id: count === 0 ? base : `${base}-${count}`, ...hunk };
  });
}

// A hunk of a file that moved keeps the ID it had before, so it keeps its explanation, its place in the flows and the
// reviewer's state. Only a file with no hunk left at its old path moved; the same file is a hunk that kept its ID in an
// earlier run. Lines that more than one hunk has, or no lines at all (a binary file, a rename), cannot tell which hunk is
// which, so those hunks get no old ID.
function keepMovedIds(hunks, previous) {
  const ids = new Set(hunks.map((hunk) => hunk.id));
  const previousIds = new Set(previous.map((hunk) => hunk.id));
  const fresh = hunks.filter((hunk) => !previousIds.has(hunk.id));
  if (!fresh.length) return hunks;
  const files = new Set(hunks.map((hunk) => hunk.file));
  const groups = new Map();
  const group = (hunk) => {
    const key = hunk.lines.join('\n');
    if (!groups.has(key)) groups.set(key, { gone: [], fresh: [] });
    return groups.get(key);
  };
  previous.filter((hunk) => !ids.has(hunk.id) && hunk.lines.length).forEach((hunk) => group(hunk).gone.push(hunk));
  fresh.filter((hunk) => hunk.lines.length).forEach((hunk) => group(hunk).fresh.push(hunk));
  const moved = new Map();
  for (const { gone, fresh: [hunk, ...others] } of groups.values()) {
    if (gone.length === 1 && hunk && !others.length && (gone[0].file === hunk.file || !files.has(gone[0].file))) moved.set(hunk, gone[0].id);
  }
  return hunks.map((hunk) => (moved.has(hunk) ? { ...hunk, id: moved.get(hunk) } : hunk));
}

// Get the whole files with the new path of each whole file that moved, so its one hunk is not split and keeps its ID.
function movedWholeFiles(text, whole, previous) {
  const files = new Set(parseDiff(text).map((hunk) => hunk.file));
  const gone = previous.filter((hunk) => whole.has(hunk.file) && !files.has(hunk.file));
  if (!gone.length) return whole;
  const goneIds = new Set(gone.map((hunk) => hunk.id));
  const joined = parseDiff(text, files).filter((hunk) => !whole.has(hunk.file));
  const moved = keepMovedIds(joined, gone).filter((hunk) => goneIds.has(hunk.id)).map((hunk) => hunk.file);
  return new Set([...whole, ...moved]);
}

// An unchanged hunk keeps its ID (see assignIds and keepMovedIds), so it also keeps its explanation across a resume.
function mergeHunks(hunks, previous) {
  const old = new Map(previous.map((hunk) => [hunk.id, hunk]));
  return keepMovedIds(hunks, previous).map((hunk) => {
    const kept = old.get(hunk.id);
    return kept ? { ...hunk, explanation: kept.explanation, explanationMore: kept.explanationMore } : hunk;
  });
}

function count(hunk, sign) { return hunk.lines.filter((line) => line[0] === sign).length; }

const STACK_VERDICTS = ['fixed', 'worse', 'untouched', 'not-checked'];

function checkStack(review) {
  const { stack } = review;
  if (!stack) return [];
  const problems = [];
  const prs = stack.prs || [];
  if (prs.length < 2) problems.push('stack has fewer than 2 PRs, leave the stack field out');
  if (prs.length >= 2 && !prs.some((pr) => Number(pr.number) === Number(review.pr?.number))) problems.push(`stack.prs does not hold PR ${review.pr?.number}`);
  for (const field of ['coverage', 'outsideTickets']) {
    if (stack[field] && !stack[field].length) problems.push(`stack.${field} is empty, leave it out`);
  }
  // Each finding says what the agent found in the other PRs, so a missing take never reads as "nothing found".
  for (const finding of review.findings || []) {
    const verdict = finding.stack?.verdict;
    if (!verdict) problems.push(`finding ${finding.id} has no stack verdict`);
    else if (!STACK_VERDICTS.includes(verdict)) problems.push(`finding ${finding.id} has the unknown stack verdict ${verdict}`);
    else if (['fixed', 'worse'].includes(verdict) && !finding.stack.pr) problems.push(`finding ${finding.id} is ${verdict} in the stack but names no pr`);
  }
  return problems;
}

// A resolved comment, by anyone, and every posted comment of the user get the AI's take on whether it is fixed, so a
// missing take never reads as "nothing to say". A comment by others that is still open needs one only after new commits.
function checkFixes(review) {
  return [
    ...(review.reviewComments || []).filter((comment) => comment.resolved && !comment.fix).map((comment) => `comment ${comment.id} is resolved but has no fix`),
    ...(review.ownRemarks || []).filter((own) => own.state === 'posted' && !own.fix).map((own) => `own comment ${own.id} is posted but has no fix`),
  ];
}

// GitHub counts a LEFT line in the old file and a RIGHT line in the new file.
function hunkAtLine(hunks, file, line, side) {
  const [start, lines] = side === 'LEFT' ? ['oldStart', 'oldLines'] : ['newStart', 'newLines'];
  return hunks.find((hunk) => hunk.file === file && hunk[start] <= line && line < hunk[start] + hunk[lines]);
}

// A comment without its line or hunk shows on the whole PR instead of on its code.
function checkComments(review) {
  const hunks = review.hunks || [];
  const problems = [];
  const comments = [
    ...(review.reviewComments || []).map((comment) => ['comment', comment]),
    ...(review.ownRemarks || []).map((own) => ['own comment', own]),
  ];
  for (const [kind, comment] of comments) {
    // An outdated comment has no line in the current diff, and a comment on a whole file has none at all.
    if (comment.line == null && !comment.outdated && comment.subjectType?.toUpperCase() !== 'FILE') problems.push(`comment: ${kind} ${comment.id} has no line`);
    const hunk = comment.line != null ? hunkAtLine(hunks, comment.path, comment.line, comment.side) : null;
    if (hunk && hunk.id !== comment.hunkId) problems.push(`comment: ${kind} ${comment.id} is in hunk ${hunk.id}, but its hunkId is ${comment.hunkId ?? 'null'}`);
  }
  return problems;
}

// A criterion that is not met needs one finding for the whole PR; a finding for any other verdict is stale.
function checkCriteria(review) {
  const verdicts = new Map();
  for (const ticket of review.context?.tickets || []) {
    for (const criterion of ticket.acceptanceCriteria || []) verdicts.set(criterion.id, criterion.verdict);
  }
  const findings = (review.findings || []).filter((finding) => finding.rule === 'acceptance-criteria' && finding.hunkId == null);
  // The ID must end at a non-alphanumeric character, so WX-42#1 does not match a title that starts with WX-42#10.
  const idOf = (finding) => [...verdicts.keys()].find((id) => new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`).test(String(finding.title)));
  const problems = [];
  for (const [id, verdict] of verdicts) {
    if (verdict === 'not-met' && !findings.some((finding) => idOf(finding) === id)) problems.push(`${id} is not met but has no finding for the whole PR`);
  }
  for (const finding of findings) {
    const id = idOf(finding);
    if (id && verdicts.get(id) !== 'not-met') problems.push(`${id} has a finding but is ${verdicts.get(id)}`);
  }
  return problems;
}

const GENERATED_REASONS = new Set(['gitattributes', 'generator-list', 'header', 'name', 'confirmed']);

// The hunk IDs of the files in the generated group.
function generatedHunkIds(review) {
  const paths = new Set((review.generated?.files || []).map((file) => file.path));
  return review.hunks.filter((hunk) => paths.has(hunk.file)).map((hunk) => hunk.id);
}

function checkGenerated(review) {
  if (!review.generated) return [];
  const problems = [];
  const hunkIds = new Set(review.hunks.map((hunk) => hunk.id));
  const filesInDiff = new Set(review.hunks.map((hunk) => hunk.file));
  const whole = new Set(review.wholeFiles || []);
  for (const { path: file, reason } of review.generated.files || []) {
    if (!filesInDiff.has(file)) problems.push(`generated: ${file} is not a file in the diff`);
    if (!GENERATED_REASONS.has(reason)) problems.push(`generated: ${file} has the unknown reason "${reason}"`);
    if (filesInDiff.has(file) && !whole.has(file)) problems.push(`generated: ${file} is not in wholeFiles; run hunks again`);
  }
  const grouped = new Set(generatedHunkIds(review));
  const hunkFile = new Map(review.hunks.map((hunk) => [hunk.id, hunk.file]));
  for (const id of review.notInAnyFlow || []) {
    if (grouped.has(id)) problems.push(`generated: hunk ${id} of ${hunkFile.get(id)} is in notInAnyFlow; the group holds it`);
  }
  for (const id of review.generated.sourceHunkIds || []) {
    if (!hunkIds.has(id)) problems.push(`generated: sourceHunkIds has ${id}, which is not a hunk`);
  }
  return problems;
}

function checkFlows(review) {
  const hunkIds = new Set(review.hunks.map((hunk) => hunk.id));
  const placed = new Set([...(review.notInAnyFlow || []), ...generatedHunkIds(review)]);
  const withoutWhy = [];
  for (const flow of review.flows || []) {
    for (const step of flow.steps) {
      placed.add(step.hunkId);
      if (!step.why || !step.why.trim()) withoutWhy.push(`${flow.id}:${step.hunkId}`);
    }
  }
  return {
    stack: checkStack(review),
    criteria: checkCriteria(review),
    fixes: checkFixes(review),
    missing: [...hunkIds].filter((id) => !placed.has(id)),
    unknown: [...placed].filter((id) => !hunkIds.has(id)),
    withoutWhy,
  };
}

// Compare the hunks of review.json with those of the diff, split in hunks the way `hunks` splits it. A hunk of a moved
// file keeps its ID, so the file must match too.
function checkDiff(review, diffText) {
  const hunks = review.hunks || [];
  const expected = keepMovedIds(parseDiff(diffText, new Set(review.wholeFiles || [])), hunks);
  const key = (hunk) => `${hunk.id} ${hunk.file}`;
  const have = new Set(hunks.map(key));
  const want = new Set(expected.map(key));
  return [
    ...expected.filter((hunk) => !have.has(key(hunk))).map((hunk) => `hunk ${hunk.id} of ${hunk.file} is not in review.json; run hunks again`),
    ...hunks.filter((hunk) => !want.has(key(hunk))).map((hunk) => `hunk ${hunk.id} is not in the diff; run hunks again`),
  ];
}

// The user's newest review submitted on GitHub: a re-review shows and checks the changes since its commit. The review page
// picks the same review in newestOwnReview (app/utils/panels.js).
function newestOwnReview(review) {
  const login = review.viewer?.login;
  const own = (review.reviews || []).filter((entry) => login && entry.author === login && entry.commitId);
  return own.reduce((newest, entry) => (!newest || entry.submittedAt > newest.submittedAt ? entry : newest), null);
}

// The files of the new diff with a hunk that the old diff does not have, or that moved: changed or moved since the old
// diff. Both diffs are split with the same whole files, so an unchanged hunk has the same ID in both. `renames` maps each
// path of the since diff that moved to its path before.
function changedFiles(old, next, renames) {
  const oldById = new Map(old.map((hunk) => [hunk.id, hunk]));
  const oldPaths = new Set(old.map((hunk) => hunk.file));
  const files = new Map();
  for (const hunk of next) {
    const before = oldById.get(hunk.id);
    if (before?.file === hunk.file) continue;
    const entry = files.get(hunk.file) || { path: hunk.file };
    // A file that the PR adds has no rename in the PR's diff, so the since diff or a moved hunk gives where it was. A rename
    // that the old diff did not have yet moved the file since then, from where the old diff had it.
    const previousPath = renames.get(hunk.file) || before?.file
      || (hunk.oldFile !== hunk.file && !oldPaths.has(hunk.file) ? old.find((other) => other.oldFile === hunk.oldFile)?.file || hunk.oldFile : null);
    if (previousPath && !entry.previousPath) entry.previousPath = previousPath;
    files.set(hunk.file, entry);
  }
  // A file that only lost a hunk changed too, for example when the author reverted a part the reviewer asked about.
  const nextIds = new Set(next.map((hunk) => hunk.id));
  const nextPaths = new Set(next.map((hunk) => hunk.file));
  for (const hunk of old) if (!nextIds.has(hunk.id) && nextPaths.has(hunk.file) && !files.has(hunk.file)) files.set(hunk.file, { path: hunk.file });
  return [...files.values()];
}

// The hunks of the new diff that the old diff does not have, each with the parts of the since diff (from the review
// commit to the head commit) whose lines in the head commit overlap its own; {} when no part does.
function sinceHunks(old, next, sinceParts) {
  const oldIds = new Set(old.map((hunk) => hunk.id));
  const parts = sinceParts.filter((part) => part.lines.length);
  // A part that only removes lines has no line in the head commit; it sits after line newStart.
  const last = (start, count) => start + Math.max(count, 1) - 1;
  const result = {};
  for (const hunk of next) {
    if (oldIds.has(hunk.id)) continue;
    const start = hunk.newStart || 0;
    const end = last(start, hunk.newLines || 0);
    const overlap = parts.filter((part) => part.file === hunk.file && part.newStart <= end && last(part.newStart, part.newLines) >= start);
    if (!overlap.length) {
      result[hunk.id] = {};
      continue;
    }
    const [first, final] = [overlap[0], overlap.at(-1)];
    // Several parts join with the header line that a --whole file keeps between its parts.
    const lines = overlap.flatMap((part, index) => [...(index ? [`@@ -${part.oldStart},${part.oldLines} +${part.newStart},${part.newLines} @@`] : []), ...part.lines]);
    result[hunk.id] = { oldStart: first.oldStart, oldLines: final.oldStart + final.oldLines - first.oldStart, newStart: first.newStart, newLines: final.newStart + final.newLines - first.newStart, lines };
  }
  return result;
}

// Write changesSince.from and to for the newest own review, or remove changesSince when there is none. With both diffs,
// also write the changed files. The agent's summaries stay only when nothing changed since it wrote them.
function writeSince(reviewFile, diffs) {
  const review = JSON.parse(fs.readFileSync(reviewFile, 'utf8'));
  const newest = newestOwnReview(review);
  const before = review.changesSince;
  if (!newest) {
    delete review.changesSince;
    writeAtomic(reviewFile, JSON.stringify(review) + '\n');
    console.log('none');
    return;
  }
  const same = before?.from === newest.commitId && before?.to === review.pr.headSha;
  const since = same ? { ...before } : { from: newest.commitId, to: review.pr.headSha };
  if (diffs) {
    const whole = new Set(review.wholeFiles || []);
    const old = parseDiff(fs.readFileSync(diffs[0], 'utf8'), whole);
    const parsed = parseDiff(fs.readFileSync(diffs[1], 'utf8'), whole);
    // A hunk that only moved since the review has its ID of the old diff, so it counts as unchanged. The keys of `hunks`
    // are the IDs that `hunks` gave review.json, which can differ when the hunk changed before it moved.
    const next = keepMovedIds(parsed, old);
    const inReview = keepMovedIds(parsed, review.hunks || []);
    const reviewIds = new Map(next.map((hunk, index) => [hunk.id, inReview[index].id]));
    const sinceParts = diffs[2] ? parseDiff(fs.readFileSync(diffs[2], 'utf8')) : [];
    const renames = new Map(sinceParts.filter((part) => part.status === 'renamed').map((part) => [part.file, part.oldFile]));
    const summaries = new Map((since.files || []).map((file) => [file.path, file.summary]));
    since.files = changedFiles(old, next, renames).map((file) => (summaries.get(file.path) ? { ...file, summary: summaries.get(file.path) } : file));
    since.hunks = Object.fromEntries(Object.entries(sinceHunks(old, next, sinceParts)).map(([id, lines]) => [reviewIds.get(id), lines]));
  }
  review.changesSince = since;
  writeAtomic(reviewFile, JSON.stringify(review) + '\n');
  if (!diffs) console.log(`from ${since.from}`);
  else since.files.forEach((file) => console.log(file.previousPath ? `${file.path} (moved from ${file.previousPath})` : file.path));
}

// List the problems of changesSince: a stale `from`, files that are not in the diff or have no summary, and hunks that
// are not hunks.
function checkSince(review) {
  const changes = review.changesSince;
  if (!changes) return [];
  const problems = [];
  if (changes.files?.length && !changes.summary?.trim()) problems.push('since: changesSince has files but no summary');
  if (changes.from !== newestOwnReview(review)?.commitId) problems.push('since: changesSince.from is not the commit of the newest review by the user; run since again');
  const filesInDiff = new Set((review.hunks || []).map((hunk) => hunk.file));
  for (const file of changes.files || []) {
    if (!filesInDiff.has(file.path)) problems.push(`since: ${file.path} is not a file in the diff; run since again`);
    else if (!file.summary?.trim()) problems.push(`since: ${file.path} has no summary`);
  }
  const hunkIds = new Set((review.hunks || []).map((hunk) => hunk.id));
  for (const id of Object.keys(changes.hunks || {})) if (!hunkIds.has(id)) problems.push(`since: hunks has ${id}, which is not a hunk; run since again`);
  return problems;
}

function gh(...args) {
  return JSON.parse(execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}

function readStack(repository, number) {
  const pull = gh(`repos/${repository}/pulls/${number}`);
  let stack;
  if (pull.stack) {
    const githubStack = gh(`repos/${repository}/stacks/${pull.stack.number}`);
    const pulls = githubStack.pull_requests.map((pr) => (pr.number === pull.number ? pull : gh(`repos/${repository}/pulls/${pr.number}`)));
    stack = fromGitHubStack(githubStack, pulls);
  } else {
    stack = fromBranches(Number(number), gh('--paginate', '--slurp', `repos/${repository}/pulls?state=open&per_page=100`).flat());
  }
  // A split above a base names no single stack: the agent asks which one, as references/stack.md says.
  if (!stack || stack.split) return stack;
  const login = gh('user').login;
  // Only an open PR needs it: the stack bar shows a merged or closed PR as such.
  for (const pr of stack.prs) pr.approved = pr.state === 'open' && approvedBy(gh('--paginate', '--slurp', `repos/${repository}/pulls/${pr.number}/reviews?per_page=100`).flat(), login);
  return stack;
}

// Reads `<review-dir> [--worktree <path>] [--idle-minutes <n>] [--restart | --resume]`; returns null when the arguments do not fit.
function parseWatchArgs(args) {
  const [dir, ...flags] = args;
  const parsed = { dir, worktree: null, idleMinutes: undefined, restart: false, resume: false };
  if (!dir) return null;
  for (let i = 0; i < flags.length; i += 1) {
    if (flags[i] === '--restart') parsed.restart = true;
    else if (flags[i] === '--resume') parsed.resume = true;
    else if (flags[i] === '--worktree' && flags[i + 1]) parsed.worktree = flags[++i];
    else if (flags[i] === '--idle-minutes' && Number(flags[i + 1]) > 0) parsed.idleMinutes = Number(flags[++i]);
    else return null;
  }
  return parsed.restart && parsed.resume ? null : parsed;
}

const OUTPUT = path.join(__dirname, '..', '.output');

// The built page has no index.html, because the server writes it. Start the server on a free port, read the page and stop it.
async function readShell() {
  const port = await new Promise((resolve) => {
    const server = require('net').createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = server.address();
      server.close(() => resolve(free));
    });
  });
  // Nitro reads NITRO_PORT and NITRO_HOST before PORT and HOST, so a value in the user's environment must not move the server.
  const { NITRO_PORT, NITRO_HOST, ...env } = process.env;
  const child = spawn(process.execPath, [path.join(OUTPUT, 'server', 'index.mjs')], {
    stdio: 'ignore',
    env: { ...env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port) },
  });
  // A Ctrl-C during the wait must not leave the server running.
  const stop = () => {
    child.kill();
    process.exit(130);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    for (const end = Date.now() + 15000; Date.now() < end;) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`);
        if (response.ok) return await response.text();
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error('the review server did not start; build the page first with pnpm build');
  } finally {
    child.kill();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

// The parts of the static page that differ per review; `shell` writes them as these markers, `static` fills them in.
const DATA_MARK = '__GUIDED_REVIEW_DATA__';
const PATH_MARK = '__GUIDED_REVIEW_PATH__';

// Turn the page the review server serves into one HTML file with every script and style in it, and markers for the
// review data, so a static page needs neither the server nor its packages.
// A browser does not load a module script from a file:// page, so every built script goes into the page as a data: URL
// in the import map, and the scripts import each other by those names. The CSS goes into one style element.
function pageShell(shell) {
  const assets = path.join(OUTPUT, 'public', '_nuxt');
  const files = fs.readdirSync(assets);
  const scripts = new Set(files.filter((file) => file.endsWith('.js')));
  const entry = shell.match(/"#entry":"\/_nuxt\/([\w.-]+\.js)"/)?.[1];
  if (!entry || !shell.includes('window.__NUXT__={};')) throw new Error('the built page does not have the expected form; build the page again');
  const imports = {};
  for (const file of scripts) {
    const code = fs.readFileSync(path.join(assets, file), 'utf8')
      .replace(/(["'`])\.\/([\w.-]+\.js)\1/g, (match, quote, name) => (scripts.has(name) ? `${quote}_nuxt/${name}${quote}` : match))
      // The preload links point to files that are not there; the scripts are in the import map already.
      .replace(/__vite__mapDeps\(\[[\d,]*\]\)/g, '[]');
    imports[`_nuxt/${file}`] = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  }
  imports['#entry'] = imports[`_nuxt/${entry}`];
  // The error pages bring their own CSS for the whole page, so only the CSS of the app goes in.
  const css = files.filter((file) => file.endsWith('.css') && !file.startsWith('error-')).sort((a, b) => Number(b.startsWith('entry.')) - Number(a.startsWith('entry.')))
    .map((file) => fs.readFileSync(path.join(assets, file), 'utf8')).join('\n');
  const favicon = `data:image/svg+xml;base64,${fs.readFileSync(path.join(OUTPUT, 'public', 'favicon.svg')).toString('base64')}`;
  const head = [
    `<style>${css}</style>`,
    `<script>window.__GUIDED_REVIEW_STATIC__=${DATA_MARK}</script>`,
    `<script type="importmap">${JSON.stringify({ imports })}</script>`,
    '<script type="module">import "#entry"</script>',
  ].join('');
  return shell
    .replace(/<script type="importmap">.*?<\/script>/, '')
    .replace(/<link rel="(?:modulepreload|prefetch|stylesheet)"[^>]*>/g, '')
    .replace(/<script type="module" src="[^"]*"[^>]*><\/script>/, '')
    .replace('href="/favicon.svg"', `href="${favicon}"`)
    // The router takes the route of the page from here, because the file:// address names no PR.
    .replace('window.__NUXT__={};', () => `window.__NUXT__={path:${PATH_MARK}};`)
    // A function, so a "$" in the review is not read as a replacement pattern.
    .replace('</head>', () => `${head}</head>`);
}

// Fill in the review data of a shell from `pageShell`. Functions as replacements, so a "$" in the review stays as it is.
function fillShell(template, review) {
  const { owner, repo, number } = review.pr;
  if (!template.includes(DATA_MARK) || !template.includes(PATH_MARK)) throw new Error(`${SHELL} is not a page shell; build the page again`);
  // The path goes in first: the review data can hold the text of a marker, for example in the diff of this file.
  return template
    // The router takes the route of the page from here, because the file:// address names no PR.
    .replace(PATH_MARK, () => JSON.stringify(`/${owner}/${repo}/${number}`))
    .replace(DATA_MARK, () => JSON.stringify(review).replace(/</g, '\\u003c'));
}

const SHELL = path.join(__dirname, '..', 'assets', 'review-page.html');

// Write the page shell from the local build. The build runs this; the shell is committed, so `static` works without it.
async function writeShell(outFile = SHELL) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `<!-- sources: ${sourceHash()} -->\n${pageShell(await readShell())}`);
}

function writeStatic(dir, outFile) {
  const review = JSON.parse(fs.readFileSync(path.join(dir, 'review.json'), 'utf8'));
  fs.writeFileSync(outFile, fillShell(fs.readFileSync(SHELL, 'utf8'), review));
  console.log(outFile);
}

const GENERATED_NAMES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'composer.lock', 'Gemfile.lock', 'poetry.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum']);
const GENERATED_HEADER = /@generated|Code generated .* DO NOT EDIT|auto-generated|do not edit/i;

// Match a path against a gitattributes pattern. Not path.matchesGlob: it prints an experimental warning on Node 24.
function matchesPattern(candidate, pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const rest = pattern.slice(i);
    if (rest.startsWith('**/')) { source += '(?:.*/)?'; i += 2; }
    else if (rest.startsWith('**')) { source += '.*'; i += 1; }
    else if (pattern[i] === '*') source += '[^/]*';
    else if (pattern[i] === '?') source += '[^/]';
    else source += pattern[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`).test(candidate);
}

// Whether .gitattributes marks the file as generated. Every .gitattributes from the root down to the file's
// folder counts; a later line and a deeper file win.
function attributeGenerated(file, root) {
  const folders = path.dirname(file) === '.' ? [] : path.dirname(file).split('/');
  let result = null;
  for (let depth = 0; depth <= folders.length; depth++) {
    const base = folders.slice(0, depth).join('/');
    const attributes = path.join(root, base, '.gitattributes');
    if (!fs.existsSync(attributes)) continue;
    const relative = file.slice(base ? base.length + 1 : 0);
    for (const line of fs.readFileSync(attributes, 'utf8').split('\n')) {
      const [pattern, ...attrs] = line.trim().split(/\s+/);
      if (!pattern || pattern.startsWith('#')) continue;
      // A leading slash anchors the pattern to this folder, like a slash anywhere else in it.
      const matches = pattern.includes('/') ? matchesPattern(relative, pattern.replace(/^\//, '')) : matchesPattern(path.basename(relative), pattern);
      if (!matches) continue;
      for (const attr of attrs) {
        if (attr === 'linguist-generated' || attr === 'linguist-generated=true') result = base ? `${base}/.gitattributes` : '.gitattributes';
        else if (attr === '-linguist-generated' || attr === 'linguist-generated=false') result = null;
      }
    }
  }
  return result;
}

// Get the repo paths that the .openapi-generator/FILES lists name as generated, with the list each one is in.
// A list sits in the generator's output folder, so only the folders above a changed file can hold one for it.
function generatorListed(files, root) {
  const listed = new Map();
  // A PR that only removes files saves no head files, so the root may not exist.
  if (!fs.existsSync(root)) return listed;
  const read = new Set();
  for (const file of files) {
    const folders = path.dirname(file) === '.' ? [] : path.dirname(file).split('/');
    for (let depth = 0; depth <= folders.length; depth++) {
      const parent = folders.slice(0, depth).join('/');
      if (read.has(parent)) continue;
      read.add(parent);
      const list = path.posix.join(parent, '.openapi-generator/FILES');
      if (!fs.existsSync(path.join(root, list))) continue;
      for (const line of fs.readFileSync(path.join(root, list), 'utf8').split('\n')) {
        if (line.trim()) listed.set(path.posix.join(parent, line.trim()), list);
      }
    }
  }
  return listed;
}

// Whether the first 5 lines of the head version name the file as generated; 4 KB holds them.
function headerGenerated(file, root) {
  const head = path.join(root, file);
  if (!fs.existsSync(head) || !fs.statSync(head).isFile()) return false;
  const buffer = Buffer.alloc(4096);
  const descriptor = fs.openSync(head, 'r');
  try {
    const length = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    return GENERATED_HEADER.test(buffer.toString('utf8', 0, length).split('\n').slice(0, 5).join('\n'));
  } finally {
    fs.closeSync(descriptor);
  }
}

// Find the generated files of a PR by signal. The first signal that matches gives the reason.
// The root holds the head version of the files at their repo paths.
function detectGenerated(files, root) {
  const listed = generatorListed(files, root);
  const found = [];
  for (const file of files) {
    const attributes = attributeGenerated(file, root);
    if (attributes) found.push({ path: file, reason: 'gitattributes', detail: attributes });
    else if (listed.has(file)) found.push({ path: file, reason: 'generator-list', detail: listed.get(file) });
    else if (headerGenerated(file, root)) found.push({ path: file, reason: 'header' });
    else if (GENERATED_NAMES.has(path.basename(file)) || matchesPattern(file, '**/__snapshots__/*.snap')) found.push({ path: file, reason: 'name' });
  }
  return found;
}

function main([command, ...args]) {
  if (command === 'dir' && args.length === 2) {
    const [repository, number] = args;
    const dir = reviewDir(repository, number);
    fs.mkdirSync(dir, { recursive: true });
    console.log(dir);
    return 0;
  }
  const [diffFile, reviewFile, ...options] = args;
  const passed = [];
  while (options[0] === '--whole' && options[1]) passed.push(options.splice(0, 2)[1]);
  if (command === 'hunks' && reviewFile && !options.length) {
    const review = fs.existsSync(reviewFile) ? JSON.parse(fs.readFileSync(reviewFile, 'utf8')) : {};
    // A later run must not split a whole file again, so the paths of earlier runs stay.
    const text = fs.readFileSync(diffFile, 'utf8');
    const whole = movedWholeFiles(text, new Set([...(review.wholeFiles || []), ...passed, ...(review.generated?.files || []).map((file) => file.path)]), review.hunks || []);
    review.hunks = mergeHunks(parseDiff(text, whole), review.hunks || []);
    review.wholeFiles = [...whole];
    writeAtomic(reviewFile, JSON.stringify(review) + '\n');
    review.hunks.forEach((hunk) => console.log(`${hunk.id} ${hunk.file} ${hunk.explanation ? 'kept' : 'new'} +${count(hunk, '+')} -${count(hunk, '-')}`));
    return 0;
  }
  if (command === 'generated' && reviewFile && !options.length) {
    const files = [...new Set(parseDiff(fs.readFileSync(diffFile, 'utf8')).map((hunk) => hunk.file))];
    console.log(JSON.stringify(detectGenerated(files, reviewFile), null, 2));
    return 0;
  }
  if (command === 'check' && (args.length === 1 || (args.length === 3 && args[1] === '--diff'))) {
    const review = JSON.parse(fs.readFileSync(args[0], 'utf8'));
    const { missing, unknown, withoutWhy, stack, criteria, fixes } = checkFlows(review);
    const generated = checkGenerated(review);
    const since = checkSince(review);
    const comments = checkComments(review);
    const diff = args.length === 3 ? checkDiff(review, fs.readFileSync(args[2], 'utf8')) : [];
    missing.forEach((id) => console.log(`missing: ${id} is not in any flow and not in notInAnyFlow`));
    unknown.forEach((id) => console.log(`unknown: ${id} is not a hunk of this PR`));
    withoutWhy.forEach((step) => console.log(`no why: step ${step} does not say why it comes there`));
    stack.forEach((problem) => console.log(`stack: ${problem}`));
    criteria.forEach((problem) => console.log(`criteria: ${problem}`));
    fixes.forEach((problem) => console.log(`fix: ${problem}`));
    generated.forEach((problem) => console.log(problem));
    since.forEach((problem) => console.log(problem));
    comments.forEach((problem) => console.log(problem));
    diff.forEach((problem) => console.log(`diff: ${problem}`));
    if (missing.length || unknown.length || withoutWhy.length || stack.length || criteria.length || fixes.length || generated.length || since.length || comments.length || diff.length) {
      return 1;
    }
    console.log('ok: every hunk is placed');
    return 0;
  }
  if (command === 'since' && [1, 3, 4].includes(args.length) && args.every((file) => fs.existsSync(file))) {
    writeSince(args[0], args.length > 1 ? args.slice(1) : null);
    return 0;
  }
  const watchArgs = command === 'watch' ? parseWatchArgs(args) : null;
  if (watchArgs) {
    const { dir, worktree, idleMinutes, restart, resume } = watchArgs;
    // Check-then-write is not atomic, which is fine: reviews start one at a time.
    const holder = readJson(path.join(dir, 'session.json'))?.watcherPid;
    if (holder && holder !== process.pid && isRunning(holder)) {
      console.log(`held: ${holder} watches this review (remove session.json if that process is not a watch)`);
      return 4;
    }
    writeSession(dir, worktree, process.pid, restart, resume);
    watchReview(dir, (line) => console.log(`EVENT ${line}`), 300, {
      idleMinutes,
      restart: restart || resume,
      onIdle: () => {
        console.log('IDLE');
        process.exit(0);
      },
    });
    return undefined;
  }
  if (command === 'stack' && args.length === 2) {
    const stack = readStack(args[0], args[1]);
    console.log(JSON.stringify(stack));
    return stack && stack.split ? 3 : 0;
  }
  if (command === 'own-diff' && args.length === 3) {
    process.stdout.write(ownDiff(args[0], args[1], args[2]));
    return 0;
  }
  if (command === 'waiting' && args.length >= 2 && args[0].trim() && args.slice(1).every((dir) => fs.existsSync(dir))) {
    setWaiting(args.slice(1), args[0]);
    return 0;
  }
  if (command === 'answered' && args.length >= 1 && args.every((dir) => fs.existsSync(dir))) {
    setWaiting(args, null);
    return 0;
  }
  if (command === 'preparing' && args.length === 2 && args[1].trim() && fs.existsSync(args[0])) {
    setPreparing(args[0], args[1]);
    return 0;
  }
  if (command === 'prepared' && args.length === 1 && fs.existsSync(args[0])) {
    setPreparing(args[0], null);
    return 0;
  }
  const checkedFile = command === 'checked' && args.length === 1 && path.join(args[0], 'review.json');
  const checkedReview = checkedFile && readJson(checkedFile);
  if (checkedReview?.pr?.headSha) {
    writeAtomic(checkedFile, JSON.stringify({ ...checkedReview, checkedSha: checkedReview.pr.headSha }) + '\n');
    return 0;
  }
  if (command === 'static' && args.length === 2 && fs.existsSync(path.join(args[0], 'review.json'))) {
    try {
      writeStatic(args[0], args[1]);
      return 0;
    } catch (error) {
      console.error(`The static page was not written: ${error.message}`);
      return 1;
    }
  }
  if (command === 'shell' && args.length <= 1) {
    writeShell(args[0]).catch((error) => {
      console.error(`The page shell was not written: ${error.message}`);
      process.exitCode = 1;
    });
    return undefined;
  }
  if (command === 'list' && args.length === 0) {
    const server = readJson(path.join(stateRoot(), 'server.json'));
    const base = server && isRunning(server.pid) ? server.url : null;
    listReviews().forEach((review) => {
      const page = base ? `${base}${review.owner}/${review.repo}/${review.number}` : 'server not running';
      console.log(`${review.owner}/${review.repo}#${review.number} ${review.state} ${review.agentConnected ? 'agent connected' : 'no agent'} ${page} ${review.dir}`);
    });
    return 0;
  }
  console.error('Usage: node review-data.js dir <owner>/<repo> <pr-number> | hunks <diff-file> <review-file> [--whole <path>]... | generated <diff-file> <root> | check <review-file> [--diff <diff-file>] | since <review-file> [<old-diff> <new-diff> [<since-diff>]] | watch <review-dir> [--worktree <path>] [--idle-minutes <n>] [--restart | --resume] | waiting <question> <review-dir>... | answered <review-dir>... | preparing <review-dir> <step> | prepared <review-dir> | checked <review-dir> | stack <owner>/<repo> <pr-number> | own-diff <clone> <old-head> <first-subject> | static <review-dir> <out-file> | shell [<out-file>] | list');
  return 2;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { detectGenerated, parseDiff, mergeHunks, checkFlows, checkGenerated, checkSince, checkComments, parseWatchArgs };
