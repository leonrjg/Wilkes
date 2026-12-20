/**
 * Between the two ways a position in a text is counted: CodeMirror and
 * JavaScript count UTF-16 units, the backend counts Unicode code points. They
 * part at every character outside the basic plane (an emoji is two units and
 * one code point). A combining mark is a code point of its own on both sides,
 * so it needs nothing.
 *
 * Built once per text; each conversion is then a binary search.
 */
export class CodePointIndex {
  /** The UTF-16 offset of every character that takes two units. */
  private readonly pairs: number[] = [];
  private readonly units: number;

  constructor(text: string) {
    this.units = text.length;
    for (let unit = 0; unit < text.length - 1; unit++) {
      const high = text.charCodeAt(unit);
      if (high < 0xd800 || high > 0xdbff) continue;
      const low = text.charCodeAt(unit + 1);
      if (low < 0xdc00 || low > 0xdfff) continue;
      this.pairs.push(unit);
      unit++;
    }
  }

  /** The text's length in code points. */
  get length(): number {
    return this.units - this.pairs.length;
  }

  toCodePoint(utf16: number): number {
    this.check(utf16, this.units, "UTF-16");
    return utf16 - this.pairsBefore((unit) => unit < utf16);
  }

  toUtf16(codePoint: number): number {
    this.check(codePoint, this.length, "code point");
    // The pair at index i starts at code point `pairs[i] - i`.
    return codePoint + this.pairsBefore((unit, index) => unit - index < codePoint);
  }

  /** An offset outside the text was measured on another text; nothing that
   *  could be answered for it would be right. */
  private check(offset: number, length: number, unit: string) {
    if (!Number.isInteger(offset) || offset < 0 || offset > length) {
      throw new RangeError(`${unit} offset ${offset} is outside a text of ${length}`);
    }
  }

  private pairsBefore(isBefore: (unit: number, index: number) => boolean): number {
    let low = 0;
    let high = this.pairs.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (isBefore(this.pairs[middle], middle)) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}
