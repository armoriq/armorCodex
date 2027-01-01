import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const EVERY_OPERAND = new Set(["rm", "tee", "truncate", "chmod", "chown", "touch", "unlink", "shred", "mkdir"]);
const INTO_DESTINATION = new Set(["cp", "install", "ln"]);
const WRITE_COMMANDS = new Set([...EVERY_OPERAND, ...INTO_DESTINATION, "mv", "sed", "dd"]);
const SEPARATOR = /^(&&|\|\||[;|&\n(){}])$/;
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SUBSTITUTION = /\$\(([^()]*)\)|`([^`]*)`/g;
const MAX_DEPTH = 8;
const TARGETED = new Set([...WRITE_COMMANDS, "cd", "pushd"].filter((name) => name !== "sed" && name !== "dd"));
const READ_ONLY = new Set([
  "cat",
  "ls",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "wc",
  "stat",
  "file",
  "jq",
  "diff",
  "cmp",
  "test",
  "[",
  "[[",
  "echo",
  "printf",
  "md5",
  "md5sum",
  "shasum",
  "sha256sum",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "du",
  "od",
  "hexdump",
  "strings",
  "cut",
  "tr",
  "nl",
  "pwd",
  "true",
  "false"
]);
const STATE_NAMES = [
  "policy.json",
  "runtime.json",
  "keeper.lease",
  "revoke-requests.jsonl",
  "posture",
  "bundles",
  "bundle-refusals",
  "policy-pending.json",
  "policy-profiles.json",
  "policy-shadow.jsonl",
  "monitor.jsonl",
  "usage-sync.log",
  "obs-ship.log",
  "policy-holds",
  "policy-decisions",
  "tool-starts",
  "usage-live",
  "credentials.json",
  "org-mode.json"
];
const STATE_PATTERN = /^obs-turn\..+\.ndjson$/;
const POLICY_ADMIN =
  /armor-policy-commands|handleArmorPolicyCommand|applyPolicyCommand|persistNextState|stageAndFormat|policy-pending/i;
const INTERPRETERS = new Set([
  "node",
  "nodejs",
  "bun",
  "deno",
  "tsx",
  "ts-node",
  "npx",
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "source",
  ".",
  "eval",
  "python",
  "python3",
  "perl",
  "ruby",
]);
const EXPANSION = /\$(?!HOME\b|\{HOME\})[\w{(]|`/;
const OPERATOR =
  /&&|\|\||&>>?|\d*>&(?:\d+|-)|\d*>>?\|?|\d*<<<|\d*<<-?|\d*<&(?:\d+|-)|\d*<>?|[;|&\n(){}]/.source;
const WORD_PART = /`[^`]*`|"(?:\\.|[^"\\])*"|'[^']*'|\\[^]|[^\s"'`\\;&|<>(){}$]|\$/.source;
const BRACES = /\$\{[^}]*\}/.source;
const PARENS = /\$\([^)]*\)/.source;
const tokenPattern = (...expansions) =>
  new RegExp(`[ \\t]*(?:(${OPERATOR})|((?:${[...expansions, WORD_PART].join("|")})+))`, "y");
const TOKEN = tokenPattern(BRACES, PARENS);
const TOKEN_BRACES = tokenPattern(BRACES);
const TOKEN_PARENS = tokenPattern(PARENS);
const TOKEN_PLAIN = tokenPattern();
// No system opens a longer path.
const PATH_MAX = 4096;

const WRAPPERS = {
  sudo: { withValue: new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U"]) },
  doas: { withValue: new Set(["-u", "-C"]) },
  env: { withValue: new Set(["-u", "-C", "-S"]) },
  nice: { withValue: new Set(["-n"]) },
  exec: { withValue: new Set(["-a"]) },
  timeout: { withValue: new Set(["-s", "-k"]), positional: 1 },
  xargs: { withValue: new Set(["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a"]), stdin: true },
  nohup: {},
  command: {},
  builtin: {},
  time: {},
  stdbuf: {},
  setsid: {},
  caffeinate: { withValue: new Set(["-t", "-w"]) },
};

const unquote = (raw) =>
  raw.replace(
    /\\([^])|"((?:\\.|[^"\\])*)"|'([^']*)'/g,
    (_, escaped, dq, sq) => escaped ?? dq?.replace(/\\(.)/g, "$1") ?? sq
  );

const QUOTED = /\$\$|\$'(?:\\[^]|[^'\\])*'|\$(?=")|'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^]/.source;
const EVERY_QUOTED = new RegExp(QUOTED, "g");
const piecePattern = (...expansions) =>
  new RegExp(`${[QUOTED, ...expansions].join("|")}|[ \\t;&|()>\`]+|[^\\s;&|()<>\`'"\\\\$#]+|[^]`, "y");
const PIECE_BRACES = piecePattern("\\$\\{[^}]*\\}");
const PIECE_PLAIN = piecePattern();
const HEREDOC = /<<(-?)[ \t]*((?:\$'(?:\\.|[^'\\\n])*'|'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|()<>`'"\\])+)/y;
const ANSI = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

const untilNul = (text) => (text.includes("\0") ? text.slice(0, text.indexOf("\0") + 1) : text);

/** The text of $'...', which reads escapes, in plain single quotes. */
function plainQuotes(body) {
  const text = body.replace(
    /\\(?:c([^])|x\{([\da-fA-F]*)\}?|x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3})|([^]))/g,
    (_, control, braced, hex, short, long, octal, char) => {
      if (control) return control === "?" ? "\x7f" : String.fromCharCode(control.toUpperCase().charCodeAt(0) & 31);
      if (char !== undefined) return ANSI[char] ?? char;
      const code = octal ? parseInt(octal, 8) & 255 : parseInt((braced?.slice(-2) ?? hex ?? short ?? long) || "0", 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
  );
  // The text ends at a NUL, which stays as a mark for `endings`.
  return `'${untilNul(text).replace(/'/g, "'\\''")}'`;
}

/** After a NUL, bash goes on behind the closing quote and zsh drops the rest of the word. */
const endings = (word) =>
  word?.includes("\0") ? [word.replaceAll("\0", ""), word.slice(0, word.indexOf("\0"))] : [word];

/** A NUL in a command name or an option. The shells differ on what it runs, and nobody types it. */
const hidesCommand = (argv, cmd) =>
  [argv[0], cmd[0], ...argv.filter((word) => word.startsWith("-"))].some((word) => word?.includes("\0"));

const dropLineEnds = (text) => text.replace(/\\([^])/g, (pair, next) => (next === "\n" ? "" : pair));

function readQuoted(part) {
  if (part === "$") return "";
  if (part.startsWith("$'")) return plainQuotes(part.slice(2, -1));
  return part[0] === "'" ? part : dropLineEnds(part);
}

