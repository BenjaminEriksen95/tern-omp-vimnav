import type { ExtensionLiveBlock, ExtensionLiveUi } from "@oh-my-pi/pi-coding-agent";
import {
	createRoot,
	nativeSupports,
	onCleanup,
	signal,
	UiNode,
	type KeyEvent,
	type PasteEvent,
	type Reveal,
	type RevealAt,
	type ScrollRequest,
	type UiEvent,
	type UiKind,
	type UiProps,
} from "@oh-my-pi/pi-tui";

interface DescribeContext {
	cols: number;
	supports(kind: string): boolean;
}

// Enumerable symbols survive the navigator's object spreads, but never appear in its
// JSON shape stamps or in the wire props. A decorated snapshot can therefore keep its
// source's event handlers and field state without adding anything to the legacy tree.
const original = Symbol("vimnav.original-node");

interface Description {
	k: UiKind;
	p?: Readonly<Record<string, unknown>>;
	c?: readonly unknown[];
	key?: string;
	reveal?: RevealAt | Reveal;
	scroll?: ScrollRequest;
	[original]?: UiNode;
}

interface Snapshot {
	props: Readonly<Record<string, unknown>>;
	children: readonly UiNode[];
	description: Description;
	tool: boolean;
	fold: boolean;
}

interface Converted {
	node: UiNode;
	dispose(): void;
}

const containers: Partial<Record<UiKind, true>> = {
	col: true, row: true, card: true, section: true, tool: true,
	overlay: true, list: true, item: true, agent: true, shell: true,
};

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
	if (left === right) return true;
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
	return true;
}

function isDescription(value: unknown): value is Description {
	return value !== null && typeof value === "object" && "k" in value && typeof value.k === "string";
}

class TreeBridge {
	#snapshots = new WeakMap<UiNode, Snapshot>();
	#converted = new WeakMap<Description, Converted>();
	#owned = new Map<UiNode, Converted>();
	#used = new Set<UiNode>();
	#last: readonly UiNode[] = [];
	#next: UiNode[] | undefined;
	#count = 0;

	snapshot(node: UiNode, cx: DescribeContext): Snapshot {
		const props = node.props() as Readonly<Record<string, unknown>>;
		const children = node.children();
		const key = node.key();
		const reveal = node.reveal();
		const scroll = node.scroll();
		const previous = this.#snapshots.get(node);
		let childDescriptions = previous?.description.c;
		let nextChildren: unknown[] | undefined;
		let tool = node.kind === "tool";
		let fold = tool || typeof node.handlers.onToggle === "function" || props.collapsed !== undefined;
		for (let i = 0; i < children.length; i++) {
			const child = this.snapshot(children[i], cx);
			tool ||= child.tool;
			fold ||= child.fold;
			if (nextChildren) nextChildren.push(child.description);
			else if (childDescriptions?.[i] !== child.description) {
				nextChildren = childDescriptions ? childDescriptions.slice(0, i) : [];
				nextChildren.push(child.description);
			}
		}
		if (nextChildren) childDescriptions = nextChildren;
		else if (childDescriptions && childDescriptions.length !== children.length) childDescriptions = childDescriptions.slice(0, children.length);
		if (!childDescriptions && containers[node.kind]) childDescriptions = [];

		let describedProps = props;
		let kind = node.kind;
		if (kind === "canvas") {
			kind = "rows";
			const lines = (props.paint as (width: number) => readonly string[])(cx.cols);
			const priorProps = previous?.description.p;
			if (previous?.props === props && priorProps?.cols === cx.cols && Array.isArray(priorProps.lines) && sameItems(priorProps.lines, lines)) {
				describedProps = priorProps;
			} else {
				const { paint: _paint, ...common } = props;
				describedProps = { ...common, cols: cx.cols, lines };
			}
		}
		if (
			previous && previous.props === props && previous.children === children &&
			previous.description.p === describedProps && previous.description.c === childDescriptions &&
			previous.description.key === key && previous.description.reveal === reveal && previous.description.scroll === scroll
		) return previous;

		const description: Description = {
			k: kind,
			p: describedProps,
			...(childDescriptions ? { c: childDescriptions } : {}),
			...(key === undefined ? {} : { key }),
			...(reveal === undefined ? {} : { reveal }),
			...(scroll === undefined ? {} : { scroll }),
			[original]: node,
		};
		const snapshot = { props, children, description, tool, fold };
		this.#snapshots.set(node, snapshot);
		return snapshot;
	}

