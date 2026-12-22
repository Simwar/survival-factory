# Survival Factory

One page for the survival bot's improvement loop. An AI bot ([astro-mindcraft-ce](https://github.com/Simwar/astro-mindcraft-ce))
plays Minecraft survival on a fixed world. Each merged change is a new build, and a timer measures how long each build survives.
The factory shows all of it in one place, and lets people vote on what gets fixed and what gets merged.

- **The bot's view**, live, with the running episode's timer on top.
- **Builds**: median and best time survived per build, on the same seed and difficulty, with what killed it.
- **Signals** from the bot's traces: turns, latency, model cost per turn, deaths and times its AI gave up.
- **Cost**: model and compute spend over 30 days.
- **The production line**: findings (issues labeled `finding`), approved findings, pull requests and merged builds.
  "Build it" on a finding labels its issue `approved`, for the coding agent (Ada) to write the fix. "Ship it" on a pull request merges it.
- **Admin buttons**: New episode and Clear results, on the bot's survival timer.

## The sentinel

Every `SENTINEL_INTERVAL_MIN` minutes (60 by default) the factory runs the `improvement` check of
[Simwar/sentinel](https://github.com/Simwar/sentinel), vendored in `src/sentinel/vendor/`, on the bot's traces since the
last run. The check flags failing traces, groups them into issues, tracks each issue across runs in a ledger (kept in
Redis), and proposes a fix with a prompt for a coding agent. A run with no new traces calls no model.

Each new issue becomes a GitHub issue labeled `finding`, with the evidence, the trace IDs, the fix prompt and a fingerprint
marker, so it is filed once even if Redis is lost. At most `SENTINEL_MAX_NEW_ISSUES` are filed per run, and none while
`SENTINEL_MAX_OPEN_FINDINGS` (10) already wait for a vote: what keeps happening is filed once votes make room. Scheduled
runs are skipped meanwhile, since they couldn't file anything and each costs about $0.50 of model calls. When the ledger
resolves an issue, the sentinel says so once on its GitHub issue. Admins can run it now from the page.

The model is `SENTINEL_MODEL` (Claude Opus 5.5 by default), called through the Astro AI Gateway's Anthropic endpoint with
the official SDK whenever the deployment has the gateway, or directly with `ANTHROPIC_API_KEY` when it doesn't (or with
`MODEL_VIA=anthropic`). A redeploy keeps variables the deploy file no longer names, so a key left on the deployment never
wins over the gateway. At boot the factory makes one tiny call and logs
whether the model answered. The sentinel's own spans go to the factory's traces in Astropods.

## How it reads the bot

The factory and the bot are separate Astropods deployments in the same account.

- **Traces and usage** come from the Astropods API with a machine app (client credentials, `deployment:read`).
- **The timer** comes from the bot's public `timer` URL (the survival controller, through the bot's proxy). The factory polls it
  every 2 seconds at most, however many people have the page open.
- **The view** is the bot's public `view` URL, embedded as is.

## Votes

Any signed-in Astropods user can vote, once per proposal, and change or take back their vote until it is decided. A proposal
passes with half the people here, rounded down, and more yes than no: with 10 people here it needs 5. "Here" means the
factory page was open in the last 10 minutes (`ACTIVE_MINUTES`): an open page calls the factory every few seconds, and a
background tab at least once a minute. So the threshold rises as people arrive and falls within minutes when they leave.
It never needs fewer than 2 (`MIN_YES_VOTES`), so one account alone can't pass anything, however few people are around.
Open proposals are checked again every 5 minutes, so one that has enough yes passes once the threshold falls to meet it.
One person can vote 20 times a minute at most.

| | Passes | Admin rejects |
|---|---|---|
| Finding (issue labeled `finding`) | adds `approved` and a comment: the hand-off to the coding agent | adds `rejected`, comments, closes as not planned |
| Pull request (open, not a draft) | queues it on the release train, which merges it when the episode ends | comments and closes it |

**The release train.** A pull request that passes isn't merged at once. It waits for the running episode to end, then
every pull request that passed ships together as one push to the default branch: the factory merges them into a temporary
`factory/release-…` branch, opens one release pull request from it, and merges that with a merge commit. So the bot gets
one new build and one redeploy (with the repository connected to its blueprint), and no survival run is cut short. A pull
request that conflicts is taken off the train and told why. If GitHub refuses the release, nothing ships, admins see
GitHub's answer on the train, and it tries again 15 minutes later (`TRAIN_RETRY_MIN`), then 30, 60 and so on up to 6 hours
while GitHub keeps refusing. Only the train writes to its staging branch: each merge must sit on the one before and bring
exactly the voted commit, and the release merges exactly the last of them, so a commit someone else pushed there stops the
departure instead of shipping unvoted. It waits while the bot is paused,
since a paused deployment can't be redeployed. Admins can ship at once (`src/train.ts`).

