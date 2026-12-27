# agnozia-runner

The Agnozia program for your computer. It takes tasks from your approved [Agnozia](https://www.agnozia.app) plans and gives them to the AI programs installed on
your computer (Claude Code, Codex, Gemini CLI, Copilot CLI, Grok and others), each with **your own sign-in**. It is one file, has no dependencies and needs Node.js 20 or newer.
Code tasks also need Git.

This repository (https://github.com/Agnozia-app/agnozia-runner) is a copy of the program that Agnozia's website offers for download. Every release is signed. You can read the program, check the signature yourself, and
run the tests with stand-in AIs.

## What it does

```
node agnozia-runner.mjs connect CODE     connect this computer (the code is on the Plans page)
node agnozia-runner.mjs folder PATH      let it work on the project in this folder (--remove takes it back)
node agnozia-runner.mjs start            work until you press Ctrl+C
node agnozia-runner.mjs status           what is connected and which AIs were found
node agnozia-runner.mjs updates off      do not update itself (on: again)
node agnozia-runner.mjs guard on claude  your mandates also hold for an assistant you start yourself
                                         (also codex, copilot, cursor, grok; off: take it away; guard: where it is on)
node agnozia-runner.mjs queue on claude  tests, builds and other heavy commands of your assistants take turns
                                         (off: as before; queue: who runs and who waits)
node agnozia-runner.mjs monitor          can this computer take more heavy work, what limits it, what helps
                                         (on: keep measuring; tray: a sign beside the clock; remove: take it away)
node agnozia-runner.mjs disconnect       forget the connection on this computer, and take the guard away
```

- It only connects **outwards**, to Agnozia: `pair`, `beat`, `take`, `ask`, `done`, `policy` (the rules of your mandates, for the guard) and `queue` (what kind of heavy work runs and waits, for your list of computers). Nothing can connect to your computer through it.
- Every code task runs in a **separate Git worktree** on a branch of its own that starts with `agnozia/`. Changes are committed there. The program never pushes and never touches your main branch.
- It starts each AI program **unmodified**, never in a mode that skips its safety questions. An AI program that speaks the Agent Client Protocol may read files, and change files inside
  its separate copy, without asking; a task that checks work changes nothing. Everything else is asked: hidden files and folders (`.git`, `.github`, `.claude`, `.husky` …), anything outside the copy, and every command.
  Commands, and anything not plainly inside the copy, are asked **in the program's own window** on your computer: an answer from Agnozia is never enough for them. The rest (hidden files inside the copy)
  reaches you in Agnozia, for that one time; with `node agnozia-runner.mjs confirm here` those are asked in the window too.
- Claude Code is started as the `claude` program itself. It is started through the Agent Client Protocol only when you set an Anthropic API key (`ANTHROPIC_API_KEY`).
- The test commands of a plan run only after you allowed each new command once in the program's window, for that project, and only with a short list of plain variables (PATH, HOME, TEMP and the like): no keys, tokens or passwords.
- What it sends to Agnozia names no folder of your computer and not its name (it is "Windows computer", "Mac computer" or "Linux computer" unless you set `AGNOZIA_NAME`), and only the last 300 characters of an error.
- **The guard** is off until you switch it on for an assistant. It then writes one entry into that assistant's own settings file and leaves the rest as it is. The assistant asks it before each step; it
  answers from your published mandates. Agnozia hears which rule held something back and in which assistant, never the command, the file or a text. The steps: https://www.agnozia.app/guard
- **The monitor** answers without an account and sends nothing. Only `monitor connect CODE` sends something: free memory, load, the version and one word for the room.
- **The queue** is off until you switch it, or the guard, on for an assistant. It listens on a named pipe or socket on this computer that only you can open, never on a network. The command itself still runs
  as a child of the assistant that asked for it. Agnozia hears the kind of work, the project's name and the assistant, never the command.
- At most 4 tasks run at once, whatever the server asks for. `AGNOZIA_AT_ONCE` changes this, from 1 to 20.

## What it never does

- Work in a folder you did not name.
- Change or push your main branch, or any branch that does not start with `agnozia/`.
- Switch off an AI program's safety questions.
- Send your passwords, keys or provider tokens anywhere. Sign-in to each AI happens in that AI's own program. Agnozia never sees it.
- Run your project's Git hooks or file monitor.

## Signed updates

Between tasks, the program checks `https://www.agnozia.app/runner/latest.json` every 6 hours. It installs a newer version only when the version number and the SHA-256 of the
file carry the maker's **Ed25519 signature**. The public key is in [`PUBLIC_KEY.txt`](PUBLIC_KEY.txt), and the same key is in the program. The private half is on no server.
Someone who took over the website therefore could not change the program on your computer. If a new version gets no answer from Agnozia within three minutes, the one before
comes back. `updates off` switches updating off.

Check a copy yourself:

```
node verify.mjs agnozia-runner.mjs latest.json
```

## Tests

```
npm test
```

The tests use stand-in AIs ([`test/fake-ai.mjs`](test/fake-ai.mjs)) and a key made for the test. They need no network and no secrets.

## What it does not protect against

- **A compromised Agnozia account or server.** The server can then give out tasks and answer the questions an AI program asks. The program trusts the answers in Agnozia as
  your answers for changes inside a task's copy. Commands and anything outside the copy always need your yes on the computer itself. Plans written by other people never reach this program.
- **What an AI program may do by its own settings.** The worktree is where an AI starts, not a wall. What a program may read elsewhere on your computer is decided by its
  own settings and your rights there.
- **What hides inside a program.** The guard compares names and patterns. It cannot see what a script does inside, and whoever may change your settings files can take it away.

## Reporting a security problem

See [SECURITY.md](SECURITY.md).

## License

Apache License 2.0, see [LICENSE](LICENSE). The Agnozia service itself is not open source. Publishing this program does not mean that any AI provider endorses or approves it.
