### 2026-12 — `cloister install`'s dependency install and `artifacts pull` stop what they wait on

- `cloister install` ran pnpm's install of the dependencies before it heard
  any signal, in cloister's own process group, so a stop signal sent to it
  alone ended it and left pnpm running. The dependencies' install is now the
  install's first step: pnpm runs in a process group of its own, which the
  first request to stop ends, and the install starts nothing after it, leaves
  the installed files as they were, and ends with 128 plus the signal's
  number.
- pnpm is given no terminal to read, so it asks nothing and decides by the
  settings in `pnpm-workspace.yaml`. At a terminal, pnpm 12 wrote a
  placeholder into that file for each dependency's build it neither allowed
  nor denied.
- A pnpm that a signal ends ends `cloister install` with 128 plus the
  signal's number, where it ended with 1.
- `cloister artifacts pull` ran each pull the same way, so a stop signal sent
  to it alone left the pull running. Each pull now runs in a process group of
  its own, with no terminal to read, and SIGINT, SIGTERM, SIGHUP and SIGQUIT
  end the pull that runs, start no other, say how many images were pulled,
  and end the command with 128 plus the signal's number. A container runtime
  that cannot start is reported, where its pulls failed without a reason.
