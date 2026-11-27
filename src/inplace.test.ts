import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionLiveBlock, ExtensionLiveUi } from "@oh-my-pi/pi-coding-agent";
import { UiNode } from "@oh-my-pi/pi-tui";
import { InPlaceNavigator, type InPlaceHost } from "./inplace";
import { NativeTranscript, nativeView, type NativeView } from "./native";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(texts = ["alpha beta", "second message", "third message"]) {
	const blocks: ExtensionLiveBlock[] = texts.map((text, i) => {
		const node = new UiNode("md", { role: i === 0 ? "omp.user" : "omp.assistant", text });
		return {
			id: String(node.id), node, native: () => [node], render: () => text.split("\n"),
			setExpanded: () => { throw new Error("A prose block has no folds"); },
			dispatchAction: () => { throw new Error("This fixture has no actions"); },
		};
	});
	let transform: ((blocks: readonly ExtensionLiveBlock[]) => readonly UiNode[]) | undefined;
	const live: ExtensionLiveUi = {
		native: true,
		blocks: () => blocks,
		decorate: next => {
			transform = next;
			return () => { transform = undefined; };
		},
		invalidate: () => {},
		focused: () => null,
		promptConsumesEscape: () => false,
		showOverlay: () => { throw new Error("Use the navigator's popup host"); },
	};
	const transcript = new NativeTranscript(live);
	const copied: string[] = [];
	const quoted: string[] = [];
	const popups = new Set<NativeView>();
	let view: NativeView | undefined;
	let status: { mode: string; pos: string } | undefined;
	let expanded = false;
	const host: InPlaceHost = {
		requestRender: () => {
			transcript.invalidate();
			view?.invalidate();
			for (const popup of popups) popup.invalidate();
		},
		rows: () => 40,
		copy: async text => { copied.push(text); },
		quote: text => { quoted.push(text); },
		close: () => navigator.dispose(),
		status: next => { status = next; },
		notify: text => { throw new Error(text); },
		accent: () => "#44aaff",
		getToolsExpanded: () => expanded,
		setToolsExpanded: next => { expanded = next; },
		showOverlay: component => {
			const popup = nativeView(component, () => ({ columns: 100, rows: 40 }));
			popups.add(popup);
			return { hide: () => { popups.delete(popup); popup.dispose(); } };
		},
		openUrl: () => { throw new Error("This fixture has no links"); },
	};
	const navigator = new InPlaceNavigator(transcript, host);
	view = nativeView(navigator, () => ({ columns: 100, rows: 40 }));
	const unmount = transcript.mount();
	cleanups.push(() => { navigator.dispose(); unmount(); view?.dispose(); });
	const frame = () => {
		view?.node.children();
		return transform ? transform(blocks) : blocks.flatMap(block => block.native());
	};
	frame();
	return { blocks, transcript, navigator, host, copied, quoted, frame, unmount, status: () => status };
}

function descendants(nodes: readonly UiNode[]): UiNode[] {
	return nodes.flatMap(node => [node, ...descendants(node.children())]);
}

describe("in-place navigation on retained UI nodes", () => {
	test("copies a selected block range without replacing the original message nodes", async () => {
		const f = fixture();
		f.navigator.handleInput("gg");
		f.navigator.handleInput("Vj");
		const nodes = descendants(f.frame());
		for (const block of f.blocks) expect(nodes).toContain(block.node);
		expect(nodes.some(node => String(node.props().aria).includes("rng-first"))).toBe(true);
		f.navigator.handleInput("y");
		await Promise.resolve();
		expect(f.copied).toEqual(["alpha beta\n\nsecond message"]);
	});

	test("copies and quotes the selected graphemes in TEXT mode", async () => {
		const f = fixture();
		f.navigator.handleInput("ggl0v4l");
		f.frame();
		f.navigator.handleInput("y");
		await Promise.resolve();
		expect(f.copied).toEqual(["alpha"]);
		f.navigator.handleInput("0v4l");
		f.navigator.handleInput("c");
		expect(f.quoted).toEqual(["alpha"]);
		expect(f.navigator.promptFocused).toBe(true);
		f.navigator.leavePrompt();
		expect(f.navigator.promptFocused).toBe(false);
	});

	test("finds matches across messages and restores the cursor when incremental search is cancelled", () => {
		const f = fixture(["alpha beta", "beta again", "last"]);
		f.navigator.handleInput("gg");
		f.navigator.handleInput("/beta");
		f.frame();
		expect(f.status()?.mode).toBe("TEXT");
		expect(f.status()?.pos).toContain("1 of 2");
		f.navigator.handleInput("\x1b");
		f.frame();
		expect(f.status()?.mode).toBe("BLOCK");
		expect(f.status()?.pos).toContain("1/3");
	});

	test("activates the button named by its visible hint with an escaped native keypath", () => {
		const f = fixture(["button fixture"]);
		const actions: string[] = [];
		const button = new UiNode("row", {
			key: "button/with^~chars", actions: { click: "fixture.activate" }, title: "Activate fixture",
			children: new UiNode("text", { text: "Activate fixture" }),
			onAction: (act: string) => { actions.push(act); },
		});
		const node = new UiNode("col", { role: "omp.note", children: [button] });
		f.blocks.splice(0, 1, {
			id: String(node.id), node, native: () => [node], render: () => ["Activate fixture"],
			setExpanded: () => { throw new Error("This button has no folds"); },
			dispatchAction: (path, act) => {
				expect(path).toBe("button%2Fwith%5E%7Echars");
				button.handlers.onAction?.(act, { type: "action", key: path, act, mods: [] });
				return true;
			},
		});
		f.frame();
		f.navigator.handleInput("f");
		const labelledButton = descendants(f.frame()).find(child => child.props().title === "Activate fixture");
		const label = labelledButton?.children().find(child => child.props().role === "omp.vimnav.hint");
		const spans = label?.props() as { spans?: readonly { t: string }[] } | undefined;
		const chord = spans?.spans?.map(span => span.t).join("");
		expect(chord).toBeTruthy();
		f.navigator.handleInput(chord!.toLowerCase());
		expect(actions).toEqual(["fixture.activate"]);
	});

	test("keeps an older cursor through appended messages and removes decorations on close", () => {
		const f = fixture();
		f.navigator.handleInput("gg");
		const text = "new streamed message";
		const node = new UiNode("md", { role: "omp.assistant", text });
		f.blocks.push({
			id: String(node.id), node, native: () => [node], render: () => [text],
			setExpanded: () => { throw new Error("A prose block has no folds"); },
			dispatchAction: () => { throw new Error("This fixture has no actions"); },
		});
		f.frame();
		expect(f.status()?.pos).toContain("1/4");
		f.navigator.dispose();
		f.unmount();
		expect(f.frame()).toEqual(f.blocks.map(block => block.node));
	});

	test("handles kitty-encoded keys and leaves unknown sequences unconsumed", () => {
		const f = fixture();
		expect(f.navigator.handleInput("gg")).toBe(true);
		expect(f.navigator.handleInput("\x1b[106u")).toBe(true);
		f.frame();
		expect(f.status()?.pos).toContain("2/3");
		expect(f.navigator.handleInput("\x1b[999999z")).toBe(false);
		expect(f.navigator.handleInput("")).toBe(false);
		expect(f.navigator.handleInput("q")).toBe(true);
	});
});
