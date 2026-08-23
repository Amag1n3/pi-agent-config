import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const POLICY_PATH = join(homedir(), ".pi", "agent", "permissions.json");

export interface Policy {
  /** Bash command prefixes that run with no dialog. */
  bashAllow: string[];
  /** Bash tokens refused outright -- never reach the dialog, so they cannot be clicked through. */
  bashNever: string[];
  /** Flags refused outright, keyed by command. "*" applies to every command. */
  bashArgNever: Record<string, string[]>;
  /** Bash verbs a first-class tool already covers -- blocked, with a pointer to the tool. */
  bashUseTool: string[];
  /** Tools that run with no dialog. Only reaches tools with no other handling:
   *  listing "bash" or "read" here does nothing, they are decided earlier. */
  toolAllow: string[];
  /** Roots outside cwd that file tools may read and write freely. */
  pathAllow: string[];
  /** Roots outside cwd that may be read freely but never written without asking. */
  pathReadAllow: string[];
  /** Paths that may never be modified. Reading them still goes through containment. */
  pathNever: string[];
  /** Once true, .env reads stop prompting. */
  allowEnvReads: boolean;
}

export const DEFAULT_POLICY: Policy = {
  bashAllow: ["ls", "find", "fd", "go build", "go test", "go vet", "gofmt", "git status", "git diff", "git log"],
  bashNever: [
    "npm", "npx", "yarn", "sudo", "rm", "unlink", "trash", "osascript", "git push", "git commit",
    // Interpreters subsume every other rule: one -c argument is read, write, delete and network.
    // Blocking the verbs a tool covers is pointless while `python3 -c` is a click away.
    "python", "python3", "node", "deno", "bun", "ruby", "perl", "php", "sh", "bash", "zsh", "eval",
  ],
  // What makes `find`/`fd` safe to allow: strip execution and write-to-file and they only print paths.
  // Keyed, not flat: `-x`/`-X` are harmless on `ls` and `go build`, which are allowed.
  bashArgNever: {
    "*": ["-exec", "-execdir", "-ok", "-okdir", "-delete", "--exec", "-fprintf", "-fprint", "-fprint0", "-fls"],
    fd: ["-x", "-X", "--exec-batch"],
  },
  // Verbs that print file contents. The read tool does this and is path-checked; bash is not.
  bashUseTool: ["cat", "head", "tail", "less", "more", "sed", "awk", "cut", "nl", "od", "xxd", "strings"],
  // Empty by default: every unrecognised tool asks until it earns a place here.
  toolAllow: [],
  pathAllow: ["~/Desktop/Amogh", "~/.config/opencode"],
  // Readable so pi can see its own instructions and where things live. Writing it
  // still asks: it is the file that defines the rules, and pi shows the content
  // above the dialog, so the click is the diff review.
  pathReadAllow: ["~/.pi/agent/AGENTS.md"],
  // The guard and its policy. Everything else under ~/.pi only asks, so pi can help write extensions.
  pathNever: ["~/.pi/agent/extensions/permissions.ts", "~/.pi/agent/permissions.json"],
  allowEnvReads: false,
};

// Pattern-shaped, so it cannot live in a token list. Not configurable by design.
const EXTRA_NEVER = [/(curl|wget)[^|]*\|\s*(sudo\s+)?(\S*\/)?(ba|z)?sh\b/i];

// Which tool replaces a blocked verb. Anything not listed dumps file contents -> read.
const TOOL_FOR: Record<string, string> = {
  grep: "grep", rg: "grep", egrep: "grep", fgrep: "grep",
  find: "find", fd: "find", tree: "find", ls: "ls",
};

/** First word of a command, with any path stripped, so `/bin/cat` matches `cat`. */
const firstVerb = (command: string) => command.trim().split(/\s+/)[0]?.split("/").pop() ?? "";

