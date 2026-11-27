/**
 * tern-omp-vimnav — Vim-style navigation of the chat thread in the Tern terminal.
 *
 * Off by default. `/vimnav on|off` toggles it and persists the choice in ~/.omp/agent/vimnav.json;
 * in Tern the composer shows "VIMNAV" while it is on. Alt+K (or `/vimnav` with no argument) opens the
 * navigator on omp's real transcript in Tern (native rendering). Outside Tern it notifies and does nothing.
 *
 * `l` expands a block, then enters line selection (TEXT); `h` moves left there, and pressed twice at column 0
 * returns to the block; Esc also returns to the block, and `h` on a block collapses it. `i` focuses the prompt while vimnav
 * stays visible; Esc there (once the editor is done with it, e.g. out of helix Insert mode) comes back to the block view,
 * and Alt+K switches focus between the two. `f` shows hints, Esc/q in block view closes the navigator,
 * and `?` in block view shows the full key list.
 *
 * In Tern, the companion plugin in ./tern takes over Ctrl+A < (`tidy_tab_title`) and adds action
 * `plugin.vimnav.open`; both type Alt+K into the focused pane.
 *
 * Install from a clone (see README.md): omp plugin link <clone>; tern plugin install <clone>/tern
 * Uninstall: omp plugin uninstall tern-omp-vimnav; tern plugin remove vimnav
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionLiveUi } from "@oh-my-pi/pi-coding-agent";
import { copyToClipboard } from "@oh-my-pi/pi-coding-agent";
import { type KeyEvent, UiNode } from "@oh-my-pi/pi-tui";
import { isKeyRelease, matchesKey } from "./src/keys";
import { InPlaceNavigator } from "./src/inplace";
import { NativeTranscript, nativeView, type NativeView } from "./src/native";

const STATE_FILE = join(homedir(), ".omp", "agent", "vimnav.json");
const SHORTCUT = "alt+k";
// omp's own test for expecting Tern (pi-tui terminal.ts `tspExpected`, multiplexers per terminal-multiplexer.ts, which
// omp does not expose to extensions): a multiplexer started from Tern keeps TERM_PROGRAM=tern but renders rows. Outside
// Tern omp prints each extension status as a bare line under the editor, and vimnav does nothing there, so the label
// is published only here.
const IN_TERN =
	Bun.env.TERM_PROGRAM?.toLowerCase() === "tern" &&
	Bun.env.HERDR_ENV !== "1" &&
	Bun.env.WMUX !== "1" &&
	!["HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "TMUX", "STY", "ZELLIJ", "CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_REMOTE_TRANSPORT", "WMUX_SURFACE_ID"].some(name => Bun.env[name]) &&
	!/^(tmux|screen)/i.test(Bun.env.TERM ?? "");

function loadEnabled(): boolean {
	try {
		return existsSync(STATE_FILE) && JSON.parse(readFileSync(STATE_FILE, "utf8")).enabled === true;
	} catch {
		return false;
	}
}


export default function ternOmpVimnav(pi: ExtensionAPI) {
	let enabled = loadEnabled();
	const transcripts = new WeakMap<ExtensionLiveUi, NativeTranscript>();
	// `active` guards against a second open while the navigator is mounted.
	let active = false;
	// Closes the in-place navigator (listener + widget) while it is mounted.
	let closeActiveInPlace: (() => void) | undefined;

	const showStatus = (ctx: ExtensionContext) => ctx.ui.setStatus("vimnav", enabled && IN_TERN ? "VIMNAV" : undefined);

	const setEnabled = (ctx: ExtensionContext, on: boolean) => {
		enabled = on;
		if (!on) closeActiveInPlace?.();
		mkdirSync(dirname(STATE_FILE), { recursive: true });
		writeFileSync(STATE_FILE, `${JSON.stringify({ enabled })}\n`);
		showStatus(ctx);
		ctx.ui.notify(on ? "vimnav on: Alt+K opens the thread navigator" : "vimnav off", "info");
	};

	const quoteIntoPrompt = (ctx: ExtensionContext, text: string) => {
		const quoted = text
			.split("\n")
			.map(line => (line ? `> ${line}` : ">"))
			.join("\n");
		const draft = ctx.ui.getEditorText();
		ctx.ui.setEditorText(`${draft.trimEnd() ? `${draft.trimEnd()}\n\n` : ""}${quoted}\n\n`);
	};

	// Same opener choice as omp's own (utils/open.ts), but URLs also go through wslview under WSL so they open
	// in the Windows browser; omp does not expose its opener to extensions. Only http(s) URLs are opened: hrefs
	// come from transcript content, and file:// or custom schemes would hand local files to their OS handler.
	const openUrl = (ctx: ExtensionContext, href: string) => {
		const url = URL.parse(href);
		if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
			ctx.ui.notify(`vimnav: not opening non-web link ${href}`, "warning");
			return;
		}
		const command = process.platform === "darwin" ? ["open", url.href] : Bun.which("wslview") ? ["wslview", url.href] : ["xdg-open", url.href];
		try {
			Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		} catch (err) {
			ctx.ui.notify(`vimnav: could not open ${url.href}: ${err instanceof Error ? err.message : String(err)}`, "warning");
		}
	};

	const openNavigator = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI || ctx.mode !== "tui" || active) return;
		active = true;
		const { promise, resolve } = Promise.withResolvers<void>();
		let off: (() => void) | undefined;
		let unmount: (() => void) | undefined;
		let navigator: InPlaceNavigator | undefined;
		const popups = new Set<NativeView>();
		let closed = false;
		const closeInPlace = () => {
			if (closed) return;
			closed = true;
			try {
				off?.();
				off = undefined;
				navigator?.dispose();
				navigator = undefined;
				unmount?.();
				unmount = undefined;
				ctx.ui.setWidget("vimnav", undefined);
				showStatus(ctx);
			} finally {
				closeActiveInPlace = undefined;
				resolve();
			}
		};
		closeActiveInPlace = closeInPlace;
		try {
			ctx.ui.setWidget("vimnav", (ui, theme) => {
				const live = ui.live;
				if (!live?.native) {
					queueMicrotask(() => {
						closeInPlace();
						ctx.ui.notify(IN_TERN
							? "vimnav needs an omp build with live transcript navigation hooks"
							: "vimnav works in Tern only", "info");
					});
					return new UiNode("col", { hidden: true });
				}
				if (navigator) return new UiNode("col", { hidden: true });
				let transcript = transcripts.get(live);
				if (!transcript) {
					transcript = new NativeTranscript(live);
					transcripts.set(live, transcript);
				}
				const redraw = () => {
					transcript.invalidate();
					for (const popup of popups) popup.invalidate();
				};
				navigator = new InPlaceNavigator(transcript, {
					requestRender: redraw,
					rows: () => ui.size().rows,
					copy: text => copyToClipboard(text),
					quote: text => quoteIntoPrompt(ctx, text),
					close: closeInPlace,
					getToolsExpanded: () => ctx.ui.getToolsExpanded(),
					setToolsExpanded: on => ctx.ui.setToolsExpanded(on),
					showOverlay: (component, options) => {
						const view = nativeView({
							describe: cx => component.describe(cx),
							handleNativeEvent: event => component.handleNativeEvent?.(event),
							handleInput: data => navigator?.handleInput(data) === true,
						}, () => ui.size());
						popups.add(view);
						const overlay = live.showOverlay(() => new UiNode("overlay", {
							...component.nativeOverlay,
							modal: !options.passive,
							children: view.node,
							onKey: (key: KeyEvent) => {
								if (key.kind === "release") return false;
								const handled = navigator?.handleInput(key.raw || key.id) === true;
								if (handled) view.invalidate();
								return handled;
							},
						}), { passive: options.passive });
						return { hide: () => {
							overlay.hide();
							popups.delete(view);
							view.dispose();
						} };
					},
					openUrl: href => openUrl(ctx, href),
					status: state => {
						if (state) ctx.ui.setStatus("vimnav", `VIMNAV · ${state.mode}  ${state.pos}`, {
							role: "omp.vimnav.status",
							spans: [{ t: state.mode, s: "strong accent" }, { t: state.pos, s: "mono" }],
						});
						else showStatus(ctx);
					},
					notify: text => ctx.ui.notify(text, "warning"),
					accent: () => theme.hex("accent"),
				});
				unmount = transcript.mount(() => ui.size());
				const home = live.focused();
				off = ctx.ui.onTerminalInput(data => {
					if (!navigator) return undefined;
					try {
						if (isKeyRelease(data)) return undefined;
						if (matchesKey(data, SHORTCUT)) {
							navigator.toggleFocus();
							return { consume: true };
						}
						if (live.focused() !== home && !navigator.ownsFocus) return undefined;
						if (navigator.promptFocused) {
							if (!matchesKey(data, "escape") && !matchesKey(data, "esc")) return undefined;
							if (live.promptConsumesEscape()) return undefined;
							navigator.leavePrompt();
							return { consume: true };
						}
						return navigator.handleInput(data) ? { consume: true } : undefined;
					} catch {
						return undefined;
					}
				});
				return new UiNode("col", { hidden: true });
			}, { placement: "belowEditor" });
			await promise;
		} finally {
			closeInPlace();
			active = false;
		}
	};

	pi.on("session_start", (_event, ctx) => showStatus(ctx));
	pi.on("session_shutdown", () => closeActiveInPlace?.());
	pi.on("session_switch", () => closeActiveInPlace?.());

	pi.registerShortcut(SHORTCUT, {
		description: "Open the vimnav thread navigator",
		handler: async ctx => {
			if (!enabled) {
				ctx.ui.notify("vimnav is off — /vimnav on to enable", "info");
				return;
			}
			await openNavigator(ctx);
		},
	});

	pi.registerCommand("vimnav", {
		description: "Vim navigation of the thread: /vimnav on|off, or /vimnav to open it",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "on" || arg === "off") return setEnabled(ctx, arg === "on");
			if (arg !== "") {
				ctx.ui.notify("usage: /vimnav [on|off]", "warning");
				return;
			}
			if (!enabled) {
				ctx.ui.notify("vimnav is off — /vimnav on to enable", "info");
				return;
			}
			await openNavigator(ctx);
		},
	});
}