	convert(value: unknown, cx: DescribeContext): readonly UiNode[] {
		this.#used.clear();
		this.#next = undefined;
		this.#count = 0;
		this.#collect(value, cx);
		for (const [node, entry] of this.#owned) {
			if (this.#used.has(node)) continue;
			entry.dispose();
			this.#owned.delete(node);
		}
		this.#last = this.#next ?? (this.#count === this.#last.length ? this.#last : this.#last.slice(0, this.#count));
		return this.#last;
	}

	#append(node: UiNode, result?: UiNode[]): void {
		if (result) {
			result.push(node);
			return;
		}
		if (this.#next) this.#next.push(node);
		else if (this.#last[this.#count] !== node) {
			this.#next = this.#last.slice(0, this.#count);
			this.#next.push(node);
		}
		this.#count++;
	}

	#retain(node: UiNode): void {
		if (!this.#owned.has(node) || this.#used.has(node)) return;
		this.#used.add(node);
		for (const child of node.children()) this.#retain(child);
	}

	#collect(value: unknown, cx: DescribeContext, result?: UiNode[]): void {
		if (value === null || value === undefined || typeof value === "boolean" || value === "") return;
		if (Array.isArray(value)) {
			for (const item of value) this.#collect(item, cx, result);
			return;
		}
		if (value instanceof NativeBlockAdapter) {
			this.#collect(value.native(cx), cx, result);
			return;
		}
		if (value instanceof UiNode) {
			this.#retain(value);
			this.#append(value, result);
			return;
		}
		if (typeof value === "string" || typeof value === "number") {
			this.#collect({ k: "text", p: { text: String(value) } }, cx, result);
			return;
		}
		if (!isDescription(value)) throw new TypeError("vimnav: expected a native node or legacy description");
		const source = value[original];
		if (source && this.#snapshots.get(source)?.description === value) {
			this.#append(source, result);
			return;
		}
		const cached = this.#converted.get(value);
		if (cached && !cached.node.disposed) {
			this.#retain(cached.node);
			this.#append(cached.node, result);
			return;
		}
		const children: UiNode[] = [];
		this.#collect(value.c, cx, children);
		const props = value.p ?? {};
		const entry = createRoot(dispose => {
			// The source form takes resolved props as given: function-valued props are not
			// accidentally interpreted as accessors, and editor selection stays source-owned.
			const node = source
				? new UiNode(value.k, source.handlers as Readonly<Record<string, unknown>>, undefined, {
					props: () => props as Readonly<UiProps<UiKind>>,
					children: () => children,
					key: () => value.key,
					reveal: () => value.reveal,
					scroll: () => value.scroll,
					...(source.fieldSelection ? { fieldSelection: source.fieldSelection } : {}),
				})
				: new UiNode(value.k, {
					...props,
					propKey: props.key,
					propRef: props.ref,
					ref: undefined,
					key: value.key,
					reveal: value.reveal,
					scroll: value.scroll,
					children,
				});
			return { node, dispose };
		});
		this.#converted.set(value, entry);
		this.#owned.set(entry.node, entry);
		this.#used.add(entry.node);
		this.#append(entry.node, result);
	}

	dispose(): void {
		for (const entry of this.#owned.values()) entry.dispose();
		this.#owned.clear();
		this.#used.clear();
		this.#last = [];
		this.#next = undefined;
		this.#count = 0;
	}
}

/** A writable, legacy-shaped facade; all changes belong to this adapter, never its host node. */
export class NativeBlockAdapter {
	readonly id: string;
	#block: ExtensionLiveBlock;
	#bridge: TreeBridge;
	#cx: DescribeContext = { cols: 80, supports: nativeSupports };
	#baseline: unknown;
	#roots: readonly UiNode[] = [];
	#rootDescriptions: readonly unknown[] = [];
	#tool = false;
	#fold = false;
	#expand: (expanded: boolean) => void;

	constructor(block: ExtensionLiveBlock, bridge: TreeBridge) {
		this.id = block.id;
		this.#block = block;
		this.#bridge = bridge;
		this.#expand = expanded => block.setExpanded(expanded);
	}

	render(width: number): readonly string[] {
		return this.#block.render(width);
	}

	describe(cx: DescribeContext): unknown {
		this.#cx = cx;
		const roots = this.#block.native();
		let descriptions: unknown[] | undefined;
		let tool = false;
		let fold = false;
		for (let i = 0; i < roots.length; i++) {
			const snapshot = this.#bridge.snapshot(roots[i], cx);
			tool ||= snapshot.tool;
			fold ||= snapshot.fold;
			if (descriptions) descriptions.push(snapshot.description);
			else if (this.#rootDescriptions[i] !== snapshot.description) {
				descriptions = this.#rootDescriptions.slice(0, i);
				descriptions.push(snapshot.description);
			}
		}
		this.#tool = tool;
		this.#fold = fold;
		if (descriptions || this.#rootDescriptions.length !== roots.length) {
			this.#rootDescriptions = descriptions ?? this.#rootDescriptions.slice(0, roots.length);
			this.#baseline = roots.length === 1 ? this.#rootDescriptions[0] : { k: "col", p: { gap: "none" }, c: this.#rootDescriptions };
		}
		this.#roots = roots;
		return this.#baseline;
	}

