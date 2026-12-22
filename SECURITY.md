# Reporting a security problem

Please do not open a public issue for a security problem.

Report it privately through GitHub: https://github.com/Agnozia-app/agnozia-runner/security/advisories/new ("Report a vulnerability" under the Security tab). Please include:

- the version (`node agnozia-runner.mjs updates` prints it)
- what an attacker needs: a task, a server answer, a file in the project, or access to the computer
- the steps, and what happens

We answer within 3 working days. Every fix is released as a signed version, and the program updates itself to it unless updates are switched off.

## Supported versions

Only the newest version gets fixes. Version 1.0.0 cannot update itself: download the program again from the Plans page.

## Scope

In scope: this program, its update and signature check, and `verify.mjs`.
Out of scope: the AI programs it starts (report those to their makers), and the Agnozia website and service (report those at https://www.agnozia.app/support; they are not part of this repository).
