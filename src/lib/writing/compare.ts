/** Word-by-word comparison of two versions of a message. Pure and client-safe. */
export type DiffPart = { kind: "same" | "added" | "removed"; text: string };

/** Past this many differing words the table would be too big; the whole middle is shown as replaced. */
const MAX_WORDS = 1_500;

/** Each word with the space after it: spaces on their own would count as matches and hide the words that did match. */
const words = (text: string): string[] => text.match(/\S+\s*|\s+/g) ?? [];

function push(parts: DiffPart[], kind: DiffPart["kind"], text: string) {
  if (!text) return;
  const last = parts.at(-1);
  if (last?.kind === kind) last.text += text;
  else parts.push({ kind, text });
}

/** `removed` + `same` parts rebuild `before`; `added` + `same` rebuild `after`. */
export function compareTexts(before: string, after: string): DiffPart[] {
  const a = words(before);
  const b = words(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }

  const parts: DiffPart[] = [];
  push(parts, "same", a.slice(0, start).join(""));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  if (x.length > MAX_WORDS || y.length > MAX_WORDS) {
    push(parts, "removed", x.join(""));
    push(parts, "added", y.join(""));
  } else {
    // Longest common subsequence, then walk it from the start.
    const width = y.length + 1;
    const table = new Uint16Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i -= 1) {
      for (let j = y.length - 1; j >= 0; j -= 1) {
        table[i * width + j] = x[i] === y[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) { push(parts, "same", x[i]!); i += 1; j += 1; }
      else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) { push(parts, "removed", x[i]!); i += 1; }
      else { push(parts, "added", y[j]!); j += 1; }
    }
    push(parts, "removed", x.slice(i).join(""));
    push(parts, "added", y.slice(j).join(""));
  }
  push(parts, "same", a.slice(endA).join(""));
  return parts;
}
