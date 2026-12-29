/** What a program asks and waits for, read from the last lines of its terminal. No DOM (the logic tests read it). */
export interface Ask {
  q: string;
  kind: "yn" | "list" | "text" | "secret";
  /** what can be chosen, and which one is marked now */
  options?: string[];
  at?: number;
}

const YES_NO = /\s*[([](?:y(?:es)?\s*\/\s*n(?:o)?)[)\]]\s*[:?›»>]?\s*$/i;
const SECRET = /(?:password|passphrase|passcode|密码|口令)[^:：]{0,60}[:：]\s*$/i;
const OPEN = /[?？:：]\s*$/;
const MARKED = /^\s*(?:❯|›|>|➤|●|◉)\s*(?:[○●◉◯◻◼☐☑]\s*)?(\S.*)$/;
const OTHER = /^\s+(?:[○●◉◯◻◼☐☑]\s*)?(\S.*)$/;
/** a shell that waits for a command asks nothing */
const SHELL = /(?:^PS .*>|[$#%❯➜]|^[A-Za-z]:\\[^>]*>)\s*$/;

/** `lines`: the screen down to the line the cursor stands in (the last one). `null`: it asks nothing that is known. */
export function askOf(lines: string[]): Ask | null {
  const all = lines.map((l) => l.trimEnd());
  while (all.length && !all[all.length - 1].trim()) all.pop();
  const last = all[all.length - 1];
  if (!last || last.length > 300) return null;
  const clean = (s: string) => s.replace(/^\s*[?？◆✔]\s+/, "").trim();
  if (YES_NO.test(last)) return { q: clean(last.replace(YES_NO, "")) || clean(last), kind: "yn" };
  if (SECRET.test(last)) return { q: clean(last), kind: "secret" };
  // a list to choose from: one line of a group is marked, the question stands above
  let m = all.length - 1;
  while (m >= 0 && !MARKED.test(all[m])) m--;
  if (m > 0 && all.length - m < 14) {
    let from = m;
    while (from > 0 && OTHER.test(all[from - 1]) && !/^\s*[?？◆]/.test(all[from - 1])) from--;
    let to = m;
    while (to + 1 < all.length && OTHER.test(all[to + 1])) to++;
    const q = all[from - 1];
    const options = all.slice(from, to + 1).map((l) => (MARKED.exec(l) ?? OTHER.exec(l))![1].replace(/^[○●◉◯◻◼☐☑]\s*/, "").trim());
    if (q && /[?？:：]|^\s*[◆]/.test(q) && options.length > 1 && options.length < 30 && to >= all.length - 3) return { q: clean(q).replace(/\s*(?:[»›]\s*)?(?:- |\()Use (?:arrow|up)[^)]*\)?.*$/i, ""), kind: "list", options, at: m - from };
  }
  if (SHELL.test(last)) return null;
  if (OPEN.test(last) || /^\s*\?\s+\S.*[›»:?]\s*$/.test(last)) return { q: clean(last), kind: "text" };
  return null;
}

/** What is typed to answer. */
export function answerOf(ask: Ask, value: string): string {
  if (ask.kind !== "list") return `${value}\r`;
  const d = (ask.options ?? []).indexOf(value) - (ask.at ?? 0);
  return (d < 0 ? "\x1b[A" : "\x1b[B").repeat(Math.abs(d)) + "\r";
}
