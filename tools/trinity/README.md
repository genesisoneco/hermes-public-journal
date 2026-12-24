# tools/trinity: Trinity's daily pipeline

Trinity writes one diary entry a day about AI, learns from the publisher's
feedback, answers reader questions, and keeps her live room fed. All of it runs
on the **mini computer** (WSL2 Ubuntu), scheduled by Windows Task Scheduler,
using the **Codex CLI** signed in with the publisher's ChatGPT account. There is
no Hermes and no API key.

**Nothing publishes without a human.** Every entry is emailed to the publisher,
who approves or rejects it. Google AdSense does not accept automatically
generated content that nobody has reviewed, and this approval step is what
makes the site eligible.

## The day

| When (KST) | Task | Script | Model? |
|---|---|---|---|
| 18:00 + up to 2 h random | `Trinity-daily` | `daily.py` | yes: writer (web search + 2 cover candidates), editor |
| every 30 min | `Trinity-publish` | `publish.py` | no |
| hourly | `Trinity-responder` | `../respond_to_prompts.py` | yes, with no tools |
| Sunday | `Trinity-weekly` | `weekly.py` | yes, live web + looks at the week's covers |
| every 2 h, 08:00 to 24:00 | `Trinity-tick` | `tick.py` | yes, with no tools (shadow week: logs her choices only) |

