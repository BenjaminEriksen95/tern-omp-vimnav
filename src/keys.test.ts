import { describe, expect, test } from "bun:test";
import { extractPrintableText, isKeyRelease, matchesKey } from "./keys";

describe("key decoding", () => {
	test("matches kitty-encoded chords the host forwards as raw CSI", () => {
		expect(matchesKey("j", "j")).toBe(true);
		expect(matchesKey("\x1b[106u", "j")).toBe(true);
		expect(matchesKey("\x1b[107;3u", "alt+k")).toBe(true);
		expect(matchesKey("\x1b[27u", "escape")).toBe(true);
		expect(matchesKey("escape", "escape")).toBe(true);
		expect(matchesKey("alt+k", "alt+k")).toBe(true);
	});

	test("reads printable text from kitty unicode-key events", () => {
		expect(extractPrintableText("j")).toBe("j");
		expect(extractPrintableText("\x1b[106u")).toBe("j");
		expect(extractPrintableText("jk")).toBe("jk");
	});

	test("drops kitty release events", () => {
		expect(isKeyRelease("\x1b[97;1:3u")).toBe(true);
		expect(isKeyRelease("j")).toBe(false);
	});
});