// A prefix allowlist is only meaningful if the command cannot chain past the prefix.
const CHAIN = /[;&|`$(){}<>\n\r]/;

const PATH_TOOLS = ["read", "edit", "write", "grep", "find", "ls"];
const MUTATING = ["edit", "write"];
// Loaded as code at startup, in-process, before any tool_call hook. Writes here
// are allowed -- pi should be able to build its own extensions -- but they never
// earn a standing rule. See deriveRule.
const EXT_DIR = "~/.pi/agent/extensions";
// Tools whose `path` is genuinely optional and defaults to cwd. For every other
// path tool a missing path means pi changed the argument name -- ask, never allow.
const OPTIONAL_PATH = ["grep", "find", "ls"];

const expand = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const under = (abs: string, root: string) => abs === root || abs.startsWith(root + sep);
const isEnv = (abs: string) => /(^|\/)\.env(\.|$)/i.test(abs) && !/\.example$/i.test(abs);

function neverMatcher(token: string): RegExp {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(^|[\\s;&|(\`])${escaped}(\\s|$)`, "i");
}

/** Resolve symlinks, so a link inside cwd cannot point outside it. */
function realish(abs: string): string {
  try {
    return realpathSync(abs);
  } catch {
    // Does not exist yet (write). Resolve the parent instead; a deeper missing
    // chain would fail the write anyway.
    // ponytail: one level up, walk further only if a real case needs it
    const parent = dirname(abs);
    if (parent === abs) return abs;
    try {
      return resolve(realpathSync(parent), basename(abs));
    } catch {
      return abs;
    }
  }
}

const isStrings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
const isStringMap = (v: unknown) =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v as object).every(isStrings);

/**
 * Read policy from disk on every call: no cache, no watcher, so edits apply
 * without restarting pi. A key present in the file wins outright (including an
 * empty array, which is how you delete a rule); anything absent or malformed
 * falls back to the default, so a broken file fails closed.
 */
export function loadPolicy(path: string = POLICY_PATH): Policy {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const out = { ...DEFAULT_POLICY };
    for (const key of ["bashAllow", "bashNever", "pathAllow", "pathNever", "pathReadAllow", "bashUseTool", "toolAllow"] as const) {
      if (isStrings(raw[key])) out[key] = raw[key] as string[];
    }
    if (isStringMap(raw.bashArgNever)) out.bashArgNever = raw.bashArgNever as Record<string, string[]>;
    if (typeof raw.allowEnvReads === "boolean") out.allowEnvReads = raw.allowEnvReads;
    return out;
  } catch {
    return DEFAULT_POLICY;
  }
}

export type Verdict = "allow" | "confirm" | "block";

