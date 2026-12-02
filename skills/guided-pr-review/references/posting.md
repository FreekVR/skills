# Posting to GitHub

Read this when the review page sends a `post` event. Use the GitHub REST API for pull request reviews, through the `gh` CLI (`gh api`) or a GitHub tool.

A GitHub user has at most one pending (draft) review per PR. Each `post` event holds all remarks so far, so it replaces the pending review instead of adding to it.

1. Find your pending review: `GET /repos/{owner}/{repo}/pulls/{number}/reviews`, the entry with `state` `PENDING` from the authenticated user.
2. If there is one and its ID is the `reviewId` of an earlier draft in `posts` or the `id` of `ownPendingReview`, delete it; its remarks are already in the review page, so the new review keeps them: `DELETE /repos/{owner}/{repo}/pulls/{number}/reviews/{review_id}`. If there is one that this review does not know, you MUST NOT delete it and MUST NOT post: its comments are not on the review page. Read it into `review.json` as `references/existing-comments.md` says, and add an entry to `posts` with `status: error` and the message "Your draft on GitHub had <n> comments that were not on this page yet. They are in your review now. Check them, then post again." The next `post` then replaces it.
3. Create the review: `POST /repos/{owner}/{repo}/pulls/{number}/reviews` with:
   - `commit_id`: `pr.headSha`.
   - `body`: the event's `body`.
   - `comments`: the event's `comments`, each with `path`, `line`, `side` and `body`, and `start_line` and `start_side` for a comment on several lines.
   - `event`: for `kind: final`, the event's `verdict` (`APPROVE`, `REQUEST_CHANGES` or `COMMENT`). For `kind: draft`, leave `event` out; GitHub then keeps the review pending.

Example with `gh`, where `payload.json` holds the fields of step 3:

```sh
gh api --method POST repos/{owner}/{repo}/pulls/{number}/reviews --input payload.json
```

For `kind: final`, answer the threads first, then create the review:

1. Unresolve each thread in the event's `unresolve`, with the GraphQL mutation `unresolveReviewThread` (`threadId`), so the replies go to open threads.
2. Post each of the event's `replies` in its thread, with the GraphQL mutation `addPullRequestReviewThreadReply` (`pullRequestReviewThreadId`, `body`). A reply can be in a thread of someone else, and in a resolved thread.
3. Resolve each thread in the event's `resolve`, with the GraphQL mutation `resolveReviewThread` (`threadId`). Use `gh api graphql`; the REST API cannot resolve threads.
4. Create the review as in step 3 above.
5. Read the reviews and threads again, as for a `check` event, so the Existing reviews tab shows the new state.

Every entry you add to `posts` MUST have the event's `id` as `eventId`; without it, the review page shows the post as still on its way. On success, add an entry to `posts` with `status: posted`, the review's `html_url` as `url` and its `id` as `reviewId`. Then read the comments of the new review with the `gh` CLI, draft or final, and write them into `ownRemarks` as `references/existing-comments.md` says, each with the `hunkId` and `line` that `references/review-data.md` says how to find. Run `node scripts/review-data.js check <review-dir>/review.json` and fix every `comment:` line it prints. If GitHub returns an error, do not retry with changed content. Add the error message to `posts` with `status: error`; the review page shows it to the reviewer.