**The bot repository's main branch** takes changes only through pull requests, with a code owner's review
(`.github/CODEOWNERS` names only the owner) and approval of the latest push. The coding agent's GitHub App is never a code
owner, so its token alone can't merge anything, even if it leaked from the agent's sandbox. The release pull request has
no review of its own: the factory's token belongs to the repository's admin, and the ruleset lets admins bypass review
through a pull request, never by a direct push. The controller's admin password (`TIMER_ADMIN_PASSWORD`) is the same
account secret the bot's deployment gives the controller.

**Who can put code in front of voters.** On a public repository anyone can open a pull request, and a Ship it vote merges
it into the bot, which runs with its secrets. So the factory shows, and takes votes on, only pull requests from the coding
agent's GitHub App (`TRUSTED_PR_AUTHORS`) and from the repository's maintainers (owner, members, collaborators). Others are
left out, with a count. A vote approves one commit: if new commits arrive before the vote is decided, its votes start
again; if they arrive after it passed, the pull request comes off the train and its votes reset. A decision that recorded
no commit ships nothing. On an approved finding the page links only the bot repository's own pull requests from those same
trusted authors. Findings need no such check: only collaborators can label issues.

Admins (`ADMIN_EMAILS`) can pass or reject anything. The page says an admin decided, never which one; the audit trace
records who.

**Elves.** People take part without typing anything, so there is nothing to moderate:

- *Predictions*: before an episode or in its first two minutes, pick how long the bot will last (five fixed ranges).
  Two minutes in, that episode locks and the next one opens, so there is always one to predict. The right range scores
  10 points, a neighbouring one 3; stalled and aborted episodes don't count (`src/predict.ts`).
- *Something's wrong?*: a button on the live view with five fixed reasons. Flags a minute apart make one moment; two people
  (or one admin) queue it, and ten minutes later the sentinel reads the traces around it and files a finding with the flag
  on top, or comments on the open finding it matches. One flag a minute, five an episode, ten investigations a day; flags
  that lead to a finding score 5 points (`src/flags.ts`).
- *Elves watching*: how many people have the page open.
- The leaderboard shows generated elf names (`src/elves.ts`), never account names.

**Every action is traced.** Each vote (and each refused vote), overrule, admin action and release is a trace in the
factory's Astropods observability (`src/audit.ts`). The trace carries the person's platform user ID
(`langfuse.user.id`), which Astropods shows as their name, never their email. Each proposal is one session
(`finding:12`, `pr:22`), so its voting history reads together; releases are the session `release`. A pass decides once: the decision is claimed in Redis before GitHub is
called, so two votes arriving together cannot merge twice. If GitHub refuses (a conflict, say), the card shows why and an
admin can retry. Comments give the counts, never who voted.

Identity comes from the headers Astropods' load balancer adds after sign-in. `x-amzn-oidc-data` is a JWT signed by the load
balancer, and the factory checks its signature and expiry before it counts a vote (`src/identity.ts`). Any AWS load balancer
can sign such a token, so the signer is pinned to the platform's (`ALB_SIGNER`; without it, the first signer seen is pinned
until the process restarts). The page only runs the factory's own scripts (a content security policy), and numbers from
the bot are shown as numbers only.

## A fresh start

To launch afresh, set `FACTORY_RESET_ID` to a new value and deploy. At boot the factory forgets everything: votes,
decisions, people, predictions, flags, the train, the sentinel's ledger and runs. Then resume the bot: within a minute the
factory empties the survival controller's episode results, and keeps emptying them while the bot runs. Pause the bot: the
factory sees it paused, forgets what the run in between left, and the fresh start is complete. The controller comes back
from a pause with no results, so the first episode after launch is episode 1. Until then the scheduled sentinel waits; from
then on it reads only new traces. Pull requests merged before the fresh start are left off the page (`src/reset.ts`).
Close the old findings on GitHub as not planned (without the `rejected` label) so they don't wait for votes; the sentinel
files them again if they keep happening.

## Run it locally

```sh
bun install
docker run -d -p 16379:6379 redis:7-alpine   # optional; without REDIS_URL state stays in memory
PORT=8090 BOT_TIMER_URL=<timer url> BOT_VIEW_URL=<view url> DEV_USER_EMAIL=you@example.com bun src/server.ts
```

`DEV_USER_EMAIL` stands in for sign-in, outside production only (`NODE_ENV=production`, which the image sets, ignores it).
Without the machine app's credentials, signals and cost stay empty.

```sh
bun test                                            # unit tests
TEST_REDIS_URL=redis://127.0.0.1:16379 bun test     # the store against Redis
bunx tsc --noEmit
```

## Deploy

```sh
ast secrets create FACTORY_CLIENT_SECRET     # the machine app's secret
ast secrets create FACTORY_GITHUB_TOKEN      # the fine-grained GitHub token
ast secrets create FACTORY_ADMIN_EMAILS --plain
ast secrets create FACTORY_ALB_SIGNER --plain  # the `signer` ARN the factory logs at first sign-in
ast deploy --env main
ast agent access set --name survival-factory --custom anyone   # any signed-in Astropods user
```

`astropods.deploy.yml` holds the rest of the configuration.