/** Pure decision, so it is testable without a running pi. */
export function decide(toolName: string, input: any, cwd: string, policy: Policy): Verdict {
  if (toolName === "bash") {
    const c = String(input?.command ?? "").trim();
    const tokens = c.split(/\s+/);
    const verb = firstVerb(c);

    // `/usr/bin/python3` must match the token `python3`: `/` is neither `^` nor an
    // operator, so neverMatcher misses every absolute-path spelling of a blocked verb.
    // First token only -- stripping argument paths would block `ls /bin/sh`.
    // ponytail: `env /bin/sh -c ...` still reaches a dialog; a wrapper list
    // (env/nice/xargs/command/exec) is the upgrade if anything ever reaches for it
    const normalised = [verb, ...tokens.slice(1)].join(" ");
    if (policy.bashNever.some((t) => neverMatcher(t).test(c) || neverMatcher(t).test(normalised)))
      return "block";
    if (EXTRA_NEVER.some((re) => re.test(c))) return "block";

    const bannedArgs = [...(policy.bashArgNever["*"] ?? []), ...(policy.bashArgNever[verb] ?? [])];
    if (tokens.some((t) => bannedArgs.includes(t))) return "block";

    // Checked before CHAIN so `cat x | head` says "use the read tool", not "chained".
    if (policy.bashUseTool.includes(verb)) return "block";

    if (CHAIN.test(c)) return "confirm";
    // ponytail: `go build`/`go test` execute repo code by design -- accepted ceiling,
    // the upgrade path is a container, not more regex
    return policy.bashAllow.some((q) => c === q || c.startsWith(q + " ")) ? "allow" : "confirm";
  }

  // Tools with no path semantics -- MCP, web_search, task. Deny-by-default unless listed.
  if (!PATH_TOOLS.includes(toolName)) return policy.toolAllow.includes(toolName) ? "allow" : "confirm";

  // A search pattern can walk out of cwd even when `path` is absent.
  for (const key of ["pattern", "glob"]) {
    if (String(input?.[key] ?? "").includes("..")) return "confirm";
  }

  const p = input?.path;
  if (p == null || p === "") {
    // Version drift guard: if a future pi renames this argument, `read`/`edit`/`write`
    // would silently lose containment. Only the tools that legitimately omit it pass.
    return OPTIONAL_PATH.includes(toolName) ? "allow" : "confirm";
  }

  const abs = realish(resolve(cwd, String(p)));

  // Mutation only. Reading the policy protects nothing -- AGENTS.md publishes the same
  // rules to the model every turn -- and sealing it means pi cannot answer "what are my
  // permissions?". Reads fall through to containment below, which asks.
  if (MUTATING.includes(toolName) && policy.pathNever.some((r) => under(abs, realish(expand(r)))))
    return "block";

  // `.git/config` sets core.pager, which allowlisted `git log` would then execute.
  if (MUTATING.includes(toolName) && abs.split(sep).includes(".git")) return "block";

  // Asks rather than blocks, so "Always allow" can flip allowEnvReads once trusted.
  if (isEnv(abs) && !policy.allowEnvReads) return "confirm";

  // Roots must be resolved too: `abs` has been through realpath, and on macOS a
  // plain cwd like /var/... resolves to /private/var/..., which would never match.
  const roots = [cwd, ...policy.pathAllow.map(expand)];
  if (!MUTATING.includes(toolName)) roots.push(...policy.pathReadAllow.map(expand));
  return roots.map(realish).some((r) => under(abs, r)) ? "allow" : "confirm";
}

type Rule = { key: keyof Policy; value: string | true; label: string };

/**
 * Turn one approved call into a rule general enough to match again. Persisting the
 * raw command or full file path would create a rule that never fires twice.
 */
export function deriveRule(toolName: string, input: any, cwd: string): Rule | undefined {
  if (toolName === "bash") {
    const c = String(input?.command ?? "").trim();
    // `ls x; python3 -c "..."` must never be offered as "always allow (ls)".
    if (CHAIN.test(c)) return undefined;
    const parts = c.split(/\s+/);
    if (!parts[0]) return undefined;
    const value = parts[0] === "git" && parts[1] ? `git ${parts[1]}` : parts[0];
    return { key: "bashAllow", value, label: value };
  }
  // Nothing path-shaped to generalise: persist the tool name itself.
  if (!PATH_TOOLS.includes(toolName)) return { key: "toolAllow", value: toolName, label: toolName };

  const p = input?.path;
  if (p == null || p === "") return undefined;
  const abs = realish(resolve(cwd, String(p)));
  if (isEnv(abs)) return { key: "allowEnvReads", value: true, label: ".env reads" };
  // A path rule here would be standing permission to silently replace code pi
  // executes at startup. One click on "Always allow" and the review gate is gone
  // for that file forever. Undefined -> "Allow once" is the only grant on offer.
  if (MUTATING.includes(toolName) && under(abs, realish(expand(EXT_DIR)))) return undefined;
  // The exact file, never its directory. Generalising to dirname is unbounded
  // upward: `~/.zshrc` would grant the whole home directory, `~/.ssh` included.
  // Bash rules must generalise (`rg foo bar` -> `rg`) or they never fire twice;
  // path rules do not -- approving one file and getting that file back is useful.
  return MUTATING.includes(toolName)
    ? { key: "pathAllow", value: abs, label: `writes to ${shortPath(abs)}` }
    : { key: "pathReadAllow", value: abs, label: `reads of ${shortPath(abs)}` };
}