	get setExpanded(): ((expanded: boolean) => void) | undefined {
		NativeBlockAdapter.prototype.describe.call(this, this.#cx);
		return this.#fold ? this.#expand : undefined;
	}

	// Legacy tool detection only checks for a function. It is a real expansion delegate,
	// not an unused no-op; ordinary messages and thought folds never expose this marker.
	get updateResult(): ((expanded: boolean) => void) | undefined {
		NativeBlockAdapter.prototype.describe.call(this, this.#cx);
		return this.#tool ? this.#expand : undefined;
	}

	handleNativeEvent(event: unknown): boolean {
		if (!event || typeof event !== "object" || !("type" in event) || event.type !== "action" ||
			!("key" in event) || typeof event.key !== "string" || !("act" in event) || typeof event.act !== "string") return false;
		return this.#block.dispatchAction(event.key, event.act);
	}

	native(cx: DescribeContext): unknown {
		const description = this.describe(cx);
		return description === this.#baseline ? this.#roots : description;
	}
}

export class NativeTranscript {
	#live: ExtensionLiveUi;
	#bridge = new TreeBridge();
	#adapters = new WeakMap<ExtensionLiveBlock, NativeBlockAdapter>();
	#children: NativeBlockAdapter[] = [];

	constructor(live: ExtensionLiveUi) {
		this.#live = live;
	}

	get children(): NativeBlockAdapter[] {
		const blocks = this.#live.blocks();
		let next: NativeBlockAdapter[] | undefined;
		for (let i = 0; i < blocks.length; i++) {
			const block = blocks[i];
			let adapter = this.#adapters.get(block);
			if (!adapter) {
				adapter = new NativeBlockAdapter(block, this.#bridge);
				this.#adapters.set(block, adapter);
			}
			if (next) next.push(adapter);
			else if (this.#children[i] !== adapter) {
				next = this.#children.slice(0, i);
				next.push(adapter);
			}
		}
		if (next) this.#children = next;
		else if (this.#children.length !== blocks.length) this.#children = this.#children.slice(0, blocks.length);
		return this.#children;
	}

	nativeBlocks(): readonly unknown[] {
		return this.children;
	}

	mount(size?: () => { columns: number; rows: number }): () => void {
		const unmount = this.#live.decorate(() => this.#bridge.convert(this.nativeBlocks(), {
			cols: (size?.().columns ?? process.stdout.columns) || 80,
			supports: nativeSupports,
		}));
		return () => {
			unmount();
			this.#bridge.dispose();
		};
	}

	invalidate(): void {
		this.#live.invalidate();
	}
}

export interface NativeView {
	node: UiNode;
	invalidate(): void;
	dispose(): void;
}

export function nativeView(
	component: { describe(cx: DescribeContext): unknown; handleInput?(raw: string): unknown; handleNativeEvent?(event: unknown): unknown },
	size: () => { columns: number; rows: number },
): NativeView {
	return createRoot(dispose => {
		const revision = signal(0);
		const bridge = new TreeBridge();
		onCleanup(() => bridge.dispose());
		const invalidate = (): void => { revision.update(value => value + 1); };
		const node = new UiNode("col", {
			gap: "none",
			children: () => {
				revision();
				const cx = { cols: size().columns, supports: nativeSupports };
				return bridge.convert(component.describe(cx), cx);
			},
			onKey: (key: KeyEvent) => {
				if (key.kind === "release" || !component.handleInput) return false;
				const handled = component.handleInput(key.raw || key.id);
				if (handled) invalidate();
				return handled !== false;
			},
			onPaste: (paste: PasteEvent) => {
				if (!component.handleInput) return false;
				const handled = component.handleInput(paste.text);
				if (handled) invalidate();
				return handled !== false;
			},
			onAction: (act: string, event: Extract<UiEvent, { type: "action" }>) => {
				component.handleNativeEvent?.({ ...event, type: "action", act });
				invalidate();
			},
			onEvent: (event: UiEvent) => {
				component.handleNativeEvent?.(event);
				invalidate();
			},
		});
		return { node, invalidate, dispose };
	});
}