/** A backslash at the end of a line joins it to the next one, except in single quotes. */
export const joinLines = (command) =>
  command.includes("\\\n") ? command.replace(EVERY_QUOTED, (part) => (/^\$?'/.test(part) ? part : dropLineEnds(part))) : command;

const joined = (command) => (/\\\n|\$['"]/.test(command) ? command.replace(EVERY_QUOTED, readQuoted) : command);

const blankQuotes = (text) => text.replace(/['"\\]/g, " ");

/** Finds where the text of a here-document ends. Asked only with rising positions. */
function heredocEnds(command) {
  const plain = new Map();
  const untabbed = new Map();
  const add = (lines, line, at) => (lines.has(line) ? lines.get(line).push(at) : lines.set(line, [at]));
  let at = 0;
  for (const line of command.split("\n")) {
    add(plain, line, at);
    add(untabbed, line.replace(/^\t+/, ""), at);
    at += line.length + 1;
  }
  return ({ tabs, word }, from) => {
    const places = (tabs ? untabbed : plain).get(word) ?? [];
    let next = 0;
    while (places[next] < from) next++;
    places.splice(0, next);
    return places[0];
  };
}

/**
 * The same, where a # at the start of a word opens a comment and << a here-document. A quote in either opens
 * nothing, so it is blanked. The words stay, because a shell can be the one that reads the here-document.
 * With `scripts`, that text is read as a script of its own, and only a quote that never closes is blanked.
 * Below zero, << opens nothing, as in arithmetic.
 */
function withComments(command, scripts, dropsComments = false, inside = false) {
  let text = "";
  let wordStart = true;
  let heredocs = [];
  let arithmetic = false;
  let endOf;
  const lastBrace = command.lastIndexOf("}");
  let end = 0;
  spend(command.length);
  for (let at = 0; at < command.length; at = end) {
    spend(PIECE_COST);
    const pattern = at < lastBrace ? PIECE_BRACES : PIECE_PLAIN;
    pattern.lastIndex = at;
    let [piece] = pattern.exec(command);
    end = pattern.lastIndex;
    if (piece === "#" && wordStart) {
      const next = command.indexOf("\n", at);
      end = next === -1 ? command.length : next;
      piece = dropsComments ? "" : blankQuotes(command.slice(at, end)).replace(/`|\$(?=[({])/g, " ");
    } else if (piece === "\n") {
      wordStart = true;
      for (const heredoc of heredocs) {
        endOf ??= heredocEnds(command);
        const last = endOf(heredoc, end);
        if (last === undefined) continue;
        const body = command.slice(end, last);
        piece += scripts ? withComments(body, scripts - 1, dropsComments, true) : blankQuotes(dropLineEnds(body));
        end = last;
      }
      heredocs = [];
    } else if (piece === "<") {
      wordStart = true;
      HEREDOC.lastIndex = at;
      const match = scripts < 0 || (arithmetic && !scripts) || command[at - 1] === "<" || command[at + 2] === "<" ? null : HEREDOC.exec(command);
      if (match) heredocs.push({ tabs: match[1] === "-", word: unquote(joined(match[2])) });
    } else if (piece === "\\\n") {
      piece = "";
    } else if (inside && /^['"]$/.test(piece)) {
      piece = " ";
    } else {
      wordStart = /^[ \t;&|()>`]/.test(piece);
      if (wordStart && /\(\(|\)\)/.test(piece)) arithmetic = piece.lastIndexOf("((") > piece.lastIndexOf("))");
      if (piece !== "$" || command[end] === '"') piece = readQuoted(piece);
    }
    text += piece;
  }
  return text;
}

const CLOSERS = { "$(": ")", "${": "}", "`": "`", "(": ")", '"': '"' };
const OPENERS = {
  undefined: /^(?:"|\$\(|`)$/,
  '"': /^(?:\$[({]|`)$/,
  "${": /^(?:"|\$[({]|`)$/,
  "`": /^(?:"|\$[({])$/,
  "$(": /^(?:"|\$[({]|`|\()$/,
  "(": /^(?:"|\$[({]|`|\()$/
};
const NESTED = /\\[^]|\$'(?:\\[^]|[^'\\])*'|\$[({]|[`"'()}]|[^\\$`"'()}]+|[^]/y;

/**
 * Reads quotes and expansions as levels, as a shell does. Gives the text of each outermost
 * substitution, the rest after one that may go on, and the command with the quotes of an expansion inside double quotes blanked, so
 * that the double quotes end where the shell ends them.
 */
function readNesting(command) {
  const inner = [];
  const open = [];
  let text = "";
  let start = -1;
  let rest = null;
  let openSubstitutions = 0;
  const isSubstitution = (level) => level === "$(" || level === "`";
  let at = 0;
  spend(command.length);
  while (at < command.length) {
    spend(PIECE_COST);
    NESTED.lastIndex = at;
    let [piece] = NESTED.exec(command);
    const from = at;
    at = NESTED.lastIndex;
    const depth = open.length;
    const level = open.at(-1);
    const isPlain = level === '"' || level === "${";
    if (isPlain && piece.startsWith("$'")) {
      piece = "$";
      at = from + 1;
    } else if (piece === "'" && !isPlain) {
      const close = command.indexOf("'", at);
      if (close === -1) break;
      at = close + 1;
      piece = command.slice(from, at);
    } else if (piece === CLOSERS[level]) {
      open.pop();
      if (isSubstitution(level) && --openSubstitutions === 0) {
        inner.push(command.slice(start, from));
        // A ) in a `case` ends a pattern, not the substitution. Any later rest is inside the first one.
        if (rest === null && /\bcase\b/.test(inner.at(-1))) rest = command.slice(start);
        start = -1;
      }
    } else if (OPENERS[level].test(piece)) {
      if (isSubstitution(piece) && openSubstitutions++ === 0) start = at;
      open.push(piece);
    }
    text += open[0] === '"' && depth > 1 && open.length > 1 ? blankQuotes(piece) : piece;
  }
  if (start !== -1) inner.push(command.slice(start));
  return { text: text + command.slice(text.length), inner, rest };
}

/** A substitution as it is written, and with the escapes that backticks and quotes take off. */
const unescaped = (body) => (body.includes("\\") ? [body, body.replace(/\\([$`"\\])/g, "$1")] : [body]);

function quoteReadings(text) {
  const levels = [...(text.includes("#") ? [-1] : []), ...(text.includes("<<") ? [0, MAX_DEPTH] : [])];
  // Both with and without the words of a comment: they can hide the destination before them.
  return [
    joined(text),
    ...levels.flatMap((scripts) => [withComments(text, scripts), ...(text.includes("#") ? [withComments(text, scripts, true)] : [])])
  ];
}

// Where a # opens a comment depends on the shell. Checking one reading only fails open: a # wrongly
// taken for a comment hides the rest of its line.
function readingsOf(command) {
  // bash reads $$ and then a plain quote, zsh reads $ and then a $'...' quote.
  const texts = command.includes("$$'") ? [command, command.replaceAll("$$'", () => "\\$$'")] : [command];
  const readings = texts.flatMap(quoteReadings);
  const known = new Set([...texts, ...readings]);
  const nested = [...known].map((text) => readNesting(text).text).filter((text) => !known.has(text));
  readings.push(...nested.flatMap(quoteReadings));
  return [...new Set([...readings, ...readings.map(withLists)])];
}

/** Thrown when a command would take too long to check. The caller has to refuse it. */
export class TooComplexError extends Error {}

// Characters read for one check. An ordinary command stays far below the limit.
let charsRead = 0;
const MAX_CHARS_READ = 100_000_000;
// What a piece of text, a pattern and a path cost to read, in characters.
const PIECE_COST = 10;
const PATTERN_COST = 500;
const PATH_COST = 60;

function spend(chars) {
  charsRead += chars;
  if (charsRead > MAX_CHARS_READ) throw new TooComplexError("too much to read");
}

// A private-use character that stands for any text: a zsh group, or a list too long to write out.
const ANY = "\uE000";
const MAX_LIST_WORDS = 1000;
const MAX_LISTS = 50;
const itemPattern = (...expansions) =>
  new RegExp(`${[QUOTED, ...expansions].join("|")}|\`[^\`]*\`|[{}(),\\n;&<>]|[ \\t]+|[^{}(),\\s;&<>\`'"\\\\$]+|[^]`, "y");
const ITEM = itemPattern(BRACES, PARENS);
const ITEM_BRACES = itemPattern(BRACES);
const ITEM_PARENS = itemPattern(PARENS);
const ITEM_PLAIN = itemPattern();

/** Quoted text, expansions and runs of plain text, with each brace, parenthesis and comma on its own. */
function wordItems(command) {
  const items = [];
  const lastBrace = command.lastIndexOf("}");
  const lastParen = command.lastIndexOf(")");
  for (let at = 0; at < command.length; ) {
    const withParens = at < lastParen;
    const pattern = at < lastBrace ? (withParens ? ITEM : ITEM_BRACES) : withParens ? ITEM_PARENS : ITEM_PLAIN;
    pattern.lastIndex = at;
    spend(PIECE_COST);
    items.push(pattern.exec(command)[0]);
    at = pattern.lastIndex;
  }
  return items;
}

/** {a..e} and {1..9}, or null. More numbers than a few stand for any text, or on their own for the two ends. */
function sequence(text, isWholeWord) {
  const [, from, to, step] = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/.exec(text) ?? [];
  if (from === undefined || /\d/.test(from) !== /\d/.test(to)) return null;
  const numeric = /\d/.test(from);
  const [first, last] = numeric ? [Number(from), Number(to)] : [from.charCodeAt(0), to.charCodeAt(0)];
  const by = Math.max(1, Math.abs(Number(step ?? 1)));
  const steps = Math.floor(Math.abs(last - first) / by);
  if (steps > 64) return isWholeWord ? [from, to] : [ANY];
  return Array.from({ length: steps + 1 }, (_, i) => {
    const n = first <= last ? first + i * by : first - i * by;
    return numeric ? `${n}` : String.fromCharCode(n);
  });
}

/** The first brace list in a word: where it opens and closes, and its parts, or null. */
function firstList(items) {
  const open = [];
  let first = null;
  for (let i = 0; i < items.length; i++) {
    if (items[i] === "{") open.push([i]);
    else if (items[i] === ",") open.at(-1)?.push(i);
    else if (items[i] === "}" && open.length) {
      const cuts = open.pop();
      if (first && first.open < cuts[0]) continue;
      const isWholeWord = cuts[0] === 0 && i === items.length - 1;
      const range = cuts.length === 1 && i - cuts[0] < 9 ? sequence(items.slice(cuts[0] + 1, i).join(""), isWholeWord) : null;
      if (cuts.length > 1 || range) first = { open: cuts[0], close: i, cuts, range };
    }
  }
  return first;
}

/** The words that a word with brace lists stands for. A brace that is no list is escaped. */
function expandLists(items, lists = 0) {
  const list = items.includes("{") ? firstList(items) : null;
  if (!list) return [items.map(escapeBrace).join("")];
  if (lists > MAX_LISTS) {
    throw new TooComplexError("too many brace lists");
  }
  const { open, close, cuts, range } = list;
  const parts = range ?? cuts.flatMap((cut, i) => expandLists(items.slice(cut + 1, cuts[i + 1] ?? close), lists + 1));
  const before = items.slice(0, open).map(escapeBrace).join("");
  const after = expandLists(items.slice(close + 1), lists + 1);
  const words = parts.length * after.length;
  if (words > MAX_LIST_WORDS) {
    throw new TooComplexError("too many brace lists");
  }
  const length = (list) => list.reduce((sum, text) => sum + text.length, 0);
  spend(words * (before.length + PIECE_COST) + after.length * length(parts) + parts.length * length(after));
  return parts.flatMap((part) => after.map((rest) => before + part + rest));
}

const escapeBrace = (item) => (item === "{" || item === "}" ? `\\${item}` : item);

/** For each ( the index of the ) that closes it, unless there is more than a pattern between them. */
function groupEnds(items) {
  const ends = new Map();
  let open = [];
  items.forEach((item, i) => {
    if (/^[\s;&<>]/.test(item)) open = [];
    else if (item === "(") open.push(i);
    else if (item === ")" && open.length) ends.set(open.pop(), i);
  });
  return ends;
}

/** The command with its brace lists written out, and each zsh group such as (a|b) as any text. */
function withLists(command) {
  if (!/[{(]/.test(command)) return command;
  const items = wordItems(command);
  const ends = groupEnds(items);
  let text = "";
  let word = [];
  let inArguments = false;
  const endWord = () => {
    if (word.length) {
      text += expandLists(word).join(" ");
      inArguments = true;
    }
    word = [];
  };
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const alone = !word.length && (item === "{" || item === "}") && /^(?:[\s;&)]|$)/.test(items[i + 1] ?? "");
    const end = item === "(" && (word.length || inArguments) ? ends.get(i) : undefined;
    if (end !== undefined) {
      if (/[@?*+!]$/.test(word.at(-1) ?? "")) word.push(word.pop().slice(0, -1));
      word.push(ANY);
      i = end;
    } else if (alone || /^[\s;&<>()]/.test(item)) {
      endWord();
      text += item;
      if (!/^[ \t<>]/.test(item)) inArguments = false;
    } else word.push(item);
  }
  endWord();
  return text;
}

/** The tokens, without a part that cannot be read, such as a quote that never closes. */
function readTokens(command) {
  let end = command.length;
  while (command[end - 1] === " " || command[end - 1] === "\t") end--;
  const text = command.slice(0, end);
  const tokens = [];
  const lastBrace = text.lastIndexOf("}");
  const lastParen = text.lastIndexOf(")");
  let at = 0;
  let complete = true;
  while (at < text.length) {
    // An expansion with no closer left is not tried, since each one would scan to the end.
    const withParens = at < lastParen;
    const pattern = at < lastBrace ? (withParens ? TOKEN : TOKEN_BRACES) : withParens ? TOKEN_PARENS : TOKEN_PLAIN;
    pattern.lastIndex = at;
    const m = pattern.exec(text);
    if (!m) {
      complete = false;
      while (text[at] === " " || text[at] === "\t") at++;
      at++;
      continue;
    }
    at = pattern.lastIndex;
    tokens.push(m[1] !== undefined ? { op: m[1] } : { word: unquote(m[2]) });
  }
  return { tokens, complete };
}

function simpleCommands(tokens, { includeInputRedirects = false } = {}) {
  const commands = [{ argv: [], redirects: [], after: "" }];
  for (let i = 0; i < tokens.length; i++) {
    const { op, word } = tokens[i];
    const current = commands.at(-1);
    if (word !== undefined) current.argv.push(word);
    else if (SEPARATOR.test(op)) {
      // A new line after &&, || or | goes on with the same chain, and so does the & of |&.
      const joins = op === "\n" ? /^(?:&&|\|\|?)$/ : /^\|$/;
      const goesOn = /^[\n&]$/.test(op) && joins.test(current.after) && !current.argv.length && !current.redirects.length;
      if (!goesOn) commands.push({ argv: [], redirects: [], after: op });
    }
    else if (!/&(\d|-)/.test(op) && tokens[i + 1]?.word !== undefined) {
      i++;
      if (op.includes(">") || (includeInputRedirects && /^\d*<$/.test(op))) {
        current.redirects.push(tokens[i].word);
      }
    }
  }
  return commands;
}

export function shellPathOperands(command) {
  if (typeof command !== "string") return [];
  charsRead = 0;
  const found = new Set();
  for (const text of readingsOf(command)) {
    const { tokens } = readTokens(text);
    for (const { argv, redirects } of simpleCommands(tokens, { includeInputRedirects: true })) {
      const args = unwrap(argv).argv.slice(1).filter((word) => !word.startsWith("-"));
      for (const word of [...args, ...redirects].flatMap(endings)) found.add(word);
    }
  }
  return [...found].filter((word) => word && !word.includes(ANY));
}

function unwrap(argv) {
  let i = 0;
  let stdin = false;
  for (;;) {
    while (/^\w+=/.test(argv[i] ?? "") || KEYWORDS.has(argv[i])) i++;
    const spec = WRAPPERS[path.basename(argv[i] ?? "")];
    if (!spec) return { argv: argv.slice(i), stdin };
    stdin ||= Boolean(spec.stdin);
    i++;
    while (argv[i]?.startsWith("-")) i += spec.withValue?.has(argv[i]) ? 2 : 1;
    i += spec.positional ?? 0;
  }
}

function operands(args) {
  const files = [];
  let targetDir;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-t" || args[i] === "--target-directory") targetDir = args[++i];
    else if (args[i].startsWith("--target-directory=")) targetDir = args[i].slice(19);
    else if (!args[i].startsWith("-")) files.push(args[i]);
  }
  return { files, targetDir };
}

/** The last segment of a source as zsh reads it, where a class can hold a slash. */
function looseNames(dest, source) {
  if (!isLoose(source)) return [];
  return [`${dest}/${source.slice(source.lastIndexOf("/", source.indexOf("[")) + 1)}`];
}

function destinations(args) {
  const { files, targetDir } = operands(args);
  const dest = targetDir ?? files.at(-1);
  if (!dest) return [];
  // Too long to open as written, but an expansion can come out short. Nobody types one, so it counts as a hit.
  if (dest.includes("\0")) return [null];
  if (dest.length > PATH_MAX) return [SPECIAL.test(dest) ? null : dest];
  const sources = targetDir ? files : files.slice(0, -1);
  spend(sources.length * dest.length);
  return [dest, ...sources.flatMap((s) => [path.join(dest, path.basename(s)), ...looseNames(dest, s)])];
}

const RECURSIVE = /^(-[a-zA-Z]*R|--recursive$)/;
const whole = (words) => words.map((word) => ({ word, whole: true }));
const exact = (words) => words.map((word) => ({ word, whole: false }));

function commandTargets([name, ...args]) {
  const command = path.basename(name ?? "");
  if (command === "mv") {
    const { files, targetDir } = operands(args);
    return [...whole(targetDir ? files : files.slice(0, -1)), ...exact(destinations(args))];
  }
  if (command === "rm") return whole(operands(args).files);
  if (command === "ln") {
    const { files, targetDir } = operands(args);
    return [...exact(destinations(args)), ...whole(targetDir ? files : files.slice(0, -1))];
  }
  if ((command === "chmod" || command === "chown") && args.some((a) => RECURSIVE.test(a)))
    return whole(operands(args).files);
  if (command === "cp" && args.some((a) => /^-[a-zA-Z]*[rRa]|^--(?:rec|ar)/.test(a))) {
    // With -T, or a source such as `dir/.`, the files go straight into the destination.
    const merges = args.some((a) => /^-[a-zA-Z]*T|^--no-t|\/\.{0,2}$/.test(a));
    const [dest, ...inside] = destinations(args);
    return [...(merges ? whole : exact)(dest === undefined ? [] : [dest]), ...whole(inside)];
  }
  if (EVERY_OPERAND.has(command)) return exact(operands(args).files);
  if (INTO_DESTINATION.has(command)) return exact(destinations(args));
  if (command === "sed" && args.some((a) => /^(-i|--in-place)/.test(a)))
    return exact(operands(args).files);
  if (command === "dd")
    return exact(args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3)));
  return [];
}

const expandHome = (word) => word.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());
const expandHomeAll = (text) =>
  text.replace(/(^|[\s=:'"(])~(?=\/|$|[\s'")])/g, `$1${homedir()}`).replace(/\$HOME\b|\$\{HOME\}/g, homedir());

const MAX_NAMES = 5000;

/** The names in a folder and below, or null when they are too many or cannot be read. */
function namesInside(folder) {
  const names = [];
  const folders = [folder];
  while (folders.length) {
    if (names.length > MAX_NAMES) return null;
    try {
      for (const entry of readdirSync(folders[0], { withFileTypes: true })) {
        names.push(entry.name);
        if (entry.isDirectory()) folders.push(path.join(folders[0], entry.name));
      }
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return null;
    }
    folders.shift();
  }
  return names;
}

function stateNames(protectedPaths) {
  const names = new Set([...STATE_NAMES, ...protectedPaths.map((p) => path.basename(p))]);
  for (const dir of protectedPaths) {
    try {
      for (const entry of readdirSync(dir)) names.add(entry);
    } catch {}
  }
  return { has: (name) => names.has(name) || STATE_PATTERN.test(name), all: [...names, "obs-turn.0.ndjson"] };
}

function containsPath(text, target) {
  for (let at = text.indexOf(target); at !== -1; at = text.indexOf(target, at + 1)) {
    if (!/[\w.-]/.test(text[at + target.length] ?? "")) return true;
  }
  return false;
}

const SPECIAL = /[$`*?[\uE000]/;

// Kept for one check only, so a link that changes later is read again.
let realPaths = new Map();

/** The path without links, or null. An error for each missing folder would cost far more than asking first. */
function existingPath(target) {
  if (!existsSync(target)) return null;
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function realPath(target) {
  if (target.length > PATH_MAX) {
    const cut = target.lastIndexOf("/", PATH_MAX);
    return cut > 0 ? realPath(target.slice(0, cut)) + target.slice(cut) : target;
  }
  let current = target;
  let real = realPaths.get(current);
  while (real === undefined) {
    spend(current.length);
    real = existingPath(current) ?? undefined;
    if (real !== undefined) break;
    const parent = path.dirname(current);
    if (parent === current) return target;
    current = parent;
    real = realPaths.get(current);
  }
  const found = path.join(real, target.slice(current.length));
  // Only these two are kept: every level of many deep paths would fill the memory.
  realPaths.set(target, found);
  if (current !== target) realPaths.set(path.dirname(target), path.dirname(found));
  return found;
}

function absoluteOf(word, base) {
  if (!base && !path.isAbsolute(word)) return null;
  spend(word.length + (base?.length ?? 0) + PATH_COST);
  return realPath(path.resolve(base ?? "/", word));
}

function resolveWord(word, base) {
  const expanded = expandHome(word);
  return SPECIAL.test(expanded) ? null : absoluteOf(expanded, base);
}

function charClass(body) {
  try {
    return new RegExp(`^[${body.replace(/^!/, "^").replace(/\\/g, "\\\\")}]$`);
  } catch {
    return /^/;
  }
}

function globParts(segment) {
  const parts = [];
  const lastClose = segment.lastIndexOf("]");
  for (let i = 0; i < segment.length; i++) {
    spend(PIECE_COST);
    const c = segment[i];
    const close = c === "[" && i + 2 <= lastClose ? segment.indexOf("]", i + 2) : -1;
    if (c === "*" || c === ANY) {
      if (parts.at(-1) !== "*") parts.push("*");
    } else if (c === "?") parts.push(/^/);
    else if (close !== -1) {
      parts.push(charClass(segment.slice(i + 1, close)));
      i = close;
    } else parts.push({ test: (char) => char === c });
  }
  return parts;
}

/** One path segment against its pattern. Only the last star is ever retried. */
function segmentMatches(parts, name) {
  let p = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (parts[p] === "*") {
      star = p++;
      resume = n;
    } else if (parts[p]?.test(name[n])) {
      p++;
      n++;
    } else if (star !== -1) {
      p = star + 1;
      n = ++resume;
    } else return false;
  }
  while (parts[p] === "*") p++;
  return p === parts.length;
}

/**
 * Where a class ends can depend on the shell and on quotes that are gone here: zsh lets one hold a slash,
 * and `[]a]`, `[[:alpha:]]` and `["]"a]` hold a bracket. zsh also lets `**` stand for no folder at all.
 */
function isLoose(text) {
  const open = text.indexOf("[");
  const inside = open === -1 ? "" : text.slice(open + 1, Math.max(open + 1, text.lastIndexOf("]")));
  return /[\]/]/.test(inside) || text.includes("**") || text.includes(ANY);
}

/** Everything from the first to the last bracket as one star. */
function starred(text) {
  const open = text.indexOf("[");
  const close = text.lastIndexOf("]");
  return close > open && open !== -1 ? `${text.slice(0, open)}*${text.slice(close + 1)}` : text;
}

/** One reading of a pattern in which each star crosses slashes. After a `..` only the root above is known. */
function looseReading(dir, text, skipsHidden) {
  const segments = text.split("/");
  const ups = segments.filter((segment) => segment === "..").length;
  const root = path.resolve(dir, "../".repeat(ups)).replace(/\/$/, "");
  const after = starred(segments.slice(segments.lastIndexOf("..") + 1).join("/")).replace(/\*{2,}\/?/g, "*").replaceAll(ANY, "*");
  const named = after.split("/").filter((segment) => segment && segment !== ".");
  const parts = globParts([ups ? "*" : "", ...named].join("/"));
  return (target, isFolder) => {
    const name = target.slice(root.length);
    if (!isUnder(target, root || "/") || (skipsHidden && !ups && name.startsWith("/."))) return false;
    return segmentMatches(parts, name) || (isFolder && reachesInside(parts, name, ups ? 3 : 0));
  };
}

/** A `..` between two brackets can be a folder or part of a class, so both are read. */
function looseMatcher(dir, rest) {
  // A star does not match a leading dot, but `**` can stand for nothing before one.
  const skipsHidden = /^[*?[]/.test(rest) && !/^(?:\*{2,}\/+(?:\.\/+)*)+\./.test(rest);
  const readings = [...new Set([starred(rest), rest])].map((text) => looseReading(dir, text, skipsHidden));
  return (target, isFolder) => readings.some((matches) => matches(target, isFolder));
}

/** Whether the pattern can also name something inside this folder, with more than its first parts used. */
function reachesInside(parts, folder, first) {
  let states = new Set([0]);
  for (const char of `${folder}/`) {
    const next = new Set();
    for (const at of states) {
      if (parts[at] === "*") next.add(at);
      const after = parts[at] === "*" ? at + 1 : at;
      if (parts[after]?.test?.(char)) next.add(after + 1);
    }
    states = next;
  }
  return [...states].some((at) => at >= first);
}

/** Older bash lets a pattern such as `.?` or `.*` match `..`. Gives the word as it reads then, too. */
function withParents(word) {
  const segments = word?.split("/") ?? [];
  const parents = segments.map((segment, i) =>
    i < segments.length - 1 && /^\.[*?[\uE000]/.test(segment) && segmentMatches(globParts(segment), "..") ? ".." : segment
  );
  const other = parents.join("/");
  return word === null || other === word ? [word] : [word, other];
}

function globMatcher(pattern) {
  const segments = pattern.split("/").map((segment) => ({ parts: globParts(segment), hidden: !/^[*?[]/.test(segment) }));
  return (target, isFolder) => {
    const names = target.split("/");
    return (
      (names.length === segments.length || (isFolder && names.length < segments.length)) &&
      names.every((name, i) => (segments[i].hidden || !name.startsWith(".")) && segmentMatches(segments[i].parts, name))
    );
  };
}

function lineage(target) {
  const chain = [target];
  while (path.dirname(chain.at(-1)) !== chain.at(-1)) chain.push(path.dirname(chain.at(-1)));
  return chain;
}

function patternHits(expanded, base, resolvedProtected, wholeTree) {
  spend(PATTERN_COST);
  const special = expanded.search(SPECIAL);
  const slash = expanded.lastIndexOf("/", special);
  const dir = absoluteOf(slash === -1 ? "." : expanded.slice(0, slash + 1) || "/", base);
  if (!dir) return null;
  if (resolvedProtected.some((p) => isUnder(dir, p))) return true;
  if (/[$`]/.test(expanded)) {
    const head = expanded.slice(slash + 1, special);
    return resolvedProtected.some(
      (p) =>
        p !== dir &&
        isUnder(p, dir) &&
        path.relative(dir, p).startsWith(head) &&
        (head !== "" || path.dirname(p) === dir)
    );
  }
  const rest = expanded.slice(slash + 1);
  const matches = globMatcher(path.join(dir, rest).replace(/\/$/, ""));
  const loose = isLoose(rest) ? looseMatcher(dir, rest) : () => false;
  return resolvedProtected.some(
    (p) => matches(p, true) || loose(p, true) || (wholeTree && lineage(p).some((target) => matches(target) || loose(target)))
  );
}

/** Every folder the shell can be in after this cd, if it works. */
function changeDir([name, ...args], { bases, seen, foldersLike }) {
  const over = args.indexOf("--");
  const [dir, swap] = args.filter((arg, i) => arg !== "--" && !(/^-[LPe@]+$/.test(arg) && (over === -1 || i < over)));
  if (dir === undefined) {
    if (name === "cd") return [homedir()];
    // In zsh the first pushd without a folder goes home.
    return name === "pushd" ? [homedir(), ...seen, null] : [...seen, null];
  }
  // The folder before this one can come from outside the command.
  if (/^[-+]/.test(dir)) return [...seen, null];
  const all = bases.flatMap((base) => [resolveWord(dir, base), ...foldersLike(dir, base)]);
  // Each cd that may have failed doubles the folders, so from here on only those that exist are kept.
  spend(all.length * MOVE_COST);
  const next = seen.length > MANY_BASES ? all.filter((folder, i) => i === 0 || !folder || existsSync(folder)) : all;
  // zsh: cd old new
  return swap === undefined ? next : [...next, ...bases.flatMap((base) => base?.replace(dir, swap) ?? [null, ...foldersLike("/**")])];
}

// A cd behind one of these runs in another process. In zsh that is true for `command` too.
const STAYS = new Set(Object.keys(WRAPPERS).filter((name) => name !== "builtin" && name !== "time"));
const MANY_BASES = 64;
const MOVE_COST = 200;
const union = (...lists) => [...new Set(lists.flat())];

const OUTPUT_WORD = /^--out[a-z-]*(?:=(.*))?$/s;

/** The files a command can write with an output option, such as `curl -so x`, `sort -ox` or `wget --output-document=x`. */
function outputFiles(cmd) {
  return cmd.flatMap((word, i) => {
    const long = OUTPUT_WORD.exec(word);
    if (long) return [long[1] ?? cmd[i + 1] ?? ""];
    if (!/^-[^-]/.test(word)) return [];
    // In `-so` the o is an option. In `-ox` the file is joined to it. Each o can be that one.
    return [...word.matchAll(/o/gi)].map(({ index }) => word.slice(index + 1) || (cmd[i + 1] ?? ""));
  });
}

/**
 * The options and operands of a command in order. A short option in `valued` takes the rest of its word or the next
 * one. What follows a long option may be its value or not, so it is given as the value and read on as well, and an
 * option in it is marked `maybe`. The same goes for the word after such an option.
 */
function readOptions(args, valued) {
  const options = [];
  const operands = [];
  let mayBeValue = false;
  let mayBeOver = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const maybe = mayBeOver || mayBeValue || (i > 0 && /^--[^=]+$/.test(args[i - 1]) && !valued.alone?.test(args[i - 1]));
    mayBeValue = false;
    // After -- there are no options, unless it is a value itself.
    if (word === "--") {
      if (!mayBeOver) for (const operand of args.slice(i + 1)) operands.push(operand);
      if (!maybe) break;
      mayBeOver = true;
      continue;
    }
    const [, long, value] = /^(--[^=]+)(?:=(.*))?$/s.exec(word) ?? [];
    if (long) options.push({ name: long, value: value ?? args[i + 1] ?? "", maybe });
    else if (!/^-./.test(word)) operands.push(word);
    else {
      for (let at = 1; at < word.length; at++) {
        // wget: -nc, -np and the like are one option.
        const name = valued.pairs?.includes(word[at]) ? word.slice(at, ++at + 1) : word[at];
        const takesValue = valued.letters.includes(name);
        options.push({ name: `-${name}`, value: takesValue ? word.slice(at + 1) || (args[i + 1] ?? "") : "", maybe });
        if (!takesValue) continue;
        if (at === word.length - 1) {
          if (maybe) mayBeValue = true;
          else i++;
        }
        break;
      }
    }
  }
  return { options, operands };
}

const CURL = { letters: "AbcCdDeEFhHKmoPQrtTuUwxXyYz" };
const WGET = {
  letters: "aABDeGiIloOPQRtTUwX",
  pairs: "n",
  // Long options that take no value.
  alone: /^--(?:no-|rec|mi|pag|force-d|prot|quiet|continue|timestamping|span-hosts|relative|convert-links|adjust-extension|show-progress)/
};
// wget takes a long option by any clear beginning, so these match beginnings.
const WGET_TREE = /^(?:-[rmxp]|--(?:rec|mi|force-d|prot|pag).*)$/;
const WGET_SETTING = /^(?:dirprefix|outputdocument|logfile|savecookies|input|recursive|mirror|pagerequisites|dirstruct|protocoldirectories|trustservernames|contentdisposition|defaultpage|rejectedlog|hstsfile|warc)/;

/** The name a download gets from its address. A list, a class or a % code can come out as another name. */
const addressName = (address) => path.basename(address.replace(/[?#].*$/s, "")).replace(/^.*[{}[\]%].*$/s, "*");

/** Each file in each folder, once. A long command can name many of both, so the limit counts before the list is made. */
function filesIn(folders, files) {
  const [places, names] = [[...new Set(folders)], [...new Set(files)]];
  const length = (list) => list.reduce((sum, text) => sum + text.length + 1, 0);
  spend(length(places) * names.length + length(names) * places.length);
  return places.flatMap((folder) => names.map((file) => `${folder}/${file}`));
}

/** The text after the last closer is left out: each opener in it would scan to the end. */
const outputsInFormat = (format) =>
  [...format.slice(0, format.lastIndexOf("}") + 1).matchAll(/%output\{(?:>>)?([^}]*)\}/g)].map(([, file]) => file);

/** What curl can write: named files, files named after the address, and any file here when a list or the server decides. */
function curlTargets(args) {
  const { options, operands } = readOptions(args, CURL);
  const values = (pattern) => options.filter(({ name }) => pattern.test(name)).map(({ value }) => value);
  const isNamedByAddress = values(/^(?:-O|--remote-n.*)$/).length > 0;
  const files = [
    ...values(/^(?:-o|--out(?:p|pu|put)?)$/).map((file) => file.replace(/#\d/g, "*")),
    ...(isNamedByAddress ? [...operands, ...values(/^--url$/)].map(addressName) : []),
    ...(values(/^(?:-J|--remote-h.*)$/).length ? ["*"] : [])
  ];
  const formats = values(/^(?:-w|--wri.*)$/);
  const others = [...values(/^-[cD]$/), ...formats.flatMap(outputsInFormat)];
  // A config or format file can name any file. Like a script it is only refused where that is plainly one of ours.
  if (values(/^(?:-K|--conf.*)$/).length || formats.some((format) => format.startsWith("@"))) others.push("./*");
  const folders = [".", ...values(/^--output-d/)];
  return exact([...new Set([...others, ...files]), ...filesIn(folders, files)]);
}

function wgetTargets(args) {
  const { options, operands } = readOptions(args, WGET);
  const values = (pattern) => options.filter(({ name }) => pattern.test(name)).map(({ value }) => value);
  const settings = values(/^(?:-e|--exe.*)$/).map((setting) => setting.split("=")[0].toLowerCase().replace(/[-_\s]/g, ""));
  if (settings.some((setting) => WGET_SETTING.test(setting))) return exact([null]);
  const named = values(/^(?:-[oOa]|--output-[df].*|--ap.*)$/);
  const isFolder = ({ name }) => /^(?:-P|--dir.*)$/.test(name);
  const folders = options.filter(isFolder).map(({ value }) => value);
  const isSure = (pattern) => options.some(({ name, maybe }) => pattern.test(name) && !maybe);
  const places = isSure(/^(?:-P|--dir.*)$/) ? folders : [".", ...folders];
  const files = isSure(/^(?:-O|--output-d.*)$/) ? [] : [...operands.map(addressName), ...values(/^--def/)];
  if (values(/^(?:-i|--(?:inp|content-d|tr|conf).*)$/).length) files.push("*");
  return [
    ...exact([...new Set(named), ...filesIn(places, files)]),
    ...(options.some(({ name }) => WGET_TREE.test(name)) ? whole([...new Set(places)]) : [])
  ];
}

const DOWNLOADS = { curl: curlTargets, wget: wgetTargets };

const wordsOf = (tokens) => tokens.flatMap((t) => (t.word === undefined ? [] : [t.word]));

// A word whose first unknown part starts a path segment: the text before, a name, what else is in it, the text after.
const FILLED_IN = /^((?:[^$`]*\/)?)(?:\$(\w+|[@*])|\$\{(\w+|[@*])([^}]*)\}|\$\(([^)]*)\)|`([^`]*)`)(.*)$/s;
const NOT_IN_PATH = /:[-=+?]|[\s"'`=;&|<>(){},$]+/;
const ASSIGNED = /(?:^|[\s;&|(){}'"`])(\w+)(?:\[[^[\]\s]*\])?\+?=((?:"[^"]*"|'[^']*'|\$?\([^)]*\)|`[^`]*`|\\[^]|[^\s;&|()<>'"`\\])*)/g;
const LOOPED = /\bfor\s+(\w+)\s+in\s([^;\n]*)/g;
const DEFAULTED = /\$\{(\w+):?=([^}]*)\}/g;
const REFERENCE = /\$\{?(\w+|[@*])/g;
// These fill a variable from input, so any word of the command can end up in it.
const READS_INPUT = /\b(?:read|mapfile|readarray|getopts|select|printf\s+-v)\b/;
const IS_ARGUMENT = /^(?:\d+|[@*])$/;
// No option or value is named `set`, so the options end there and a long run of them is read once.
const SETS_ARGUMENTS = /\bset[ \t]+(?:[-+](?!set\b)\w*o[ \t]+(?!set\b)\w+[ \t]+|[-+](?!set\b)\w*[^\Wo][ \t]+)*(?:--[ \t]|[^-+\s;&|])/;
const DEFINED = /(?<![^\s;&|(){}])(?:function\s+([^\s;&|(){}<>'"`$]+)(?:\s*\(\s*\))?|([^\s;&|(){}<>'"`$]+)\s*\(\s*\))/g;
const HAS_GLOB = /[*?[]/;
const OPENS_COMMENT = /^\/\*+$/;

/** After the last closer an opener is left out, since each one would scan to the end. */
function assignments(text) {
  spend(text.length * 2);
  const end = text.lastIndexOf(")") + 1;
  return [
    ...(text.slice(0, end) + text.slice(end).replaceAll("(", " ")).matchAll(ASSIGNED),
    ...text.slice(0, text.lastIndexOf("}") + 1).matchAll(DEFAULTED)
  ];
}

/** The arguments in each call of a function that the command defines, or null when it defines one and no call is found. */
function callArguments(text) {
  const names = new Set([...text.matchAll(DEFINED)].map(([, first, second]) => first ?? second));
  if (!names.size) return [];
  const calls = simpleCommands(readTokens(text.replace(DEFINED, " ")).tokens)
    .map(({ argv }) => unwrap(argv).argv)
    .filter(([name]) => names.has(name));
  return calls.length ? calls.map((argv) => argv.slice(1).join(" ")) : null;
}

/** What a command puts in its variables. Gives the values for a name, and for the text of an expansion. */
function givenValues(texts, namesPart) {
  const values = new Map();
  const sources = new Map();
  const put = (map, name, item) => map.set(name, (map.get(name) ?? new Set()).add(item));
  const wordsIn = (text) =>
    expandHomeAll(text)
      .replace(/["'\\]/g, "")
      .replace(REFERENCE, " ")
      .split(NOT_IN_PATH)
      .map(expandHome)
      .filter((word) => namesPart(word) || (HAS_GLOB.test(word) && !OPENS_COMMENT.test(word)));
  const addWords = (name, raw) => {
    for (const word of wordsIn(raw)) put(values, name, word);
    for (const [, other] of raw.matchAll(REFERENCE)) put(sources, name, other);
  };
  const add = (name, raw) => {
    const value = expandHome(raw.replace(/["'\\]/g, ""));
    if (/[$`(]/.test(value)) addWords(name, raw);
    else if (HAS_GLOB.test(value) || namesPart(value)) put(values, name, value);
  };
  for (const text of texts) {
    for (const [, name, value] of assignments(text)) add(name, value);
    for (const [, name, list] of text.matchAll(LOOPED)) for (const value of list.split(/\s+/)) add(name, value);
    for (const list of callArguments(text) ?? []) addWords("@", list);
  }
  const readsInput = texts.some((text) => READS_INPUT.test(text));
  // A shell with -c takes arguments too. A call that is not found can pass any word.
  const setsArguments = texts.some((text) => callArguments(text) === null || SETS_ARGUMENTS.test(text) || (/\b(?:ba|z|da|k)?sh\b/.test(text) && /\s-\w*c\b/.test(text)));
  let anyWord;
  const known = new Map();
  const ofName = (name) => {
    if (known.has(name)) return known.get(name);
    const names = new Set([name]);
    for (const next of names) {
      if (IS_ARGUMENT.test(next)) names.add("@");
      for (const other of sources.get(next) ?? []) names.add(other);
    }
    const isOpen = readsInput || (setsArguments && names.has("@"));
    if (isOpen) anyWord ??= [...new Set(texts.flatMap(wordsIn))].filter(namesPart);
    const lists = [...(isOpen ? [new Set(anyWord)] : []), ...[...names].flatMap((next) => values.get(next) ?? [])];
    // Counted before the lists are joined: a long command can name more than fits in memory.
    spend(names.size * PIECE_COST + lists.reduce((sum, list) => sum + list.size, 0) * PATH_COST);
    const found = new Set(lists.flatMap((list) => [...list]));
    known.set(name, found);
    return found;
  };
  return (name, text = "") => {
    const names = new Set([...(name ? [name] : []), ...[...text.matchAll(REFERENCE)].map(([, other]) => other)]);
    const found = new Set(wordsIn(text));
    for (const next of names) {
      const list = ofName(next);
      spend(list.size);
      for (const value of list) found.add(value);
    }
    return [...found];
  };
}

const FIND_ACTION = /^-(?:delete|(?:exec|ok)(?:dir)?)$/;
// An expansion can come out empty. One that never closes takes the rest of the word, so that a word with
// many of them is read once.
const isFindAction = (word) => FIND_ACTION.test(word.replace(/\$\{[^}]*\}?|\$\([^)]*\)?|\$\w+|`[^`]*`?/g, ""));
const FIND_WITH_VALUE =
  /^-(?:i?name|i?path|i?wholename|i?regex|regextype|x?type|(?:max|min)depth|[amc](?:time|min)|size|[ac]?newer\w*|user|group|uid|gid|perm|links|inum|samefile|i?lname|fstype|printf)$/;
const FIND_ALONE =
  /^(?:[()!,]|-(?:empty|prune|print0?|depth|xdev|mount|follow|daystart|nouser|nogroup|readable|writable|executable|true|false|ls|quit|noleaf|a|and|o|or|not))$/;

/** The start folders of a find in its plain form, and the names that limit its first action. Null for any other form. */
function readFind(args) {
  const starts = [];
  const names = [];
  let at = 0;
  while (/^-[HLPEXdsx]$/.test(args[at] ?? "")) at++;
  while (at < args.length && !/^[-(!,)]/.test(args[at])) starts.push(args[at++]);
  // Without a folder first, some versions read a word that begins with -f as a start.
  if (!starts.length && /^-f/.test(args[at] ?? "")) return null;
  for (; !isFindAction(args[at] ?? ""); at++) {
    if (FIND_WITH_VALUE.test(args[at] ?? "")) {
      if (/^-i?name$/.test(args[at])) names.push(args[at + 1] ?? "");
      at++;
    } else if (!FIND_ALONE.test(args[at] ?? "")) return null;
  }
  return { starts: starts.length ? starts : ["."], names };
}

function isAnyName(parts, names) {
  spend(names.length * PATH_COST);
  return names.some((name) => segmentMatches(parts, name.toLowerCase()));
}

const isUnder = (target, protectedPath) =>
  target === protectedPath ||
  target.startsWith(protectedPath.endsWith(path.sep) ? protectedPath : protectedPath + path.sep);

/** Whether any of these paths is, or is inside, a protected one. */
export function isProtectedPath(targets, protectedPaths) {
  realPaths = new Map();
  charsRead = 0;
  const resolved = protectedPaths.map((p) => realPath(path.resolve(p)));
  return targets.some((target) => {
    const real = realPath(path.resolve(target));
    return resolved.some((p) => isUnder(real, p));
  });
}

function innerCommands(cmd, redirects) {
  const inner = [];
  for (const word of [...cmd, ...redirects]) {
    for (const match of word.matchAll(SUBSTITUTION)) inner.push(match[1] ?? match[2]);
  }
  if (path.basename(cmd[0] ?? "") === "eval") inner.push(cmd.slice(1).join(" "));
  if (SHELLS.has(path.basename(cmd[0] ?? ""))) {
    const flag = cmd.findIndex((arg, i) => i > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
    if (flag !== -1 && typeof cmd[flag + 1] === "string") inner.push(cmd[flag + 1]);
  }
  return inner;
}

/** Whether any of these commands at this depth is a hit. Too deep to follow is refused. */
function anyInner(inner, depth, isHit) {
  if (!inner.length) return false;
  if (depth > MAX_DEPTH) throw new TooComplexError("nested too deep");
  return inner.some((command) => readingsOf(command).some(isHit));
}

export function writesProtectedPath(command, cwd, protectedPaths, exactPaths = []) {
  realPaths = new Map();
  charsRead = 0;
  const everyPath = [...protectedPaths, ...exactPaths];
  const resolvedProtected = everyPath.map((p) => realPath(path.resolve(p)));
  const readings = readingsOf(command);
  const basenames = stateNames(protectedPaths);
  // The names find can meet: each protected path, the folders above it and what is inside.
  const metNames = () => {
    const inside = resolvedProtected.map(namesInside);
    if (inside.includes(null)) return null;
    return [...new Set([...basenames.all, ...inside.flat(), ...resolvedProtected.flatMap((p) => p.split("/"))])].filter(Boolean);
  };
  const mentions = (word) => basenames.has(path.basename(word));
  const home = realPath(homedir());
  const literals = [...new Set([...resolvedProtected, ...everyPath.map((p) => path.resolve(p))])];
  const namesLiterally = (text) => {
    const expanded = expandHomeAll(text);
    return literals.some((p) => containsPath(expanded, p));
  };
  const fragments = resolvedProtected.filter((p) => p !== home && isUnder(p, home)).map((p) => path.relative(home, p));
  // The folders above the protected paths, for a cd whose target is a pattern or not known.
  const above = [...new Set(resolvedProtected.flatMap((p) => lineage(path.dirname(p))))].filter(
    (dir) => !resolvedProtected.some((p) => isUnder(dir, p))
  );
  /** The protected folders, and those above one, that a cd to this pattern can reach. */
  const foldersLike = (word, base) => {
    const expanded = expandHome(word);
    if (!SPECIAL.test(expanded) || /[$`]/.test(expanded)) return [];
    return [...above, ...resolvedProtected].filter((dir) => patternHits(expanded, base, [dir], false));
  };
  /** From a folder that is not known, a path that goes up or down can end at a protected one. */
  const fromUnknown = (word, matches) => {
    const rest = word.replace(/^(?:\.\.?\/+)+/, "");
    if (!/\//.test(rest) && !/(?:^|\/)\.\.\//.test(word)) return false;
    return !/^(?:\.{0,2}$|[^/]*[$`])/.test(rest) && above.some((dir) => matches(rest, dir));
  };
  const protectedNames = new Set(resolvedProtected.map((p) => path.basename(p)));
  const inAnyFolder = (raw, bases, matches) =>
    endings(raw).flatMap(withParents).some((word) => {
      if (word === null || path.isAbsolute(expandHome(word))) return matches(word, bases[0]);
      if (bases.includes(null) && fromUnknown(word, matches)) return true;
      // A word that is only an expansion says nothing about the folders the shell may have stayed in.
      const folders = /^[^/]*[$`]/.test(expandHome(word)) ? bases.slice(0, 1) : bases;
      return folders.some((base) => matches(word, base));
    });
  // In a folder that is not known, a protected file is known by its name only.
  const namedInUnknown = (word, bases, but) => {
    const name = word?.replace(/^(?:\.\/+)+/, "") ?? "";
    // A state name without a dot, such as `bundles`, is too common to count.
    return bases.includes(null) && name !== but && (protectedNames.has(name) || (name.includes(".") && basenames.has(name)));
  };
  // Many projects have a config.toml, so for a command that may only read it the name is not enough.
  const names = (raw, bases) =>
    raw.split("=").some((part) => namedInUnknown(part, bases, "config.toml")) || inAnyFolder(raw, bases, namesOne);
  const namesOne = (word, base) => {
    if (namesLiterally(word)) return true;
    const expanded = expandHome(word);
    if (SPECIAL.test(expanded)) return Boolean(patternHits(expanded, base, resolvedProtected, false)) || mentions(word);
    return expanded.split("=").some((part) => {
      const target = part && absoluteOf(part, base);
      return Boolean(target) && resolvedProtected.some(
        (p) => isUnder(target, p) || (isUnder(p, target) && target !== home && isUnder(target, home))
      );
    });
  };
  // What the command itself puts in a variable, when that can name part of a protected path.
  const lastNames = new Set(resolvedProtected.flatMap((p) => p.split("/").slice(-2)));
  const namesPart = (value) => value.split("/").some((name) => lastNames.has(name));
  let given;
  const hitsFilledIn = (expanded, whole, base) => {
    const [, before, plain, braced, rest, output, ticks, after] = FILLED_IN.exec(expanded) ?? [];
    if (after === undefined) return false;
    given ??= givenValues(readings, namesPart);
    const values = given(plain ?? braced, rest ?? output ?? ticks);
    return values.some((value) => hitsPlain(before + value + after, whole, base));
  };
  const hits = ({ word: raw, whole }, bases) =>
    namedInUnknown(raw, bases) ||
    inAnyFolder(raw, bases, (word, base) => hitsOne(word, whole, base));
  const hitsOne = (word, whole, base) =>
    word === null || hitsPlain(word, whole, base) || hitsFilledIn(expandHome(word), whole, base);
  const hitsPlain = (word, whole, base) => {
    const expanded = expandHome(word);
    if (SPECIAL.test(expanded))
      return patternHits(expanded, base, resolvedProtected, whole) || mentions(word);
    const target = absoluteOf(expanded, base);
    if ((!target || target.length > PATH_MAX) && mentions(word)) return true;
    if (!target) return false;
    return resolvedProtected.some((p) => isUnder(target, p) || (whole && isUnder(p, target)));
  };
  /** `find` that deletes or runs a command, from a folder that holds a protected path. */
  const findsProtected = (args, bases) => {
    if (!args.some(isFindAction)) return false;
    const read = readFind(args);
    if (!read) return true;
    const isKnown = read.starts.some((word) => hits({ word, whole: true }, bases));
    if (!isKnown && !(bases.includes(null) && read.starts.some((word) => !path.isAbsolute(expandHome(word))))) return false;
    // A value that the shell fills in, that find unescapes, or that holds a class can be any name.
    const patterns = read.names.map((name) => globParts(/[$`\\[\uE000]/.test(name) || name.includes("\0") ? "*" : name.toLowerCase()));
    // From an unknown folder, only a name that a protected file has counts.
    if (!isKnown) {
      const known = [...protectedNames, ...basenames.all.filter((name) => name.includes("."))];
      if (args.some((arg) => /^(?:!|-not|-o|-or|,)$/.test(arg))) return true;
      return patterns.length > 0 && patterns.every((parts) => isAnyName(parts, known));
    }
    if (!patterns.length || args.some((arg) => /^(?:!|-not|-o|-or|,)$/.test(arg))) return true;
    const met = metNames();
    return patterns.every((parts) => !met || isAnyName(parts, met));
  };
  const check = {
    namesLiterally,
    fragments,
    mentions,
    names,
    hits,
    findsProtected,
    foldersLike,
    // bash writes a brace list in <(...) out as one substitution per part, so each part can come last.
    splitsLists: /[<>]\(/.test(command) && command.lastIndexOf("{") > command.search(/[<>]\(/),
    done: new Set()
  };
  return readings.some((text) => writesOneOf(text, [cwd], check, 0));
}

function writesOneOf(command, folders, check, depth) {
  const { namesLiterally, fragments, mentions, names, hits, findsProtected, foldersLike } = check;
  const key = [...folders, command].join("\0");
  if (check.done.has(key)) return false;
  check.done.add(key);
  spend(key.length);
  const inside = (inner, bases, at = depth + 1) => anyInner(inner, at, (text) => writesOneOf(text, bases, check, at));
  const { tokens, complete } = readTokens(command);
  // bash runs the lines before one it cannot read, so what is readable is still checked.
  if (!complete && command.split(/[\s"'=<>]+/).some(mentions)) return true;
  const mentioned = wordsOf(tokens).some(mentions);
  const commands = simpleCommands(tokens);
  const dynamic =
    EXPANSION.test(command) ||
    commands.some(({ argv }) => {
      const name = path.basename(unwrap(argv).argv[0] ?? "");
      return INTERPRETERS.has(name) || name === "eval";
    });
  if (dynamic && (namesLiterally(command) || fragments.some((f) => containsPath(command, f)))) return true;
  // The folders the command can be in. The first one is where every cd so far has worked.
  let bases = folders;
  let seen = folders;
  const movesAsUsual = !/\b(?:cd|pushd|popd)(?:\s*\(\s*\)|\uE000)|\bfunction\s+(?:cd|pushd|popd)\b|\balias\b/.test(command);
  let sure = true;
  let moved = false;
  // A subshell ends where it began. In a `case` a ) can also end a pattern, so there nothing is undone.
  const outer = [];
  const undoes = !/\bcase\b/.test(command);
  for (const { argv, redirects, after } of commands) {
    if (after === "(") outer.push([bases, seen]);
    if (after === ")" && outer.length && undoes) [bases, seen] = outer.pop();
    if (after !== "&&") {
      if (moved) bases = union(bases, seen);
      moved = false;
      sure = after !== "||" && (sure || /^[;\n]$/.test(after));
    }
    const { argv: cmd, stdin } = unwrap(argv);
    if (hidesCommand(argv, cmd)) return true;
    const name = path.basename(cmd[0] ?? "");
    if (cmd[0] === "cd" || cmd[0] === "pushd" || cmd[0] === "popd") {
      // Where this goes depends on the shell, and nobody types it.
      if (cmd.some((word) => word.includes("\0"))) return true;
      const next = changeDir(cmd, { bases, seen, foldersLike });
      seen = union(seen, next);
      // Inside `cd x && ...` it has worked. After || or ! that is not known.
      moved = true;
      // bash runs the last command of a pipe in a subshell, zsh does not.
      const moves = movesAsUsual && after !== "|" && argv.slice(0, argv.indexOf(cmd[0])).every((word) => word !== "!" && !STAYS.has(path.basename(word)));
      bases = sure && moves ? union(next) : union(next, bases);
      // A shell can work in a folder this deep, but its paths cannot be resolved here.
      if (seen.some((folder) => folder?.length > PATH_MAX)) throw new TooComplexError("folder too deep");
    }
    if (name === "find" && findsProtected(cmd.slice(1), bases)) return true;
    if (stdin && mentioned && !READ_ONLY.has(name)) return true;
    if ([...exact(redirects), ...commandTargets(cmd)].some((w) => hits(w, bases))) return true;
    if (check.splitsLists && INTO_DESTINATION.has(name) && exact(cmd.slice(1)).some((w) => hits(w, bases))) return true;
    if (!READ_ONLY.has(name) && (DOWNLOADS[name]?.(cmd.slice(1)) ?? exact(outputFiles(cmd))).some((w) => hits(w, bases))) return true;
    if (cmd.length && !READ_ONLY.has(name) && !TARGETED.has(name) && cmd.some((w) => names(w, bases))) return true;
    if (inside(innerCommands(cmd, redirects), bases)) return true;
  }
  // Where a substitution stands is not known here, so it is read once for each folder.
  const { inner, rest } = readNesting(command);
  const nested = inner.flatMap(unescaped);
  return seen.some((folder) => inside(nested, [folder]) || (rest !== null && inside(unescaped(rest), [folder], depth)));
}

const ARMORIQ_CLI = /(^|\/)armoriq(-dev)?(@[^/]*)?$|@armoriq\/sdk/;
const RUNNERS = new Set([...INTERPRETERS, "bunx", "npm", "pnpm", "yarn"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
// These name a package without running it.
const NAMES_PACKAGE = new Set(["install", "i", "add", "ci", "update", "up", "remove", "rm", "uninstall", "view", "info", "show", "ls", "list", "outdated", "why", "audit", "pack"]);
const WITHOUT_VALUE = /^(?:--silent|-s|--quiet|-q|--global|-g|--json|--yes|-y)$/;
const RUNS_CODE = new Set(["node", "nodejs", "bun", "deno", "tsx", "ts-node", "python", "perl", "ruby"]);
const INLINE_CODE = /^(?:-[a-zA-Z]*[cepE]|--(?:eval|print)(?:=|$)|eval$|-$)/;
// The CLI and the subcommand as words, not inside a name such as armoriq/app or logout.ts.
const NAMES_CLI = /(?<![\w.-])armoriq(?:-dev)?(?![\w./-])|@armoriq\/sdk/;
const NAMES_LOGOUT = /(?<![\w./-])logout(?![\w./-])/;
const TAKES_FOLDER = new Set(["git", "make", "tar"]);

const isInputFile = (word) => INPUT_FILE.test(path.posix.normalize(word).replace(/^\/+/, "/"));

/** The folder a command goes to or works in, if it names one. It can have the name of the CLI. */
function folderOf({ argv }) {
  const { argv: cmd } = unwrap(argv);
  if (cmd[0] === "cd" || cmd[0] === "pushd") return cmd.slice(1).find((word) => !word.startsWith("-"));
  return TAKES_FOLDER.has(path.basename(cmd[0] ?? "")) ? cmd[cmd.indexOf("-C", 1) + 1 || cmd.length] : undefined;
}

/** All words, each folder left out once. */
function wordsWithoutFolders(tokens, commands) {
  const folders = new Map();
  for (const folder of commands.map(folderOf)) folders.set(folder, (folders.get(folder) ?? 0) + 1);
  return wordsOf(tokens).filter((word) => {
    const left = folders.get(word) ?? 0;
    if (left) folders.set(word, left - 1);
    return !left;
  });
}

/** Whether an interpreter runs code from its arguments or its input, also behind a runner such as npx. */
function runsInlineCode(cmd) {
  const at = cmd.findIndex((word, i) => RUNS_CODE.has(path.basename(word).replace(/[\d.]+$/, "")) && (i === 0 || RUNNERS.has(path.basename(cmd[0]))));
  if (at === -1) return false;
  const args = cmd.slice(at + 1);
  return args.every((word) => word.startsWith("-")) || args.some((word) => INLINE_CODE.test(word) || isInputFile(word));
}
const OTHER_SUBCOMMANDS = new Set(["status", "login", "whoami", "orgs", "switch-org", "policy", "version", "help"]);
const INPUT_FILE = /^\/(?:dev\/(?:stdin|fd\/)|proc\/self\/fd\/)/;

/** A shell that reads its commands from a pipe or a here-string: it has -s, or no script and no -c. */
function readsCommands([name, ...args]) {
  const isSource = name === "source" || name === ".";
  if (!isSource && !SHELLS.has(path.basename(name ?? ""))) return false;
  if (args.some(isInputFile)) return true;
  // The file of a source <(...) is not among its words.
  if (isSource) return !args.length;
  const operands = args.filter((arg, i) => !/^[-+]/.test(arg) && !/^(?:[-+][a-zA-Z]*[oO]|--(?:rcfile|init-file))$/.test(args[i - 1] ?? ""));
  return args.some((arg) => /^-[a-zA-Z]*s[a-zA-Z]*$/.test(arg)) || (!operands.length && !args.some((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)));
}

/** Whether the shell fills in a word of these where the subcommand can be, so before one that is no sign-out. */
function fillsSubcommand(args) {
  const other = args.findIndex((word, i) => OTHER_SUBCOMMANDS.has(word) && !/^-/.test(args[i - 1] ?? ""));
  return args.slice(0, other === -1 ? args.length : other).some((word) => /[$`]/.test(word));
}

/** `armoriq logout`, through npx, node, a wrapper or a nested shell. A subcommand the shell fills in counts. */
export function signsOut(command) {
  charsRead = 0;
  const done = new Set();
  return readingsOf(command).some((text) => runsSignOut(text, 0, done));
}

function runsSignOut(command, depth, done) {
  if (done.has(command)) return false;
  done.add(command);
  spend(command.length);
  const inside = (inner, at = depth + 1) => anyInner(inner, at, (text) => runsSignOut(text, at, done));
  const { tokens, complete } = readTokens(command);
  const commands = simpleCommands(tokens);
  const words = [...(complete ? [] : [command]), ...wordsWithoutFolders(tokens, commands).flatMap(endings)].join(" ");
  const named = NAMES_CLI.test(words) && NAMES_LOGOUT.test(words);
  if (named && !complete) return true;
  if (named && commands.some(({ argv }) => {
    const { argv: cmd } = unwrap(argv);
    const name = path.basename(cmd[0] ?? "");
    if (readsCommands(cmd) || SHELLS.has(path.basename(cmd.at(-1) ?? "")) || /[$`]/.test(cmd[0] ?? "")) return true;
    return runsInlineCode(cmd) || (RUNNERS.has(name) && cmd.some((word) => /[$`]/.test(word) && !word.startsWith("-")));
  })) return true;
  const runs = commands.some(({ argv, redirects }) => {
    const { argv: cmd, stdin } = unwrap(argv);
    if (named && hidesCommand(argv, cmd)) return true;
    const cli = cmd.findIndex((word) => ARMORIQ_CLI.test(word));
    const runner = path.basename(cmd[0] ?? "");
    const onlyNamed = PACKAGE_MANAGERS.has(runner) && NAMES_PACKAGE.has(cmd.slice(1).find((word) => !WITHOUT_VALUE.test(word)));
    if (cli === 0 || (cli > 0 && RUNNERS.has(runner))) {
      const args = cmd.slice(cli + 1);
      if (stdin || args.includes("logout") || (!onlyNamed && fillsSubcommand(args))) return true;
    }
    return inside(innerCommands(cmd, redirects));
  });
  if (runs) return true;
  const { inner, rest } = readNesting(command);
  return inside(inner.flatMap(unescaped)) || (rest !== null && inside(unescaped(rest), depth));
}

export function invokesPolicyAdmin(command) {
  charsRead = 0;
  const done = new Set();
  return readingsOf(command).some((text) => runsPolicyAdmin(text, 0, done));
}

function runsPolicyAdmin(command, depth, done) {
  if (done.has(command)) return false;
  done.add(command);
  spend(command.length);
  const inside = (inner, at = depth + 1) => anyInner(inner, at, (text) => runsPolicyAdmin(text, at, done));
  const { tokens, complete } = readTokens(command);
  if (!complete && POLICY_ADMIN.test(command)) return true;
  const named = wordsOf(tokens).flatMap(endings).some((w) => POLICY_ADMIN.test(w));
  const runs = simpleCommands(tokens).some(({ argv, redirects }) => {
    const { argv: cmd } = unwrap(argv);
    const name = path.basename(cmd[0] ?? "");
    if (named && (hidesCommand(argv, cmd) || INTERPRETERS.has(name) || POLICY_ADMIN.test(name))) return true;
    return inside(innerCommands(cmd, redirects));
  });
  if (runs) return true;
  const { inner, rest } = readNesting(command);
  return inside(inner.flatMap(unescaped)) || (rest !== null && inside(unescaped(rest), depth));
}