/** Read the file back before writing so a concurrent edit is not clobbered. */
export function persist(rule: Rule, path: string = POLICY_PATH): void {
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    current = { ...DEFAULT_POLICY };
  }
  if (rule.key === "allowEnvReads") {
    current.allowEnvReads = true;
  } else {
    const list = isStrings(current[rule.key]) ? (current[rule.key] as string[]) : [...DEFAULT_POLICY[rule.key] as string[]];
    if (!list.includes(rule.value as string)) list.push(rule.value as string);
    current[rule.key] = list;
  }
  writeFileSync(path, JSON.stringify(current, null, 2) + "\n");
}

/** Shorten a path for a dialog label. The rule still persists in full. */
function shortPath(abs: string): string {
  const h = homedir();
  const s = abs.startsWith(h + sep) ? "~" + abs.slice(h.length) : abs;
  if (s.length <= 52) return s;
  const parts = s.split(sep);
  return parts.length > 3 ? `…${sep}${parts.slice(-3).join(sep)}` : s;
}

const summarise = (input: any) => {
  const s = typeof input?.command === "string" ? input.command : (input?.path ?? JSON.stringify(input ?? {}));
  return String(s).length > 90 ? String(s).slice(0, 87) + "..." : String(s);
};

/** Say why, and where to go instead -- a bare refusal makes the model retry blindly. */
function blockReason(toolName: string, input: any, policy: Policy): string {
  if (toolName === "bash") {
    const verb = firstVerb(String(input?.command ?? ""));
    if (policy.bashUseTool.includes(verb)) {
      return `\`${verb}\` is not available. Use the ${TOOL_FOR[verb] ?? "read"} tool instead.`;
    }
  }
  return `Blocked ${toolName}`;
}

/** Tool surface this policy was written against (pi 0.84.2). */
const KNOWN_TOOLS = ["bash", "read", "edit", "write", "grep", "find", "ls", "web_search", "source_check", "fetch_content", "get_search_content"];

export default function (pi: ExtensionAPI) {
  // Unknown tools already fail closed, but silent drift is how a guard rots. Say it out loud.
  pi.on("session_start", async (_event, ctx) => {
    const live = pi.getAllTools().map((t) => t.name);
    const added = live.filter((n) => !KNOWN_TOOLS.includes(n));
    const gone = KNOWN_TOOLS.filter((n) => !live.includes(n));
    if (gone.length) ctx.ui.notify(`permissions: expected tool(s) missing — ${gone.join(", ")}. Policy may be stale.`, "error");
    if (added.length) ctx.ui.notify(`permissions: ${added.length} unrecognised tool(s) — all will ask. ${added.join(", ")}`, "warning");
  });

  pi.on("tool_call", async (event, ctx) => {
    const policy = loadPolicy();
    const blocked = { block: true as const, reason: blockReason(event.toolName, event.input, policy) };
    const verdict = decide(event.toolName, event.input, ctx.cwd, policy);
    if (verdict === "allow") return;
    if (verdict === "block" || !ctx.hasUI) return blocked;

    // Derived before the dialog so the option can name the rule it would write:
    // "Always allow" on `cat .env` silently persists a bare `cat` otherwise.
    // Only offer "Always allow" when there is a rule to write. Otherwise the option
    // silently behaves as "Allow once", which reads as a grant that never happened.
    const rule = deriveRule(event.toolName, event.input, ctx.cwd);
    const always = rule ? `Always allow (${rule.label})` : undefined;

    const choice = await ctx.ui.select(
      `Permissions — ${event.toolName}: ${summarise(event.input)}`,
      always ? ["Allow once", always, "Deny"] : ["Allow once", "Deny"],
    );
    if (choice === "Allow once") return;
    // An explicit Deny hands the turn back rather than letting the model keep going:
    // you almost always want to redirect it immediately. Automatic blocks deliberately
    // do NOT terminate, so the model can act on the reason and reach for the right tool.
    if (choice !== always) return { ...blocked, terminate: true };
    if (!rule) return; // nothing general enough to persist; allow this once
    persist(rule);
    ctx.ui.notify(`permissions: always allowing ${rule.label}`, "info");
  });
}
