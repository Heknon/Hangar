# Build guide

Every phase in [next.md](next.md) is built by following this guide. A phase prompt is its row in the
phases table plus this file. The guide covers how work is checked, not what is built.

## 1. Before writing code

- Read `docs/architecture.md`, the sections of `next.md` the phase touches, and the code those
  sections change. When the design and the code disagree, stop and say so. Do not pick one silently.
- List what the phase will change (files, wire types, tables), and what it will not change.
- Nothing has shipped, so rename and remove freely. Never keep an old name or field only for
  compatibility.

## 2. Research before designing any UI, CLI output or prose

Defaults are what make generated work look generated. Before a screen, a CLI output format, or a
page of docs, spend time on research:

1. **Read current lists of AI tells, fresh each phase, not from memory.** Good starting points:
   - the `pixelslop` pattern catalog and similar ban lists for visual design;
   - Wikipedia's "Signs of AI writing" (WikiProject AI Cleanup) for prose;
   - recent write-ups on why AI-built sites look alike.

   Note anything new that isn't in section 3 below, and add it to this file in the same change.
2. **Study two or three products that do the same job well,** for the task at hand: a terminal
   product's onboarding, a cloud console's resource table, a docs site's API reference. Write down
   what makes each one clear. Copy the clarity, not the look. Hangar's design is its own.
3. **Check the existing console first.** It already went through two slop passes (commits `e81ac76`
   and `5eaf2d1`). Its rules, in section 3, are the baseline. Reuse its components instead of making
   near-copies.

## 3. What never ships

**Visual**

- Purple or indigo-to-blue gradients, gradient text, glows, glassmorphism, or a decorative blob
  background.
- Cards inside cards, card grids where a table fits, bento layouts, or a "three features with icons"
  row.
- Icon tiles in empty states; emoji as icons; a floating mock chart with made-up numbers.
- More than one accent colour. The accent is for the primary action and focus only.
- More than one primary action per view.
- Monospace on anything that is not code, an ID, a ref or a command.
- State shown by colour alone. State is a dot plus a word.
- A dialog for what can happen in place (a rename, a one-field edit), a thick accent border on one side
  of a container, or bouncing and elastic easing.
- External CDNs, web fonts from third parties, or tracking scripts. The console and `/docs` must work
  air-gapped.

**Writing** (UI copy, CLI output, docs, commit messages)

- Em dashes. Use a comma, a colon, parentheses or a new sentence.
- Filler and inflation: "seamless", "effortless", "powerful", "robust", "cutting-edge", "unlock",
  "supercharge", "elevate", "leverage", "stands as", "it's important to note", "in summary",
  "whether you're X or Y".
- "Not just X, but Y" and "not X, but Y"; "serves as", "features" or "boasts" where "is" will do; a
  trailing "-ing" clause that adds a judgement ("…, highlighting its importance").
- Title Case Headings. Use sentence case.
- Subtitles that repeat the title, labels repeated as chips, footers repeated across sections.
- Made-up numbers, testimonials, logos or "trusted by" rows. If we have no real ones, there is no
  row.
- Marketing claims the product can't back up, such as "ready in seconds" without a warm pool.
- Error messages that blame the user, or that say "something went wrong". Say what failed, why if
  known, and the next step.
