# pi-agent-config

Host-enforced permissions for [pi](https://pi.dev). pi ships with no permission
system — no sandbox, no approval prompts, no tool controls — so this is a
`tool_call` extension that supplies one.

Deny-by-default: anything not explicitly allowed stops and asks.

## Install

```sh
./install.sh
pnpm dlx jiti ~/.pi/agent/permissions.test.ts
```

Copies, not symlinks — on purpose. A dangling symlink makes pi load no extension
at all, which fails **open**. A stale copy still enforces.

## Layout

| file | what it is |
|---|---|
| `extensions/permissions.ts` | the guard; the only file pi loads as an extension |
| `permissions.json` | the policy, re-read on every tool call |
| `permissions.test.ts` | assert-based checks, no framework |
| `AGENTS.md` | context file; tells the model the rules so it stops wasting calls |

`permissions.test.ts` lives beside the extension rather than inside
`extensions/`, because pi auto-loads every `.ts` in that directory and would try
to run the tests as an extension.

## Editing rules

Edit `permissions.json`. It is read on every tool call, so changes apply with no
restart. A key present in the file wins outright — `[]` deletes a rule — while a
key that is absent or the wrong type falls back to the built-in default, so a
broken file fails closed.

| key | effect |
|---|---|
| `bashAllow` | command prefixes that run with no dialog |
| `bashNever` | tokens refused outright; never reach the dialog |
| `bashArgNever` | flags refused, keyed by command (`*` applies to all) |
| `bashUseTool` | verbs a first-class tool covers; blocked with a pointer to it |
| `pathAllow` | roots outside cwd that file tools may touch |
| `pathNever` | paths that may never be **modified** (reads still ask) |
| `allowEnvReads` | once true, `.env` reads stop prompting |

The dialog offers Allow once / Always allow / Deny. "Always allow" writes a
generalised rule back to the JSON — `rg foo bar` becomes `rg`, a file becomes its
directory — and the option label names the rule before you click it.

## Design notes

Each of these exists because something was actually broken, not from theory:

- **Roots are `realpath`'d.** Containment compares resolved paths, so the roots
  must be resolved too — on macOS `/var/...` is `/private/var/...` and a plain
  prefix check never matches.
- **Chaining is checked before the allowlist.** A prefix allowlist means nothing
  if the command can chain past it: `ls && rm -rf ~` starts with `ls `.
- **`bashArgNever` is keyed by command.** `-x` is an exec flag on `fd` and a
  harmless one on `ls` and `go build`. A flat list would break both silently.
- **Bash is not path-checked, tools are.** Hence `bashUseTool`: shelling out to
  `cat` bypasses the containment `read` enforces, so the verbs a tool already
  covers are refused with a pointer to the tool.
- **`pathNever` governs mutation only.** Sealing the policy from reads protects
  nothing — `AGENTS.md` publishes the same rules to the model every turn — and it
  meant pi could not answer "what are my permissions?".
- **A missing `path` only passes for `grep`/`find`/`ls`.** Those default to cwd.
  For `read`/`edit`/`write` a missing path means pi renamed the argument, which
  would silently drop containment, so it asks instead.

## Version drift

Written against **pi 0.84.2**. The extension checks `pi.getAllTools()` at session
start and warns if a known tool has vanished or an unrecognised one appeared —
new tools already fail closed, but silent drift is how a guard rots.

After upgrading pi, run the test file. It is the thing that catches breakage.

## Known ceiling

`python -c "open('.env').read()"` defeats this and always will — bash is
Turing-complete and no list closes it. This stops accidents and redirects the
cases a model actually reaches for. It is not containment. For untrusted code the
answer is an OS boundary (a container, or `sandbox-exec`), not a longer list.
