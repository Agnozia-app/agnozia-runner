# Changes

## 1.8.0 (27 December 2026)

- What you say while an AI works reaches it at once where its maker allows it (Codex), otherwise after the step it is on, in the same conversation. Before, some programs only heard it when they had finished.
- **Pause** from Agnozia: the AI finishes the step it is on, stands still and goes on where it was when you let it. Time spent paused does not count towards the longest time of a task, and a paused task takes nobody's place.
- Codex is started through its app server, so its questions reach you too. An older Codex without it works as before.
- New programs: Qwen Code, goose, Cline and Devin in the terminal.
- Not tried with a real account yet: Codex through its app server, and the four new programs.

## 1.7.0 (27 December 2026)

The room on this computer:

- `monitor` says in one answer whether this computer can take one more heavy task, what limits it, and what helps. It needs no account and sends nothing.
- `monitor on` keeps measuring (one line a minute, kept for seven days, only on this computer), `monitor history` shows typical and highest use, `monitor tray` puts a small sign beside the clock on Windows. It also shows what the measuring itself costs.
- `monitor connect CODE` shows the room in your list of computers. Such a computer gets no tasks; nobody can change that from Agnozia. Sent are free memory, load, the version, and one word: yes, memory, processor, disk, heat or turn.
- `monitor remove` ends it and takes away what it wrote. Assistants may look, but not switch anything.
- Not tried on a Mac or with Linux yet. The graphics card is measured only with NVIDIA; the temperature on Windows is one sensor of the board.

## 1.6.0 (26 December 2026)

What you change reaches an AI that works on it:

- Claude Code gets it straight into its work, after its next step. The other programs cannot be told while they work: when one ends without knowing, it is started once more in the same copy, with its own report and the change.
- The tests of the plan run again after that. The result says which changes its AI knew.
- Each change reaches it once.

## 1.5.0 (26 December 2026)

One queue for heavy work on this computer:

- Tests, type checks, builds and other heavy commands of all your assistants take turns. One at a time; a second one only when earlier runs showed that both fit. `queue on <assistant>` switches it on; where the guard is on already, the queue is on too. `queue off <assistant>` or `queue off all` takes it away.
- The assistant is told the line to run (`run` in front of its command). The command runs as the assistant's own child, with the same rights, folder and sandbox. Your own rules in Claude Code and Codex count for the command behind `run`.
- A session that dies gives its place back. If the queue cannot be reached, commands run as before. A command that did not get its turn says so with an exit code of its own (75), never as a pass.
- Two assistants that check exactly the same code share one run.
- `queue` shows who runs and who waits and why; `queue profile background|balanced|performance|unattended` says how much it may use.
- A connected computer tells Agnozia the kind of work, the project's name, the assistant, and why something waits. Never a command, a file or a text.

## 1.4.1 (23 December 2026)

- First try of the guard with a real Claude Code: it held back every forbidden step. Its messages now say who switched it on and why a step was held back, as facts. Before, Claude took “Stop everything” for a trick by somebody else.

## 1.4.0 (23 December 2026)

Your mandates hold on this computer:

- `guard on <assistant>`: a coding assistant you start yourself asks this program before each step. It answers from your published mandates: apps that go only through Agnozia, commands that are never run or need you, files that are never changed, reading only, and “Stop everything”. `guard` shows where it is on, `guard off` takes it away. It writes one entry into that assistant's own settings file and leaves the rest as it is.
- The rules are fetched at most once a minute. Agnozia hears which rule held something back and in which assistant, never the command, the file or a text.
- Tasks of plans follow the same rules. Where a mandate limits commands, only Claude Code gets the task; where it sends apps only through Agnozia or allows reading only, Codex too, and both start without your other connections. Other AI programs cannot be held to that and do not get it. Protected files are put back before the work is saved.
- A guard is a rail, not a wall: it compares names and patterns, and cannot see what a script does inside.

## 1.3.0 (22 December 2026)

The open points of the security review are closed (see SECURITY-REVIEW.md):

- Commands of an AI program, and anything not plainly inside the task's copy, are asked in the program's window on your computer. An answer from the server is never enough for them.
- Each new test command of a plan is allowed once in the window, for that project; tests run with a short list of plain variables only, without keys, tokens or passwords.
- `confirm here`: all other questions are asked in the window too. `confirm agnozia` goes back to the buttons in Agnozia for those.
- Answers of Agnozia larger than 1 MB are not read.
- No folders of your computer and not its name are sent; errors only by their last 300 characters. `AGNOZIA_NAME` sets a name.
- The version kept for going back is checked by its signature again before it is restored (the version first downloaded by hand: by the checksum written when it was put aside).

## 1.2.0 (22 December 2026)

Security fixes after an independent review (see SECURITY-REVIEW.md):

- A task is refused unless its number is plain letters, digits and dashes, and every branch it names starts with `agnozia/`. Nothing outside the program's own work folder can be removed.
- Hidden files and folders (`.git`, `.github`, `.claude`, `.husky` …) are always asked about, also with other capitals, and links are followed before deciding whether a file is inside the separate copy.
- Git runs without the project's hooks and file monitor; commits skip hooks.
- At most 4 tasks at once (`AGNOZIA_AT_ONCE`, 1 to 20), whatever the server asks for.
- Claude Code is started through the Agent Client Protocol only with an Anthropic API key; otherwise as the `claude` program itself.
- Only absolute folders of PATH are searched for AI programs.
- The settings file is readable only by you (on macOS and Linux).
- Control characters are taken out of names and messages before they are printed.

## 1.1.0 (20 December 2026)

- Updates itself between tasks, only to versions signed with the maker's key, and goes back to the version before if a new one does not reach Agnozia within three minutes. `updates off` switches this off.

## 1.0.0 (20 December 2026)

- First version: connects a computer to Agnozia's Plans, gives tasks to the AI programs found on it, each code task in a separate Git worktree on a branch of its own.