- Lists of three by habit ("fast, simple and secure"), vague attribution ("experts say", "many teams
  find"), and hedging disclaimers in product copy ("results may vary"). Say the one thing that is true.

**Behaviour**

- Spinners with no text. Every wait says what it waits for, and shows elapsed time after 3 s.
- Dead ends. Every error and empty state names the next action.
- Provider-specific code or wording in clients (next.md, Goal). Caveats arrive as data.
- An environment that behaves differently by provider: another path, user, variable, size or
  name (next.md, section 19). A provider may do less, never differently, and says so before create.
- Hidden cost. Anything that starts billing shows the rate before you confirm.

## 4. UX before polish

For each user-facing change, write the task first, in one line, as the user would say it: "fork my
environment to try a risky migration", "share my env with Bob so he can run tests". Then:

1. **Walk the task cold.** Start from a fresh account, with no prior knowledge. Count the steps,
   decisions and new words the user meets. Remove what you can. Every new word must be explained
   where it first appears, or replaced with one the user already knows.
2. **Check the first-run path.** New user, no provider, no template: what do they see, and is the next
   step obvious?
3. **Check failure paths.** Probe fails, provider unreachable, a fork falls back to light, out of
   quota, token expired, gateway `token-rejected`. Each must read clearly and offer a way forward.
4. **Write down what could confuse,** and fix it before polishing the visuals.

## 5. Screenshots and iteration

UI work is not done until it has been looked at.

- Drive the real console against the real broker (`apps/web/dev/dev-real.ts`) with Playwright, not
  only the mock broker.
- Capture every changed view at 375, 768, 1280 and 1920 px wide, in light and dark themes, plus the
  empty, loading, error and full states. Use `deviceScaleFactor: 2` for screenshots people will see.
- Look at each screenshot. Write one line per problem: alignment, overflow, truncation, contrast,
  hierarchy, a word that needs explaining. Fix, retake, repeat. Expect at least two rounds; stop when
  a round finds nothing.
- Run the section 3 checklist against the screenshots and the copy. Record the result in the commit
  message, as the existing slop-pass commits do.
- Check keyboard navigation and focus order. Check contrast (WCAG AA) on every text and state colour.
- Review every new command and flag against next.md section 2: whole words, a noun group plus a
  verb, one obvious command per intent, a next step in every result. Read `hangar help` and the
  command's own help as a first-time user would, and fix anything that needs the docs to understand.
- Do the same for the CLI. Record real terminal output at 80 columns, with and without colour, for
  the success, slow and failure paths. Check that `--json` output parses. `hangar server start --local`
  is a real broker with the Docker provider to drive (`--data <dir>` and `HANGAR_CONFIG` keep it apart
  from your own); `script -qc "<command>" /dev/null` shows what a terminal sees. A new command is one
  entry in the registry (`apps/cli/src/registry.ts`), whose test fails any help or usage line over 80
  columns, a short flag other than `-h`, `-f` and `-y`, and a group that acts without its verb.
- Keep the final screenshots in the pull request, not in the repo.

## 6. Verification

- `bun run check` is green (with Docker running), and conformance passes for every provider. It
  typechecks everything (the console with its own tsconfig) and runs, in order, `bun run test:unit`
  (packages, providers, the broker and the CLI, in parallel), `bun run test:web` (the console, in
  happy-dom) and `bun run test:e2e` (`test/`, which starts real environments). One file:
  `bun test --timeout 20000 <path>` from the repository root, except the console's, which run from
  `apps/web` (`cd apps/web && bun test <path>`) for its happy-dom preload. Bun is pinned in `package.json`
  and `.bun-version`, and every entry point refuses an older one.
- The k3s tests are opt-in: build a bundle image under a tag of your own, from the repository root
  (`bun packages/bundle/src/build.ts --image --tag hangar-bundle:<branch>`; both platforms need `docker
  buildx` and the containerd image store, else add `--platform linux/amd64`), import it into the
  cluster, and run `providers/kubernetes/src/real-cluster.test.ts` and the broker's
  `*.e2e.test.ts` with the variables their headers name.
- New wire types are Zod schemas in `@hangar/protocol`, and the OpenAPI spec is regenerated with no
  drift.
- **Secrets:** a test pushes known secret values through every new log line, trace attribute, error
  and API response, and asserts that none come out.
- **Personal data:** the same test pushes known personal data (email, name, username, IP address,
  repository URL, environment name, home path) through every new log line, span and metric, and
  asserts that none comes out raw (next.md section 13).
- **Air gap:** the offline suite (outbound network blocked, `self-hosted` mode) still passes.
- Real backends are exercised where the phase touches them (Docker, k3s, and the opt-in cloud e2e
  tests). Report what was run and what was skipped, and why.
- `docs/architecture.md`, `/docs` pages and examples are updated in the same change.

## 7. Branches, commits and pull requests

The history is part of the product. Someone reading `git log` a year from now should see what each
phase did and why, one change at a time.

**One branch and one pull request per phase**

- Each phase, or sub-phase when a phase is split (`2a`, `2b`), gets its own branch, named by what it
  does with the usual prefixes: `feature/telemetry`, `feature/control-runtime`, `refactor/names`.
  Work outside a phase uses the same prefixes: `fix/<what>`, `docs/<what>`, `chore/<what>`. Names are
  lower case words joined by hyphens. The pull request title names the phase.
- Branch from `master`. Tracks in the same wave branch from the same commit, after the previous
  wave has merged.
- Wire-type changes that several tracks in a wave need go first, in their own small branch
  (`feature/protocol-<topic>`), merged before the tracks that use them.
- Keep the branch current by rebasing onto `master`, never by merging `master` into it. Once review
  has started, rebase only to pick up `master`, and say so in the pull request.
- Never commit to `master` directly, and never rewrite its history.

**Commits**

- Conventional Commits, as the repository already uses: `type(scope): summary`. Types: `feat`, `fix`,
  `refactor`, `test`, `docs`, `build`, `chore`. The scope is the package or app (`broker`, `bundle`,
  `protocol`, `cli`, `web`, `provider-kit`, a provider's name).
- The summary is in the imperative, lower case after the colon, at most 72 characters, with no full
  stop. The body says why, and anything a reviewer would otherwise ask.
- One logical change per commit. A rename, a refactor and a behaviour change are three commits. A
  generated file (the OpenAPI spec, a Terraform module) is in the commit that changes its source.
- Every commit passes `bun run typecheck` and the unit tests of the packages it touches
  (`bun test --timeout 20000 ./packages/<name>`), so `git bisect` and reverting one commit work on
  the whole history. The full `bun run check` (with Docker, and the
  k3s tests when the branch touches Kubernetes) runs on the branch's final commit, and again on
  `master` after the merge. Running the slow suites on every commit costs close to an hour per
  branch and rarely finds anything the final run misses.
- No "wip", "fix typo" or "address review" commits in what merges. Fold them in with
  `git commit --fixup` and `git rebase --autosquash` before asking for review, and again before
  merging.
- No unrelated formatting, and no drive-by changes. A fix found along the way gets its own commit,
  or its own branch if it is unrelated to the phase.
- Never commit secrets, local settings or screenshots.

**Pull requests**

- The title is the phase row's scope in one line; the description is the report in section 8,
  with the screenshots, the section 3 checklist result, and what was run and skipped.
- `bun run check` and conformance are green before review is requested.
- Each pull request is reviewed by someone other than its author, and merged with a merge commit,
  so `git log --first-parent master` reads as one line per phase while the commits inside stay
  bisectable.
- Delete the branch after it merges.

## 8. Reporting

At the end of a phase, report:

- what was built;
- what deviated from `next.md`, and why;
- what was verified and how, and what was not;
- the problems the screenshot rounds found and how each was fixed;
- open questions for the next phase.

Never report something as working that was not run.
