import { canonicalKeyId } from "@oh-my-pi/pi-coding-agent";
import { decodeKey, rawBackspaceIsCtrl, type KeyDecodeContext, type KeyEvent } from "@oh-my-pi/pi-tui";

// These helpers receive complete key events, not arbitrary chunks of stdin. The host decoder
// handles tokenization; use its protocol-aware key parser rather than another ANSI parser.
const backspaceIsCtrl = rawBackspaceIsCtrl(process.env);
const legacyContext: KeyDecodeContext = { kitty: false, backspaceIsCtrl };
const nativeContext: KeyDecodeContext = { kitty: true, backspaceIsCtrl };
const canonicalIds = new Map<string, string>();
const NAMED_IDS: Record<string, true> = {
	escape: true, esc: true, enter: true, return: true, tab: true, backspace: true, delete: true, space: true,
	up: true, down: true, left: true, right: true, pageup: true, pagedown: true, home: true, end: true,
};
let cachedRaw: string | undefined;
let cachedEvent: KeyEvent | null = null;

function idEvent(raw: string): KeyEvent | null {
	if (!raw || raw.includes("\x1b") || raw.charCodeAt(0) < 32) return null;
	const named = NAMED_IDS[raw.toLowerCase()] === true;
	const chord = /^[a-z0-9]+(?:\+[a-z0-9]+)+$/i.test(raw);
	if (!named && !chord) return null;
	const id = canonicalKeyId(raw === "esc" ? "escape" : raw === "return" ? "enter" : raw);
	return { id, kind: "press", raw };
}

function decoded(raw: string): KeyEvent | null {
	if (raw !== cachedRaw) {
		cachedRaw = raw;
		cachedEvent = decodeKey(raw, nativeContext) ?? decodeKey(raw, legacyContext) ?? idEvent(raw);
	}
	return cachedEvent;
}

export function matchesKey(raw: string, key: string): boolean {
	const event = decoded(raw);
	if (!event || event.kind === "release") return false;
	let id = canonicalIds.get(key);
	if (id === undefined) {
		id = canonicalKeyId(key);
		canonicalIds.set(key, id);
	}
	return event.id === id;
}

export function extractPrintableText(raw: string): string | undefined {
	const event = decoded(raw);
	if (event) return event.kind === "release" ? undefined : event.text;
	// Unencoded text can contain several codepoints (for example a pasted query). Every
	// codepoint must be printable according to the same decoder; escape/control data is rejected.
	if (raw.length === 0 || raw[0] === "\x1b") return undefined;
	for (const character of raw) {
		const part = decodeKey(character, nativeContext) ?? decodeKey(character, legacyContext);
		if (!part || part.kind === "release" || part.text === undefined) return undefined;
	}
	return raw;
}

export function isKeyRelease(raw: string): boolean {
	return decoded(raw)?.kind === "release";
}
