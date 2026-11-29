import { lineText, type HlLine } from "../lib/highlightcore";

/** A line of code with the syntax classes of `runs` (plain when they are not there or are of another text). */
export function SynText({ text, runs }: { text: string; runs?: HlLine | null }) {
  if (!runs || lineText(runs) !== text) return <>{text || " "}</>;
  return (
    <>
      {runs.map(([cls, t], i) => (cls ? <span key={i} className={`syn-${cls}`}>{t}</span> : <span key={i}>{t}</span>))}
      {runs.length === 0 ? " " : null}
    </>
  );
}
