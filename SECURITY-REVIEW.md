# Security review before publishing

Review of version 1.1.0 on 22 December 2026. A reviewer saw only the program, its stand-in AIs and its tests, without our own view of them. What was found, and what was done.
Version 1.2.0 holds the first fixes, version 1.3.0 the rest.

## Checklist

| Check | Result |
| --- | --- |
| No keys, tokens, passwords or private addresses in any file | Done: checked by `scripts/runner-public.mjs`, which refuses to assemble the repository otherwise |
| No names of private people in the files | Done: same check |
| Updates only with the maker's signature; private key on no server | Done: Ed25519 over version and SHA-256; key in `PUBLIC_KEY.txt` and in the program |
| Only HTTPS to Agnozia (localhost only for tests) | Done |
| Every code task in a separate Git worktree, never on the main branch, never pushed | Done; since 1.2.0 only branches `agnozia/…` are accepted |
| AI programs started unmodified, never in a mode without safety questions | Done; permission answers are only "allow once" |
| Windows `.cmd` starters quoted safely | Done |
| Output of AI programs limited in size | Done (20 MB) |
| Tests without network or secrets, CI on Windows and Linux; version 1.8.0 also passed them on macOS (Apple chip), run outside this repository | Done |
| License (Apache 2.0), NOTICE, SECURITY.md, CHANGELOG | Done |
| Owner's yes to publish, in the organization he chose | Done: published at https://github.com/Agnozia-app/agnozia-runner on 22 December 2026, with GitHub's private vulnerability reporting switched on |

## Findings

| # | Severity | Finding | State |
| --- | --- | --- | --- |
| 1 | High | A task number with `..` could make the program remove a folder outside its own work folder | Fixed in 1.2.0: plain task numbers only, and only direct children of the work folder are removed |
| 2 | High | The test commands of a plan are run with a shell and the person's whole environment | Fixed in 1.3.0: each new command is allowed once by the person in the program's window, per project; tests run with a short list of plain variables only, without keys, tokens or passwords |
| 3 | High (design) | The server's answers count as the person's answers to the AI's questions: a compromised account or server could allow everything | Fixed in 1.3.0: commands, and anything not plainly inside the task's copy, need a yes in the program's window; a server answer alone is never enough. Changes inside the copy (hidden files) may still be answered in Agnozia, or also locally with `confirm here` |
| 4 | High/Medium | Changes allowed without asking could reach Git hooks, `.claude/settings.json`, `.GIT` (other capitals) or links that point outside | Fixed in 1.2.0: hidden segments always asked, links followed, Git without hooks and file monitor |
| 5 | Medium | Branch names from the server were not checked | Fixed in 1.2.0 |
| 6a | Medium | The server could ask for any number of tasks at once | Fixed in 1.2.0: at most 4, 1 to 20 by setting |
| 6b | Medium | The size of the server's answers is not limited | Fixed in 1.3.0: answers over 1 MB are refused |
| 7 | Low | Control characters in names and messages could change the terminal | Fixed in 1.2.0 |
| 8 | Low | More is sent to Agnozia than needed (end of error output, paths, the computer's name) | Fixed in 1.3.0: no folders of the computer and not its name are sent; errors only by their last 300 characters |
| 9 | Low | Relative folders in PATH were searched | Fixed in 1.2.0 |
| 10 | Low | The settings file could be read by other users of the computer | Fixed in 1.2.0 (macOS, Linux) |
| 11 | Low | A hostile server can hold back updates; the version kept for going back is not checked again before it is restored | Fixed in 1.3.0: the kept version is checked by its signature before it is restored (a version first downloaded by hand by its checksum). Holding back updates cannot be prevented by the program; it stays noted here |

Nothing was found in: the signature check of updates, the quoting of Windows starters, HTTPS handling, output limits, the permission options, and secrets in the files.
