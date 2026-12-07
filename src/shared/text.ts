/** The last `cap` UTF-16 units: never longer than `cap`, never starting on a lone low surrogate. */
export const tailWindow = (text: string, cap: number): string => {
  let start = Math.max(0, text.length - cap);
  if (start > 0) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start = Math.min(start + 1, text.length);
  }
  return text.slice(start);
};
