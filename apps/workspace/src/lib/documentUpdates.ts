/** Replace only the changed span, keeping selections outside an agent edit in place. */
export function documentTextChange(before: string, after: string) {
  let from = 0;
  while (from < before.length && from < after.length && before[from] === after[from]) from += 1;
  // A changed emoji may share its first UTF-16 code unit. Replace the whole
  // character rather than leave a selection between its surrogate halves.
  if (from > 0 && /[\uD800-\uDBFF]/.test(before[from - 1])) from -= 1;
  let to = before.length;
  let end = after.length;
  while (to > from && end > from && before[to - 1] === after[end - 1]) {
    to -= 1;
    end -= 1;
  }
  if (to < before.length && /[\uDC00-\uDFFF]/.test(before[to])) { to += 1; end += 1; }
  return { from, to, insert: after.slice(from, end) };
}
