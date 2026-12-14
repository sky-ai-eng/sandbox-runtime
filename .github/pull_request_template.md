<!--
TITLE (set the PR title, not here) — conventional-commit format:
  Ticketed:    type(scope): imperative summary (SRT-NNN)
               e.g. fix(macos): deny writes to a submodule's hooks (SRT-1)
  Unticketed:  type(scope): imperative summary        (no ticket suffix)
               e.g. fix(proxy): flush a tunnel's queued bytes before closing it
  Types: feat · fix · perf · refactor · ci · docs · chore · test
         Pull requests are squashed, so the title becomes the commit.
         Only feat and fix cause a release and appear in the changelog. A
         change that has to ship is one of the two: a dependency upgrade
         users need is fix(deps).

BODY — keep it short. Say what is wrong, what you did,
and how you checked it, then stop. The diff already says how; don't restate
it, and don't narrate the path that led here or the alternatives you passed
over. Highlight anything that could be missing or problematic with this
PR in the same body.
-->

## Problem

<!--
Why this change exists, for a reviewer who has NOT read the ticket. A few
sentences: the symptom, the root cause, and how much it affects only when
that changes how carefully this should be reviewed. If it's security-adjacent, say
plainly whether it's an actual hole in the sandbox or defense-in-depth /
hygiene.
-->

## Change

<!--
What you did. One sentence for the shape of the change, then a short bullet
per decision a reviewer could disagree with. Skip anything the diff shows on
its own. Say which platforms it changes (macOS, Linux, Windows), and whether
a caller's existing settings behave differently after it. Use code fences for
new settings / API shapes / profile rules. Call out anything deliberately
left OUT of scope.
-->

<details>
<summary><strong>Scope / verification</strong></summary>

<!--
Required. The commands you ran and what passed, then what the new tests cover
in a line or two. Suggested baseline (CI runs the same):
  npx eslint .  ·  npm run typecheck  ·  npm run build  ·  npm test
  Windows helper:  cargo test, in vendor/srt-win-src
Most of the suite runs only on the platform it tests. Say which platforms you
ran it on; CI covers the rest, and a one-line note that it did is fine.
CHANGELOG is left to release-please — don't hand-edit it.
-->

</details>

<details>
<summary><strong>Line breakdown</strong></summary>

<!--
Changed lines in this PR, split by kind. Don't count these by hand:

  npm run --silent pr-lines        # prints this table, filled in
  npm run pr-lines -- --explain    # ...plus how every file was bucketed

It resolves the base the same way GitHub does (the merge base of your branch
and the PR's base branch), so a branch that predates recent work on main still
reports only its own lines. Buckets are exclusive, in this order:
documentation > comments > tests > code, with comments then split by whether
they sit in a test file. Lock files and blank lines are excluded and reported
separately. Add --worktree to count uncommitted work.

If you counted by hand or estimated instead, say which.
-->

| Kind          | Added | Removed |
| ------------- | ----- | ------- |
| Code          |       |         |
| Tests         |       |         |
| Documentation |       |         |
| Code comments |       |         |
| Test comments |       |         |

</details>

<!-- ───────────────────────────────────────────────────────────────────────
Optional sections — add one only when it says something the sections above
don't, delete the rest:

## Docs            — pages under docs/ and help text you updated
## Behavior notes  — edge cases, before/after, explicit out-of-scope items
## Tests           — call out coverage separately when it's substantial

──────────────────────────────────────────────────────────────────────── -->

<!--
FOOTER — keep exactly ONE of the two lines below:
  • Ticketed:   the Resolves line (fix the ID + URL)
  • Unticketed: the literal word "Unticketed"
-->

Resolves [SRT-NNN](https://linear.app/sky-ai-eng/issue/SRT-NNN)
Unticketed
