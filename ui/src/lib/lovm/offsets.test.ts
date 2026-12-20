import { describe, expect, it } from "vitest";
import { CodePointIndex } from "./offsets";

describe("CodePointIndex", () => {
  it("agrees with counting the characters, at every boundary between them", () => {
    const text = "a😀b👩‍👩‍👧 cafe\u0301 𝒳y";
    const index = new CodePointIndex(text);
    const characters = Array.from(text);
    expect(index.length).toBe(characters.length);
    for (let codePoint = 0; codePoint <= characters.length; codePoint++) {
      const utf16 = characters.slice(0, codePoint).join("").length;
      expect(index.toUtf16(codePoint)).toBe(utf16);
      expect(index.toCodePoint(utf16)).toBe(codePoint);
    }
  });

  it("counts an emoji as one code point and two units", () => {
    const index = new CodePointIndex("😀x");
    expect(index.toUtf16(1)).toBe(2);
    expect(index.toCodePoint(2)).toBe(1);
  });

  it("counts a combining mark as a code point of its own, on both sides", () => {
    const index = new CodePointIndex("e\u0301x");
    expect(index.length).toBe(3);
    expect(index.toUtf16(2)).toBe(2);
    expect(index.toCodePoint(2)).toBe(2);
  });

  it("changes nothing in plain text", () => {
    const index = new CodePointIndex("plain");
    expect(index.toUtf16(5)).toBe(5);
    expect(index.toCodePoint(0)).toBe(0);
  });

  it("refuses an offset outside the text", () => {
    const index = new CodePointIndex("😀");
    expect(() => index.toUtf16(2)).toThrow(RangeError);
    expect(() => index.toUtf16(-1)).toThrow(RangeError);
    expect(() => index.toCodePoint(3)).toThrow(RangeError);
  });
});