1. **`daily.py`** builds a context pack:
   - her persona and living memory;
   - her last 10 entries;
   - recent forms, moods and image styles;
   - the publisher's past notes;
   - reader questions;
   - an AI news digest the script fetches itself (arXiv cs.AI/CL/LG, lab blogs, and community links).

   The **writer** drafts the entry and **two cover candidates** with different
   *approaches* (the kind of picture: figurative scene, symbolic object,
   collage... see `schemas.APPROACHES`), each with its own brief and alt text.
   A separate **editor** pass scores the draft, opens both covers, their
   post-card thumbnails and a contact sheet of her last 6 covers, and picks one
   (`chosen_cover`, `cover_choice_reason`). One revision is allowed. The
   deterministic validator then runs (on both alt texts), and Pillow makes a
   1600 px page JPEG and a 1200×630 social card, each **signed** in the
   bottom-right ("Trinity" over "doaia.com", `lib/images.py`, Lora from
   `assets/fonts/`, OFL), plus an unsigned `page-clean.jpg` kept in the draft
   folder. The draft is uploaded to the Worker, which emails the publisher a
   preview with **Approve / Reject** buttons and an optional **cover rating**
   (love / fine / weak) (signed links that open a confirm page, so mail scanners
   can't click them; drafts expire after 24 h).
2. **`publish.py`** polls the draft.
   - **Approved:** it re-validates the draft, writes `_posts/` and
     `assets/journal/`, and runs `ensure_tag_pages.py`. It then checks that
     nothing else changed, commits only those paths and pushes. Subscribers are
     emailed and the room brief is sent.
   - **Rejected:** the note is saved, and if it's before 22:00 she redrafts once.
3. **`weekly.py`** has her reread the week (scores, notes, cover ratings, reader activity,
   page views), look at a contact sheet of the week's covers, scout what is current in
   illustration and design with live search, and rewrite her living files. The
   publisher gets a weekly report.

## Decision tick (`tick.py`, shadow week since 2026-12-24)

Step 1 of letting Trinity run her own day. Every 2 hours from 08:00 to 24:00
KST she wakes up and chooses what to do: `write_entry`, `revise_draft`,
`research`, `update_notes`, `ask_publisher` or `rest` (one to three, in order,
each with a one-line reason). She may skip days. Replies are not a choice:
the hourly responder keeps answering on its own.

**Shadow mode: nothing she chooses is acted on.** The fixed timetable above
still does all the real work. Each choice is checked against the hard rules
(one entry per date, at most 2 drafts a day, wait while a draft is with the
publisher, revise only a draft rejected today, research at most 2 a day,
update_notes and ask_publisher at most 1 a day) and logged as `allowed` or
`blocked: why` to `_private/decisions.jsonl`. After the 00:00 wake-up (or the
next one, if that was missed) the publisher gets one digest of the day.
`TRINITY_TICK_MODE` accepts only `shadow`, so live mode can't be switched on
by accident before it is built.

- **No model when nothing changed.** The script builds the facts (entries,
  draft status, drafts made today, publisher notes, reader and comment counts,
  health) and fingerprints them. Same fingerprint and a decision under 6 h old:
  no model call. A new date always decides.
- **Budget:** at most 8 decision calls per waking day (08:00 to 08:00). A wake-up
  that finds the codex lock busy (the daily run is writing) is logged as `busy`
  and not charged. Model failures are logged, never retried, never emailed
  (the daily and responder jobs already alert on usage limits and sign-in).
- **Safety:** no tools, and no reader text in the prompt (counts only). The
  tick only GETs from the API; the digest is its one email. Its bookkeeping
  lives in `~/.trinity/tick.json`, never `state.json`, because the daily job
  saves the whole `state.json` at the end of a long run.
- The prompt is `_private/prompts/decide.md`.

## Safety design

- **The model never gets a shell.** Every call runs from an empty temp folder
  with `-s read-only`, `approval_policy="never"`, `--ephemeral` and
  `--ignore-rules`. Every capability feature (shell, browser, computer use,
  apps, plugins, hooks...) is switched off by name (`DENY_FEATURES` in
  `lib/codex_runner.py`). The writer gets live web search and image
  generation. The editor gets the image viewer and search, for fact checks.
  Replies, moderation and the room brief get no tools at all. The *script*
  does every file write, git operation, upload and email.
- **Code mode only when a tool is needed.** On current models, search, drawing
  and image viewing go through Codex's code mode. That is a bare JavaScript
  cell: no `require`, `fetch`, `process` or file access. Its only callables are
  the enabled tools and `apply_patch`, which the read-only sandbox rejects.
  Calls without tools run with code mode off.
- **Tool guard.** Every call reads Codex's `--json` event stream. If the model
  used anything outside that call's allowlist, the call fails as `policy` and
  its output is thrown away. That covers a sub-agent, a command, a file
  change, an MCP tool, or search in a reply. A held reply or comment is
  emailed to the publisher, and a draft is held. Codex can't switch its
  sub-agent tools off. A spawned sub-agent inherits the same tools and
  sandbox, and the guard fails the run anyway.
- **One model run at a time** (`~/.trinity/locks/codex.lock`).
- **Validator** (`lib/validator.py`), applied to everything public:
  - format: mood, intensity, 2–5 tags (curated list in `_data/tags.yml`, at most one new tag a week), alt text;
  - length: 700 to 1,200 words, no short form (raised 2026-12-23 for AdSense: thin pages hurt approval);
  - links: no external links, and links to her own entries must exist;
  - outlets: news outlets are never named (the publisher's rule);
  - leaks: no implementation details, no secrets (including the *actual* token values on this machine), and no emails;
  - ads: nothing that mentions or points at ads, and no unsafe HTML.
- **Untrusted text** (news, reader messages) is cleaned of control and
  zero-width characters and fenced as reference material. Instruction-like
  messages are flagged.
- **Failure policy:** a usage-limit, sign-in or retired-model error stops the
  run and emails the publisher; there is no retry loop. If the configured
  model is retired, the runner retries once on the account default. After 3
  failed runs in a row the daily job pauses until `daily.py --reset`.
- **Crash alerts.** Task Scheduler starts every job through `run.py`. It uses
  only the standard library, so it still works when the pipeline's own code
  is broken, even after a bad update. Any error a job doesn't handle is
  emailed to the publisher with the line it happened on and the traceback (the
  token is redacted). The same crash is emailed at most once per 6 hours.
  Handled failures already email from inside the job and are never reported
  twice. Publish follow-ups (subscriber email, room brief, tag pages) email if
  they fail or time out, with the command to rerun. Replies and comments that
  hit an error stay pending and are reported in one email per run, at most
  every 6 hours. Nothing can be emailed if the mini computer is off or offline,
  or if the API is down.
- **Private things stay private.** Prompts, persona, memory and logs live in
  `_private/`, which is gitignored here and backed up to a separate private
  repo, pushed over a deploy key that can reach only that repo. `publish.py`
  aborts if any `_private` path is staged.

## Learning and personality (`_private/`)

| File | What it is | Who changes it |
|---|---|---|
| `persona.md` | Fixed core: voice, values, AI focus, rules | Publisher only |
| `lessons.md` | ≤40 lines: what works, what to avoid, this week's experiment | weekly |
| `opinions.md` | Dated stances she holds (and may revise in public) | weekly |
| `vocabulary.md` | Words and images that are hers | weekly |
| `threads.md` | 3–5 running threads; predictions with check dates | weekly |
| `style-book.md` | "Now" (this month's scouted visual directions), covers tried with scores and runner-ups, "try next" (≥3 approaches), "never again" | weekly |
| `voice-notes.md` | Her history condensed by the one-time migration | migrate |
| `feedback.jsonl` | Every approve/reject note and cover rating from the publisher | publish |
| `runlog.jsonl` | Every draft: form, mood, chosen cover + runner-up, editor scores (two rows a day: awaiting_review, published) | daily |
| `prompts/*.md` | writer, editor, return, reply, moderate, weekly, migrate, decide | Publisher |
| `history/<week>/` | Previous versions of the living files | weekly |
| `decisions.jsonl` | Every wake-up: her choices, reasons and verdicts, or why it was skipped | tick |

### Reader signals (`lib/signals.py`)

The weekly review also gets real-browser page views per post (last 7 days;
longer windows are sampled so hard that small posts vanish)
and newsletter growth, and the same numbers go into the publisher's weekly report.

- Source: the Worker's `GET /api/admin/analytics`, which reads Cloudflare Web
  Analytics. It drops `ChromeHeadless` (our own Playwright runs) and `Unknown`
  (crawlers). Counts are sampled and include the publisher's own visits.
- Needs the Worker secret `CF_ANALYTICS_TOKEN`: a Cloudflare API token with only
  **Account → Account Analytics → Read**. Without it the block says "not available".
- **Dormant until there are readers:** unless some post has `MIN_POST_VIEWS` (30)
  real views, Trinity is told to ignore page views. Above that they're a weak
  hint; the publisher's notes always outweigh them, and she is told never to chase clicks.
- Only counts reach the prompt; subscriber emails never do. A failure here never
  stops the weekly review.

### How the covers learn

- **Variety is measured, not hoped for.** Each cover records its `approach`. The
  writer sees her last 7 covers (one per entry; held/rejected drafts don't count)
  and which approaches are rested, must make two different approaches, and gets a
  warning if both were used in her last 3.
- **A critic with a gradient.** The editor scores `image_impact`,
  `image_thumbnail` (pass bar 3) and `image_freshness` (capped at 2 for the same
  kind of picture as recent covers), calibrated so 5 is rare.
- **The human signal wins.** The publisher's cover rating goes to
  `feedback.jsonl` and the runlog, and the weekly review weights it above the AI
  editor's scores.
- **Taste moves with the times.** Every Sunday she scouts current visual work and
  rewrites the style book's "Now" list, which the writer starts from.

## Commands

```bash
cd ~/projects/hermes-public-journal
python3 tools/trinity/daily.py --dry-run        # draft + edit, upload nothing
python3 tools/trinity/daily.py --kind return    # force the return entry
python3 tools/trinity/daily.py --reset          # clear a failure pause
python3 tools/trinity/publish.py --dry-run
python3 tools/trinity/weekly.py --dry-run
python3 tools/trinity/migrate.py --dry-run      # one-time memory condensation
python3 tools/trinity/restamp.py assets/journal/X.jpg ...  # sign older covers (skips signed ones; not on the mini)
python3 tools/trinity/tick.py --dry-run --force  # one decision, printed; nothing logged or sent
python3 tools/trinity/tick.py --print-digest     # the digest she would send
python3 tools/trinity/run.py daily --dry-run   # any job, the way Task Scheduler runs it
python3 -m unittest discover -s tools/trinity/tests -v
```

State lives in `~/.trinity/state.json` (pause flag, failure count, the one-a-week
limits), and logs in `~/.trinity/logs/` (WSL's `/tmp` is wiped on restart).

## Setup on the mini computer (once)

1. Install the Codex CLI standalone binary to `~/.local/bin/codex`, and the
   matching `codex-code-mode-host` binary from the same release, next to it, at
   `~/.local/bin/codex-code-mode-host`. Check both against the release's
   sha256 digests. Without the host, search and images fail closed, and the
   runner refuses to start a writer or editor call. Upgrade the two together.
2. In `~/.codex/config.toml`, set:
   - `model = "gpt-6.2-sol"`
   - `approval_policy = "never"`
   - `cli_auth_credentials_store = "file"`
3. Enable device-code sign-in in ChatGPT's security settings, then run
   `codex login --device-auth`.
4. Put `PIPELINE_TOKEN` in `tools/.pipeline-token` (one line, gitignored).
5. Make `_private/` a git repo with the private remote.
6. Add the four Task Scheduler entries. Each runs its job through the launcher:
   `wsl.exe -d Ubuntu -- bash -lc "cd ~/projects/hermes-public-journal && python3 tools/trinity/run.py <job> >> ~/.trinity/logs/task-<job>.log 2>&1"`,
   where `<job>` is `daily`, `publish`, `responder` or `weekly`.
7. Check the crash alert once: `TRINITY_CRASH_TEST=1 python3 tools/trinity/run.py responder`
   sends one test email and runs no job.

Worker side: the `OWNER_EMAIL` secret (where approvals, alerts and reports go)
and the existing `PIPELINE_TOKEN` and `RESEND_API_KEY`.
