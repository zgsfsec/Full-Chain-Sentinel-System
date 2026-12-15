import {
	FullscreenExitOutlined,
	MinusOutlined,
	PauseCircleOutlined,
	PlayCircleOutlined,
	PlusOutlined,
	ReloadOutlined,
	SearchOutlined,
	StepBackwardOutlined,
	StepForwardOutlined,
	TeamOutlined,
} from "@ant-design/icons";
import { Button, Drawer, Empty, Input, Segmented, Select, Slider, Tag, Tooltip, Typography } from "antd";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";
import { t } from "../i18n.ts";
import {
	artifactStatusLabel,
	artifactTone,
	assignmentStatusLabel,
	assignmentTone,
	KIND_META,
	memberStateMeta,
	postAuthor,
	postClock,
	postHeadline,
	ROLE_META,
	reviewVerdictLabel,
	verdictTone,
} from "../swarm-labels.ts";
import {
	buildSwarmCanvas,
	fitSwarmCanvas,
	fitSwarmCanvasWidth,
	layoutSwarmCanvas,
	memberCardId,
	swarmCanvasColumns,
	zoomedSwarmCanvas,
	type SwarmCanvasCard,
	type SwarmCanvasCardKind,
	type SwarmCanvasNode,
	type SwarmCanvasPath,
	type SwarmCanvasSize,
} from "../swarm-canvas.ts";
import { markdownPreview } from "../swarm-text.ts";
import type {
	SentinelSwarmArtifact,
	SentinelSwarmAssignment,
	SentinelSwarmMember,
	SentinelSwarmPost,
	SentinelSwarmReview,
} from "../types.ts";
import { SwarmMarkdown } from "./SwarmMarkdown.tsx";
import "./swarm-canvas.css";

const { Text } = Typography;

export interface SwarmCanvasProps {
	members: readonly SentinelSwarmMember[];
	posts: readonly SentinelSwarmPost[];
	assignments: readonly SentinelSwarmAssignment[];
	artifacts: readonly SentinelSwarmArtifact[];
	reviews: readonly SentinelSwarmReview[];
	onJumpToPost(seq: number): void;
	onOpenAssignment(assignmentId: string, artifactId?: string | null): void;
	onInspectEvents(member: SentinelSwarmMember): void;
	onOpenSession(member: SentinelSwarmMember): void;
	/** Opens the conversation with the coordinator: the one place the operator writes to it. */
	onTalkToCoordinator(): void;
}

type Selection = { type: "card"; id: string } | { type: "path"; id: string };
type Offset = { dx: number; dy: number };
type Drag =
	| { kind: "pan"; startX: number; startY: number; x: number; y: number }
	| { kind: "card"; id: string; startX: number; startY: number; offsetX: number; offsetY: number; moved: boolean };
type View = { x: number; y: number; scale: number };
interface Bounds {
	left: number;
	top: number;
	width: number;
	height: number;
}

const MINIMAP = { w: 200, h: 120 };
/** What the floating controls take: the toolbars on top, the replay bar below. */
const INSET = { top: 56, bottom: 64 };
/**
 * Below `enter` the cards turn compact (one line each, so the whole board fits
 * at a readable size); they stay so until the zoom passes `exit`. A fit in
 * compact form never zooms past `fitMax`, which is below `exit`: the fit itself
 * never switches the form back. A fit shows the whole board only while that
 * stays at least `wholeMin`; a taller board is shown from its top instead.
 */
const COMPACT = { enter: 0.6, exit: 0.8, fitMax: 0.85, wholeMin: 0.45 };
const PLAY_STEP_MS = 450;
const NO_OFFSET: Offset = { dx: 0, dy: 0 };
const KIND_FILTERS: Array<{ value: "all" | SwarmCanvasCardKind; label: string }> = [
	{ value: "all", label: "全部" },
	{ value: "post", label: "消息" },
	{ value: "assignment", label: "分工" },
	{ value: "artifact", label: "成果" },
	{ value: "review", label: "复核" },
];
const ROLE_FILTERS = [
	{ value: "all", label: "全部角色" },
	{ value: "coordinator", label: "协调者" },
	{ value: "executor", label: "执行者" },
	{ value: "verifier", label: "验证者" },
	{ value: "operator", label: "操作员" },
	{ value: "system", label: "系统" },
];

/** Whether a card is the work of a member: what they wrote, own, produced or reviewed. */
function isWorkOf(card: SwarmCanvasCard, memberId: string): boolean {
	switch (card.kind) {
		case "post":
			return card.post.authorMemberId === memberId;
		case "assignment":
			return card.assignment.ownerMemberId === memberId || card.assignment.verifierMemberId === memberId;
		case "artifact":
			return card.artifact.authorMemberId === memberId;
		case "review":
			return card.review.verifierMemberId === memberId;
		case "member":
			return false;
	}
}

/** A CSS attribute selector for a card or line id. */
const attr = (id: string): string => `[data-id=${JSON.stringify(id)}]`;
/** Matches any of the ids; an empty set matches nothing (an empty `:is()` would be invalid). */
const isRule = (ids: ReadonlySet<string>): string => (ids.size ? `:is(${[...ids].map(attr).join(",")})` : "[data-id~=swarm-nothing]");

export function SwarmCanvas({
	members,
	posts,
	assignments,
	artifacts,
	reviews,
	onJumpToPost,
	onOpenAssignment,
	onInspectEvents,
	onOpenSession,
	onTalkToCoordinator,
}: SwarmCanvasProps) {
	const viewportRef = useRef<HTMLDivElement | null>(null);
	const worldRef = useRef<HTMLDivElement | null>(null);
	const [viewport, setViewport] = useState({ w: 0, h: 0 });
	const [view, setView] = useState<View>({ x: 0, y: 0, scale: 1 });
	const [sizes, setSizes] = useState<Record<string, SwarmCanvasSize | undefined>>({});
	const [offsets, setOffsets] = useState<Record<string, Offset>>({});
	const [selected, setSelected] = useState<Selection | null>(null);
	/** The drawer with a card's details. A jump from the team panel or the search only selects and centres. */
	const [inspectorOpen, setInspectorOpen] = useState(false);
	const [hovered, setHovered] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [kindFilter, setKindFilter] = useState<"all" | SwarmCanvasCardKind>("all");
	const [roleFilter, setRoleFilter] = useState("all");
	const [cursor, setCursor] = useState<number | null>(null);
	const [playing, setPlaying] = useState(false);
	const [teamOpen, setTeamOpen] = useState(true);
	const [compact, setCompact] = useState(false);
	const [dragging, setDragging] = useState(false);
	const drag = useRef<Drag | null>(null);
	/** Once the operator pans or zooms, the canvas stops refitting itself around new cards. */
	const userMoved = useRef(false);
	const viewRef = useRef(view);
	viewRef.current = view;
	const sizesRef = useRef(sizes);
	sizesRef.current = sizes;
	const offsetsRef = useRef(offsets);
	offsetsRef.current = offsets;
	const layoutRef = useRef<{ nodes: Record<string, SwarmCanvasNode> }>({ nodes: {} });

	const model = useMemo(
		() => buildSwarmCanvas(members, posts, assignments, artifacts, reviews),
		[members, posts, assignments, artifacts, reviews],
	);
	const visible = useCallback((seq: number | null): boolean => seq === null || cursor === null || seq <= cursor, [cursor]);
	/** The part of the viewport the floating controls leave free for the board. */
	const area = useMemo(
		() => ({
			w: Math.max(240, viewport.w - (teamOpen ? 336 : 16) - 16),
			h: Math.max(160, viewport.h - INSET.top - INSET.bottom),
		}),
		[viewport, teamOpen],
	);
	const single = useMemo(() => layoutSwarmCanvas(model, sizes, visible, { compact }), [model, sizes, visible, compact]);
	// A long board continues in a second column to the right where the viewport is
	// wide for its height. That is for the overview: read at full size, a board
	// is one column and is scrolled.
	const columns = compact ? swarmCanvasColumns(single.height, area, true) : 1;
	const layout = useMemo(
		() => (columns === 1 ? single : layoutSwarmCanvas(model, sizes, visible, { compact, columns })),
		[single, columns, model, sizes, visible, compact],
	);
	layoutRef.current = layout;
	const cardById = useMemo(() => new Map(model.cards.map((card) => [card.id, card])), [model]);
	const laneRole = useMemo(() => new Map(model.lanes.map((lane) => [lane.id, lane.role])), [model]);
	const entities = useMemo(() => ({ assignments, artifacts, reviews }), [assignments, artifacts, reviews]);

	/** What each member has on the board, for its card. */
	const memberStats = useMemo(() => {
		const stats = new Map<string, { posts: number; assignments: number; reviews: number }>();
		for (const card of model.cards) {
			if (card.kind === "member") stats.set(card.member.id, { posts: 0, assignments: 0, reviews: 0 });
		}
		for (const card of model.cards) {
			if (card.kind === "post") {
				const entry = stats.get(card.post.authorMemberId ?? "");
				if (entry) entry.posts += 1;
			} else if (card.kind === "assignment") {
				const entry = stats.get(card.assignment.ownerMemberId);
				if (entry) entry.assignments += 1;
			} else if (card.kind === "review") {
				const entry = stats.get(card.review.verifierMemberId);
				if (entry) entry.reviews += 1;
			}
		}
		return stats;
	}, [model]);

	/** The board including cards dragged out of their place. */
	const bounds = useMemo<Bounds>(() => {
		const nodes = Object.entries(layout.nodes);
		if (nodes.length === 0) return { left: 0, top: 0, width: layout.width, height: layout.height };
		const points = nodes.map(([id, node]) => {
			const offset = offsets[id] ?? NO_OFFSET;
			return { left: node.x + offset.dx, top: node.y + offset.dy, right: node.x + node.w + offset.dx, bottom: node.y + node.h + offset.dy };
		});
		const left = Math.min(...points.map((point) => point.left)) - 24;
		const top = Math.min(...points.map((point) => point.top)) - 24;
		return {
			left,
			top,
			width: Math.max(...points.map((point) => point.right)) - left + 24,
			height: Math.max(...points.map((point) => point.bottom)) - top + 24,
		};
	}, [layout, offsets]);

	/**
	 * The view a fit lands on. The whole board when that stays readable
	 * (at least `COMPACT.wholeMin`); a board taller than that is shown as wide
	 * as the viewport, from its top, and the rest is reached by scrolling.
	 */
	const fittedView = useCallback((): View => {
		const max = compact ? COMPACT.fitMax : 1;
		const whole = fitSwarmCanvas(bounds, area, max);
		const fitted = whole.scale >= COMPACT.wholeMin ? whole : fitSwarmCanvasWidth(bounds, area, max);
		return { scale: fitted.scale, x: fitted.x + 16 - bounds.left * fitted.scale, y: fitted.y + INSET.top - bounds.top * fitted.scale };
	}, [bounds, area, compact]);

	/**
	 * Shows the whole board. When the full cards are too many to fit whole at a
	 * readable zoom, they switch to their compact form, which keeps one line of
	 * each and so fits.
	 */
	const applyFit = useCallback((): void => {
		if (viewport.w === 0 || viewport.h === 0) return;
		userMoved.current = false;
		if (!compact && fitSwarmCanvas(bounds, area).scale < COMPACT.enter) {
			setCompact(true);
			return;
		}
		setView(fittedView());
	}, [fittedView, compact, viewport, bounds, area]);

	// Until the operator moves the view, a new card refits the board into it.
	useEffect(() => {
		if (userMoved.current) return;
		applyFit();
	}, [applyFit]);

	/** The compact form follows the zoom, with room between the two thresholds so it does not flicker. */
	const compactAt = useCallback((scale: number): void => {
		if (scale < COMPACT.enter) setCompact(true);
		else if (scale > COMPACT.exit) setCompact(false);
	}, []);

	useEffect(() => {
		const node = viewportRef.current;
		if (!node) return;
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0];
			if (!entry) return;
			const next = { w: entry.contentRect.width, h: entry.contentRect.height };
			// Before the first paint, so the board is never seen unrefitted.
			flushSync(() => setViewport(next));
		});
		observer.observe(node);
		return () => observer.disconnect();
	}, []);

	// The browser measures each card once it is drawn, and the layout follows
	// the measurements. A card's size depends on its text and width only, never
	// on where it is placed, so this settles after one pass.
	const nodeIds = Object.keys(layout.nodes).join("\n");
	useEffect(() => {
		const world = worldRef.current;
		if (!world) return;
		const observer = new ResizeObserver((entries) => {
			const next = { ...sizesRef.current };
			let changed = false;
			for (const entry of entries) {
				const id = (entry.target as HTMLElement).dataset.id;
				const box = entry.borderBoxSize[0];
				if (!id || !box || box.blockSize === 0) continue;
				if (next[id]?.h !== box.blockSize) {
					next[id] = { w: box.inlineSize, h: box.blockSize };
					changed = true;
				}
			}
			if (changed) flushSync(() => setSizes(next));
		});
		for (const card of world.querySelectorAll<HTMLElement>(".swarm-cc")) observer.observe(card);
		return () => observer.disconnect();
	}, [nodeIds]);

	// A plain wheel pans; a trackpad pinch or ctrl+wheel zooms around the pointer.
	useEffect(() => {
		const node = viewportRef.current;
		if (!node) return;
		const onWheel = (event: WheelEvent): void => {
			event.preventDefault();
			userMoved.current = true;
			centreTarget.current = null;
			if (event.ctrlKey || event.metaKey) {
				const rect = node.getBoundingClientRect();
				const px = event.clientX - rect.left;
				const py = event.clientY - rect.top;
				setView((current) => {
					const scale = zoomedSwarmCanvas(current.scale, event.deltaY);
					return { scale, x: px - (px - current.x) * (scale / current.scale), y: py - (py - current.y) * (scale / current.scale) };
				});
				compactAt(zoomedSwarmCanvas(viewRef.current.scale, event.deltaY));
				return;
			}
			setView((current) => ({ ...current, x: current.x - event.deltaX, y: current.y - event.deltaY }));
		};
		node.addEventListener("wheel", onWheel, { passive: false });
		return () => node.removeEventListener("wheel", onWheel);
	}, [compactAt]);

	useEffect(() => {
		if (!playing) return;
		if (cursor === null || cursor >= model.maxSeq) {
			setPlaying(false);
			return;
		}
		const timer = window.setTimeout(() => setCursor((current) => (current === null ? 0 : Math.min(model.maxSeq, current + 1))), PLAY_STEP_MS);
		return () => window.clearTimeout(timer);
	}, [playing, cursor, model.maxSeq]);

	/** The zoom a button steps by, around the middle of the viewport. */
	const zoomBy = useCallback(
		(factor: number): void => {
			userMoved.current = true;
			setView((current) => {
				const scale = Math.min(2, Math.max(0.3, current.scale * factor));
				compactAt(scale);
				return {
					scale,
					x: (viewport.w / 2) * (1 - scale / current.scale) + (current.x * scale) / current.scale,
					y: (viewport.h / 2) * (1 - scale / current.scale) + (current.y * scale) / current.scale,
				};
			});
		},
		[viewport, compactAt],
	);

	/** Centres a card, and shows it in full: jumping to a member is a request to read its lane. */
	const centreTarget = useRef<string | null>(null);
	const centreView = useCallback(
		(cardId: string, scale: number): View | null => {
			const node = layoutRef.current.nodes[cardId];
			if (!node) return null;
			const offset = offsetsRef.current[cardId] ?? NO_OFFSET;
			return {
				scale,
				x: viewport.w / 2 - (node.x + offset.dx + node.w / 2) * scale,
				y: viewport.h / 2 - (node.y + offset.dy + node.h / 2) * scale,
			};
		},
		[viewport],
	);
	const centreOn = useCallback(
		(cardId: string): void => {
			userMoved.current = true;
			const scale = Math.max(viewRef.current.scale, 0.9);
			centreTarget.current = compact && scale > COMPACT.exit ? cardId : null;
			compactAt(scale);
			setView(centreView(cardId, scale) ?? viewRef.current);
		},
		[centreView, compactAt, compact],
	);
	/**
	 * A jump from the team panel closes the panel: it covered the right of the
	 * lane, where the assignment, its artifacts and their reviews are. It comes
	 * back when the member is no longer selected.
	 */
	const panelHiddenForJump = useRef(false);
	const restoreTeamPanel = (): void => {
		if (!panelHiddenForJump.current) return;
		panelHiddenForJump.current = false;
		setTeamOpen(true);
	};
	// Leaving the compact form grows the lane around the card it was centred on,
	// and the browser's measurements arrive over a frame or two: keep the card
	// centred until the layout has settled. A pan or a zoom gives up on it.
	useEffect(() => {
		const id = centreTarget.current;
		if (!id) return;
		const next = centreView(id, viewRef.current.scale);
		if (next) setView(next);
		const timer = window.setTimeout(() => {
			centreTarget.current = null;
		}, 400);
		return () => window.clearTimeout(timer);
	}, [layout, centreView]);

	const onViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
		if (event.button !== 0) return;
		centreTarget.current = null;
		if (!drag.current) {
			drag.current = { kind: "pan", startX: event.clientX, startY: event.clientY, x: view.x, y: view.y };
			userMoved.current = true;
		}
		setDragging(true);
		// Capture here, on the viewport, wherever the press started: the move and
		// the release are then delivered to these handlers in every case.
		event.currentTarget.setPointerCapture(event.pointerId);
	};
	const onCardPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>): void => {
		if (event.button !== 0) return;
		const id = event.currentTarget.dataset.id;
		if (!id) return;
		centreTarget.current = null;
		const offset = offsetsRef.current[id] ?? NO_OFFSET;
		drag.current = { kind: "card", id, startX: event.clientX, startY: event.clientY, offsetX: offset.dx, offsetY: offset.dy, moved: false };
	}, []);
	const onCardEnter = useCallback((event: ReactPointerEvent<HTMLElement>): void => {
		setHovered(event.currentTarget.dataset.id ?? null);
	}, []);
	const onCardLeave = useCallback((): void => setHovered(null), []);
	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
		const current = drag.current;
		if (!current) return;
		const dx = event.clientX - current.startX;
		const dy = event.clientY - current.startY;
		if (current.kind === "pan") {
			setView((latest) => ({ ...latest, x: current.x + dx, y: current.y + dy }));
			return;
		}
		if (!current.moved && Math.hypot(dx, dy) < 4) return;
		// A card put somewhere by hand is where it stays: the board stops refitting around it.
		if (!current.moved) userMoved.current = true;
		current.moved = true;
		const scale = viewRef.current.scale;
		setOffsets((previous) => ({ ...previous, [current.id]: { dx: current.offsetX + dx / scale, dy: current.offsetY + dy / scale } }));
	};
	const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
		const current = drag.current;
		drag.current = null;
		setDragging(false);
		if (!current) return;
		const moved = Math.hypot(event.clientX - current.startX, event.clientY - current.startY) >= 4;
		// A press without movement is a click: on a card it opens the card, on the background it clears.
		if (current.kind === "card" && !moved) {
			const again = selected?.type === "card" && selected.id === current.id;
			setSelected(again ? null : { type: "card", id: current.id });
			setInspectorOpen(!again);
			if (again) restoreTeamPanel();
		} else if (current.kind === "pan" && !moved) {
			setSelected(null);
			setInspectorOpen(false);
			restoreTeamPanel();
		}
	};

	const keyword = query.trim().toLowerCase();
	const matches = useMemo(() => {
		const set = new Set<string>();
		if (!keyword) return set;
		for (const card of model.cards) {
			if (card.text.toLowerCase().includes(keyword) || (card.seq !== null && `#${card.seq}` === keyword)) set.add(card.id);
		}
		return set;
	}, [model, keyword]);
	const filterKept = useMemo(() => {
		const set = new Set<string>();
		for (const [id, card] of cardById) {
			if (kindFilter !== "all" && card.kind !== kindFilter) continue;
			if (roleFilter !== "all" && laneRole.get(card.laneId) !== roleFilter) continue;
			if (keyword && !matches.has(id)) continue;
			set.add(id);
		}
		return set;
	}, [cardById, laneRole, kindFilter, roleFilter, keyword, matches]);
	const filtersActive = kindFilter !== "all" || roleFilter !== "all" || Boolean(keyword);
	const focusId = selected?.type === "card" ? selected.id : selected ? null : hovered;
	/** The cards and lines that belong to what is selected or hovered; everything else fades. */
	const highlight = useMemo(() => {
		const cards = new Set<string>();
		const paths = new Set<string>();
		const link = (id: string): void => {
			cards.add(id);
			for (const path of layout.paths) {
				if (path.from !== id && path.to !== id) continue;
				paths.add(path.id);
				cards.add(path.from);
				cards.add(path.to);
			}
		};
		if (selected?.type === "path") {
			const path = layout.paths.find((item) => item.id === selected.id);
			if (path) {
				paths.add(path.id);
				cards.add(path.from);
				cards.add(path.to);
			}
		} else if (focusId) {
			// A member's card lights up everything the member did, not only lines into the card.
			const member = cardById.get(focusId);
			if (member?.kind === "member") {
				for (const card of model.cards) {
					if (isWorkOf(card, member.member.id)) link(card.id);
				}
			}
			link(focusId);
		}
		return { active: selected !== null || hovered !== null, cards, paths };
	}, [selected, focusId, layout.paths, cardById, model.cards]);
	// Fading is done with one stylesheet rather than through every card's
	// props, so hovering costs a style recalculation and not a re-render.
	const fadeCss = useMemo(() => {
		const rules: string[] = [];
		if (highlight.active) {
			rules.push(`.swarm-canvas .swarm-cc:not(${isRule(highlight.cards)}){opacity:.28}`);
			rules.push(`.swarm-canvas .swarm-edge:not(${isRule(highlight.paths)}){opacity:.05}`);
			rules.push(`.swarm-canvas .swarm-edge${isRule(highlight.paths)}{opacity:1;stroke-width:2}`);
		}
		if (filtersActive) {
			const dropped = new Set<string>();
			for (const card of model.cards) {
				if (!filterKept.has(card.id)) dropped.add(card.id);
			}
			rules.push(`.swarm-canvas .swarm-cc${isRule(dropped)}{opacity:.15}`);
		}
		if (selected) {
			rules.push(`.swarm-canvas .swarm-cc${attr(selected.id)}{outline:2px solid var(--ant-color-primary);outline-offset:2px}`);
		}
		return rules.join("\n");
	}, [highlight, filtersActive, filterKept, model.cards, selected]);

	const matchList = [...matches];
	const selectMatch = (): void => {
		if (!matchList.length) return;
		const index = matchList.indexOf(selected?.id ?? "");
		const id = matchList[(index + 1) % matchList.length];
		setSelected({ type: "card", id });
		setInspectorOpen(false);
		centreOn(id);
	};

	const edges = useMemo(
		() => (
			<svg className="swarm-canvas__edges" width={layout.width} height={layout.height} aria-hidden="true">
				<defs>
					<marker id="swarm-canvas-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
						<path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
					</marker>
				</defs>
				{layout.laneBands.map((band) => (
					<rect key={band.id} className="swarm-canvas__lane" x={band.x} y={band.y} width={band.w} height={band.h} rx={12} />
				))}
				{layout.paths.map((path) => (
					<g key={path.id}>
						<path className={`swarm-edge swarm-edge--${path.kind} ${edgeTone(path, cardById)}`} data-id={path.id} d={path.d} markerEnd="url(#swarm-canvas-arrow)" />
						{/* The visible line is thin; this transparent twin is what the pointer hits. */}
						<path
							className="swarm-edge-hit"
							d={path.d}
							onPointerDown={(event) => event.stopPropagation()}
							onClick={() => {
								setSelected({ type: "path", id: path.id });
								setInspectorOpen(true);
							}}
						/>
					</g>
				))}
			</svg>
		),
		[layout, cardById],
	);

	const cards = useMemo(
		() => (
			<>
				{layout.laneBands.map((band) => {
					const lane = model.lanes.find((item) => item.id === band.id);
					if (!lane) return null;
					const role = ROLE_META[lane.role];
					const who = lane.role === "operator" || lane.role === "system" ? t(role.label) : `@${lane.name}`;
					return (
						<div
							key={`label-${band.id}`}
							className={`swarm-canvas__lane-label role-${lane.role}`}
							style={{ top: band.y, left: band.x + 10 }}
						>
							{lane.role === "executor" || lane.role === "verifier" ? `${t(role.label)} · ` : ""}
							{who}
						</div>
					);
				})}
				{model.cards.map((card) => {
					const node = layout.nodes[card.id];
					if (!node) return null;
					return (
						<CanvasCard
							key={card.id}
							card={card}
							node={node}
							offset={offsets[card.id] ?? NO_OFFSET}
							stats={card.kind === "member" ? memberStats.get(card.member.id) : undefined}
							onPointerDown={onCardPointerDown}
							onEnter={onCardEnter}
							onLeave={onCardLeave}
						/>
					);
				})}
			</>
		),
		[layout, model, offsets, memberStats, onCardPointerDown, onCardEnter, onCardLeave],
	);

	if (model.cards.length === 0) {
		return (
			<div className="swarm-canvas swarm-canvas--empty">
				<Empty description={t("黑板暂无消息，等待协调者组建团队与分工")} />
			</div>
		);
	}

	const selectedCard = selected?.type === "card" ? cardById.get(selected.id) : undefined;
	const selectedPath = selected?.type === "path" ? layout.paths.find((path) => path.id === selected.id) : undefined;
	const live = cursor === null;
	const count = (kind: SwarmCanvasCardKind): number => model.cards.filter((card) => card.kind === kind).length;
	const working = members.filter((member) => member.status === "working").length;
	const livePosts = model.cards.filter((card) => card.kind === "post").length;
	const stats = t("成员 {members} · 消息 {posts} · 分工 {assignments} · 成果 {artifacts} · 复核 {reviews}", {
		members: members.length,
		posts: livePosts,
		assignments: count("assignment"),
		artifacts: count("artifact"),
		reviews: count("review"),
	});

	return (
		<div className={`swarm-canvas${dragging ? " is-dragging" : ""}${compact ? " is-compact" : ""}`}>
			<div
				ref={viewportRef}
				className="swarm-canvas__viewport"
				style={{ backgroundSize: `${22 * view.scale}px ${22 * view.scale}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
				onPointerDown={onViewportPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerUp}
				onPointerCancel={onPointerUp}
			>
				<div
					ref={worldRef}
					className="swarm-canvas__world"
					style={{ width: layout.width, height: layout.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
				>
					<style>{fadeCss}</style>
					{edges}
					{cards}
				</div>
			</div>

			<div className="swarm-canvas__float swarm-canvas__zoom">
				<Tooltip title={t("缩小")}>
					<Button size="small" type="text" icon={<MinusOutlined />} onClick={() => zoomBy(1 / 1.2)} />
				</Tooltip>
				<button type="button" className="swarm-canvas__percent" onClick={applyFit} title={t("适应画布")}>
					{Math.round(view.scale * 100)}%
				</button>
				<Tooltip title={t("放大")}>
					<Button size="small" type="text" icon={<PlusOutlined />} onClick={() => zoomBy(1.2)} />
				</Tooltip>
				<Tooltip title={t("适应画布")}>
					<Button size="small" type="text" icon={<FullscreenExitOutlined />} onClick={applyFit} />
				</Tooltip>
				<Tooltip title={t("一键整理：拖动过的卡片回到默认位置")}>
					<Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => setOffsets({})} disabled={Object.keys(offsets).length === 0} />
				</Tooltip>
				<span className="swarm-canvas__stats">
					{stats}
					{working > 0 && <Tag color="processing">{t("{count} 个成员工作中", { count: working })}</Tag>}
				</span>
			</div>

			<div className="swarm-canvas__float swarm-canvas__tools">
				<Input
					size="small"
					allowClear
					prefix={<SearchOutlined />}
					placeholder={t("搜索成员、消息、分工…")}
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					onPressEnter={selectMatch}
					style={{ width: 200 }}
				/>
				{keyword && (
					<button type="button" className="swarm-canvas__matches" onClick={selectMatch}>
						{matchList.length ? t("{count} 处匹配 · 回车逐个查看", { count: matchList.length }) : t("没有匹配")}
					</button>
				)}
				<Segmented
					size="small"
					value={kindFilter}
					onChange={(value) => setKindFilter(value as "all" | SwarmCanvasCardKind)}
					options={KIND_FILTERS.map((item) => ({ value: item.value, label: t(item.label) }))}
				/>
				<Select size="small" value={roleFilter} onChange={setRoleFilter} style={{ width: 112 }} options={ROLE_FILTERS.map((item) => ({ value: item.value, label: t(item.label) }))} />
				<Tooltip title={t("成员状态")}>
					<Button size="small" type={teamOpen ? "primary" : "default"} icon={<TeamOutlined />} onClick={() => setTeamOpen((open) => !open)} />
				</Tooltip>
			</div>

			{teamOpen && (
				<aside className="swarm-canvas__float swarm-canvas__team">
					<header className="swarm-canvas__team-head">
						<Text strong>{t("成员状态")}</Text>
						<Text type="secondary">{t("工作中 {working} / 共 {count}", { working, count: members.length })}</Text>
					</header>
					{members.length === 0 ? (
						<Text type="secondary">{t("暂无团队成员")}</Text>
					) : (
						[...members]
							.sort((left, right) => Number(right.status === "working") - Number(left.status === "working") || left.createdAt - right.createdAt)
							.map((member) => {
								const state = memberStateMeta(member);
								const last = posts.find((post) => post.seq === member.lastPostSeq);
								return (
									<button
										type="button"
										key={member.id}
										className={`swarm-canvas__member is-${member.status}${
											selectedCard?.kind === "member" && selectedCard.member.id === member.id ? " is-on" : ""
										}`}
										onClick={() => {
											setSelected({ type: "card", id: memberCardId(member.id) });
											setInspectorOpen(false);
											panelHiddenForJump.current = teamOpen;
											setTeamOpen(false);
											centreOn(memberCardId(member.id));
										}}
									>
										<span className={`swarm-cc__avatar role-${member.role}`}>{member.name.slice(0, 1).toUpperCase()}</span>
										<span className="swarm-canvas__member-text">
											<span className="swarm-canvas__member-name">
												@{member.name}
												<span className="swarm-canvas__member-role">{t(ROLE_META[member.role].label)}</span>
											</span>
											<span className="swarm-canvas__member-state">
												{member.status === "working"
													? t("工作中")
													: member.status === "removed"
														? t("已移除")
														: (state.reason?.label ?? t("等待"))}
												{last && member.status !== "removed" ? ` · ${postHeadline(last, entities)}` : ""}
											</span>
										</span>
									</button>
								);
							})
					)}
				</aside>
			)}

			<div className="swarm-canvas__float swarm-canvas__replay">
				<Tooltip title={t("回到开头")}>
					<Button
						size="small"
						type="text"
						icon={<StepBackwardOutlined />}
						disabled={cursor !== null && cursor <= 0}
						onClick={() => {
							setPlaying(false);
							setCursor(0);
						}}
					/>
				</Tooltip>
				<Tooltip title={t("上一条")}>
					<Button
						size="small"
						type="text"
						icon={<StepForwardOutlined rotate={180} />}
						disabled={cursor !== null && cursor <= 0}
						onClick={() => setCursor((current) => (current === null ? Math.max(0, model.maxSeq - 1) : Math.max(0, current - 1)))}
					/>
				</Tooltip>
				<Tooltip title={playing ? t("暂停回放") : t("回放")}>
					<Button
						size="small"
						type="text"
						icon={playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
						onClick={() => {
							if (live) setCursor(0);
							setPlaying((value) => !value);
						}}
					/>
				</Tooltip>
				<Tooltip title={t("下一条")}>
					<Button
						size="small"
						type="text"
						icon={<StepForwardOutlined />}
						disabled={live || (cursor ?? 0) >= model.maxSeq}
						onClick={() => {
							setPlaying(false);
							setCursor((current) => Math.min(model.maxSeq, (current ?? 0) + 1));
						}}
					/>
				</Tooltip>
				<Slider
					className="swarm-canvas__slider"
					min={0}
					max={Math.max(1, model.maxSeq)}
					value={live ? model.maxSeq : cursor ?? 0}
					disabled={model.maxSeq === 0}
					onChange={(value) => {
						setPlaying(false);
						setCursor(value >= model.maxSeq ? null : value);
					}}
					tooltip={{ formatter: (value) => `#${value}` }}
				/>
				<span className="swarm-canvas__cursor">{live ? t("实时") : `#${cursor} / #${model.maxSeq}`}</span>
				{!live && (
					<Button size="small" type="link" onClick={() => setCursor(null)}>
						{t("回到最新")}
					</Button>
				)}
			</div>

			<Minimap bounds={bounds} nodes={layout.nodes} offsets={offsets} cardById={cardById} view={view} viewport={viewport} onNavigate={(x, y) => {
				userMoved.current = true;
				setView((current) => ({ ...current, x: viewport.w / 2 - x * current.scale, y: viewport.h / 2 - y * current.scale }));
			}} />

			<Drawer
				className="swarm-inspector-drawer"
				width={480}
				open={inspectorOpen && selected !== null}
				onClose={() => {
					setInspectorOpen(false);
					setSelected(null);
					restoreTeamPanel();
				}}
				title={selectedCard ? <InspectorTitle card={selectedCard} /> : selectedPath ? t("这条连线的来源") : null}
			>
				{selectedCard ? (
					<InspectorBody
						card={selectedCard}
						posts={posts}
						assignments={assignments}
						artifacts={artifacts}
						reviews={reviews}
						onJumpToPost={onJumpToPost}
						onOpenAssignment={onOpenAssignment}
						onInspectEvents={onInspectEvents}
					onOpenSession={onOpenSession}
					onTalkToCoordinator={() => {
						// The conversation takes over from the canvas: nothing of it stays selected or open.
						setInspectorOpen(false);
						setSelected(null);
						restoreTeamPanel();
						onTalkToCoordinator();
					}}
					/>
				) : selectedPath ? (
					<PathInspector path={selectedPath} posts={posts} onJumpToPost={onJumpToPost} />
				) : null}
			</Drawer>
		</div>
	);
}

/** The colour family a line is drawn in: its verdict, or the role of who wrote the post behind it. */
function edgeTone(path: SwarmCanvasPath, cardById: ReadonlyMap<string, SwarmCanvasCard>): string {
	if (path.kind === "review" || path.kind === "rework") return `tone-${verdictTone(path.verdict ?? "approved")}`;
	if (path.kind === "artifact") return "tone-flow";
	const from = cardById.get(path.from);
	return `role-${from?.kind === "post" ? from.post.authorRole : "coordinator"}`;
}

function Minimap({
	bounds,
	nodes,
	offsets,
	cardById,
	view,
	viewport,
	onNavigate,
}: {
	bounds: Bounds;
	nodes: Record<string, SwarmCanvasNode>;
	offsets: Record<string, Offset>;
	cardById: ReadonlyMap<string, SwarmCanvasCard>;
	view: View;
	viewport: { w: number; h: number };
	onNavigate(worldX: number, worldY: number): void;
}) {
	const scale = Math.min(MINIMAP.w / bounds.width, MINIMAP.h / bounds.height);
	const toWorld = (event: ReactPointerEvent<SVGSVGElement>): { x: number; y: number } => {
		const rect = event.currentTarget.getBoundingClientRect();
		return {
			x: ((event.clientX - rect.left) / rect.width) * MINIMAP.w / scale + bounds.left,
			y: ((event.clientY - rect.top) / rect.height) * MINIMAP.h / scale + bounds.top,
		};
	};
	const at = (id: string, node: SwarmCanvasNode): { x: number; y: number } => ({
		x: (node.x + (offsets[id]?.dx ?? 0) - bounds.left) * scale,
		y: (node.y + (offsets[id]?.dy ?? 0) - bounds.top) * scale,
	});
	// The part of the board the viewport shows. It stops at the board's edge: the
	// minimap draws the board and nothing outside it.
	const viewLeft = (-view.x / view.scale - bounds.left) * scale;
	const viewTop = (-view.y / view.scale - bounds.top) * scale;
	const viewX = Math.max(0, viewLeft);
	const viewY = Math.max(0, viewTop);
	const viewWidth = Math.max(0, Math.min(bounds.width * scale, viewLeft + (viewport.w / view.scale) * scale) - viewX);
	const viewHeight = Math.max(0, Math.min(bounds.height * scale, viewTop + (viewport.h / view.scale) * scale) - viewY);
	return (
		<svg
			className="swarm-canvas__minimap"
			width={MINIMAP.w}
			height={MINIMAP.h}
			onPointerDown={(event) => {
				event.currentTarget.setPointerCapture(event.pointerId);
				const world = toWorld(event);
				onNavigate(world.x, world.y);
			}}
			onPointerMove={(event) => {
				if (!(event.buttons & 1)) return;
				const world = toWorld(event);
				onNavigate(world.x, world.y);
			}}
		>
			<rect className="swarm-canvas__minimap-bg" x={0} y={0} width={MINIMAP.w} height={MINIMAP.h} rx={8} />
			{Object.entries(nodes).map(([id, node]) => {
				const point = at(id, node);
				return (
					<rect
						key={id}
						className={`swarm-canvas__minimap-card is-${cardById.get(id)?.kind ?? "post"}`}
						x={point.x}
						y={point.y}
						width={Math.max(1.5, node.w * scale)}
						height={Math.max(1.5, node.h * scale)}
						rx={1}
					/>
				);
			})}
			<rect
				className="swarm-canvas__minimap-view"
				x={viewX}
				y={viewY}
				width={viewWidth}
				height={viewHeight}
			/>
		</svg>
	);
}

interface CanvasCardProps {
	card: SwarmCanvasCard;
	node: SwarmCanvasNode;
	offset: Offset;
	stats?: { posts: number; assignments: number; reviews: number };
	onPointerDown(event: ReactPointerEvent<HTMLElement>): void;
	onEnter(event: ReactPointerEvent<HTMLElement>): void;
	onLeave(): void;
}

const CanvasCard = memo(function CanvasCard({ card, node, offset, stats, onPointerDown, onEnter, onLeave }: CanvasCardProps) {
	const style = { left: node.x + offset.dx, top: node.y + offset.dy, width: node.w };
	const handlers = { "data-id": card.id, onPointerDown, onPointerEnter: onEnter, onPointerLeave: onLeave };
	switch (card.kind) {
		case "member": {
			const { member } = card;
			const state = memberStateMeta(member);
			return (
				<article className={`swarm-cc swarm-cc--member role-${member.role} is-${member.status}`} style={style} {...handlers}>
					<header className="swarm-cc__head">
						<span className={`swarm-cc__avatar role-${member.role}`}>{member.name.slice(0, 1).toUpperCase()}</span>
						<span className="swarm-cc__name" title={member.name}>
							@{member.name}
						</span>
						<span className={`swarm-cc__dot is-${member.status}`} />
					</header>
					<div className="swarm-cc__tags">
						<Tag bordered={false} color={ROLE_META[member.role].color}>
							{t(ROLE_META[member.role].label)}
						</Tag>
						{member.groupName && <Tag bordered={false}>{member.groupName}</Tag>}
					</div>
					<div className="swarm-cc__state">
						<Tag bordered={false} color={state.status.color}>
							{state.status.label}
						</Tag>
						{state.reason && (
							<Tooltip title={member.stateDetail ?? undefined}>
								<Tag bordered={false} color={state.reason.color}>
									{state.reason.label}
								</Tag>
							</Tooltip>
						)}
					</div>
					{member.stateDetail && (
						<div className="swarm-cc__detail" title={member.stateDetail}>
							{member.stateDetail}
						</div>
					)}
					{stats && (
						<footer className="swarm-cc__foot">
							<span>{t("发言 {count}", { count: stats.posts })}</span>
							{stats.assignments > 0 && <span>{t("分工 {count}", { count: stats.assignments })}</span>}
							{stats.reviews > 0 && <span>{t("复核 {count}", { count: stats.reviews })}</span>}
							{member.vulns > 0 && <span>{t("漏洞 {count}", { count: member.vulns })}</span>}
						</footer>
					)}
				</article>
			);
		}
		case "post": {
			const { post } = card;
			return (
				<article className={`swarm-cc swarm-cc--post role-${post.authorRole}`} style={style} {...handlers}>
					<header className="swarm-cc__head">
						<span className="swarm-cc__seq">#{post.seq}</span>
						<Tag bordered={false} color={KIND_META[post.kind].color}>
							{t(KIND_META[post.kind].label)}
						</Tag>
						<span className="swarm-cc__author">{postAuthor(post)}</span>
						<time className="swarm-cc__time">{postClock(post.createdAt)}</time>
					</header>
					<div className="swarm-cc__body">{markdownPreview(post.body)}</div>
					{(post.mentions.length > 0 || post.evidenceRefs.length > 0) && (
						<footer className="swarm-cc__foot">
							{post.mentions.slice(0, 4).map((mention) => (
								<Tag key={`${post.id}-${mention.raw}`} bordered={false} color="processing">
									{mention.raw}
								</Tag>
							))}
							{post.mentions.length > 4 && <span>+{post.mentions.length - 4}</span>}
							{post.evidenceRefs.length > 0 && <span>{t("{count} 条证据", { count: post.evidenceRefs.length })}</span>}
						</footer>
					)}
				</article>
			);
		}
		case "assignment": {
			const { assignment } = card;
			return (
				<article className="swarm-cc swarm-cc--assignment" style={style} {...handlers}>
					<header className="swarm-cc__head">
						<Tag bordered={false} color={assignmentTone(assignment.status)}>
							{assignmentStatusLabel(assignment.status)}
						</Tag>
						<span className="swarm-cc__seq">#{card.seq}</span>
					</header>
					<div className="swarm-cc__title" title={assignment.title}>
						{assignment.title}
					</div>
					{assignment.target && (
						<div className="swarm-cc__detail" title={assignment.target}>
							{t("目标")}：{assignment.target}
						</div>
					)}
					<footer className="swarm-cc__foot">
						<span>
							{t("负责人")} @{assignment.ownerName}
						</span>
						<span>{assignment.requiresReview ? `${t("验证")} @${assignment.verifierName ?? "—"}` : t("无需复核")}</span>
					</footer>
				</article>
			);
		}
		case "artifact": {
			const { artifact } = card;
			const tone = artifactTone(artifact.status);
			return (
				<article className={`swarm-cc swarm-cc--artifact tone-${tone}`} style={style} {...handlers}>
					<header className="swarm-cc__head">
						<span className="swarm-cc__badge">{t("成果 v{version}", { version: artifact.version })}</span>
						<Tag bordered={false} color={tone}>
							{artifactStatusLabel(artifact.status)}
						</Tag>
						<time className="swarm-cc__time">{postClock(artifact.createdAt)}</time>
					</header>
					<div className="swarm-cc__body">{markdownPreview(artifact.summary || artifact.conclusion)}</div>
					<footer className="swarm-cc__foot">
						<span>@{artifact.authorName}</span>
						<span>{t("{count} 条证据", { count: artifact.evidenceRefs.length })}</span>
					</footer>
				</article>
			);
		}
		case "review": {
			const { review } = card;
			const tone = verdictTone(review.verdict);
			return (
				<article className={`swarm-cc swarm-cc--review tone-${tone}`} style={style} {...handlers}>
					<header className="swarm-cc__head">
						<Tag bordered={false} color={tone}>
							{reviewVerdictLabel(review.verdict)}
						</Tag>
						<time className="swarm-cc__time">{postClock(review.createdAt)}</time>
					</header>
					<div className="swarm-cc__body">{markdownPreview(review.summary)}</div>
					<footer className="swarm-cc__foot">
						<span>
							@{review.verifierName} · {t("v{version}", { version: review.artifactVersion })}
						</span>
						{review.issues.length > 0 && <span>{t("{count} 个问题", { count: review.issues.length })}</span>}
					</footer>
				</article>
			);
		}
	}
});

function InspectorTitle({ card }: { card: SwarmCanvasCard }) {
	switch (card.kind) {
		case "member":
			return (
				<span>
					@{card.member.name} · {t(ROLE_META[card.member.role].label)}
				</span>
			);
		case "post":
			return (
				<span>
					{t("消息 #{seq}", { seq: card.post.seq })} · {t(KIND_META[card.post.kind].label)} · {postAuthor(card.post)}
				</span>
			);
		case "assignment":
			return <span>{t("分工")}「{card.assignment.title}」</span>;
		case "artifact":
			return <span>{t("成果 v{version}", { version: card.artifact.version })}</span>;
		case "review":
			return <span>{t("复核")} · {reviewVerdictLabel(card.review.verdict)}</span>;
	}
}

function EvidenceList({ refs, title }: { refs: SentinelSwarmPost["evidenceRefs"]; title: string }) {
	if (refs.length === 0) return null;
	return (
		<section className="swarm-inspector__section">
			<Text strong>{title}</Text>
			<ul className="swarm-inspector__evidence">
				{refs.map((ref, index) => (
					<li key={`${index}-${ref.ref}`}>
						<Tag bordered={false}>{ref.kind}</Tag>
						<span>{ref.label ? `${ref.label}: ` : ""}</span>
						<code>{ref.ref}</code>
					</li>
				))}
			</ul>
		</section>
	);
}

interface InspectorActions {
	onJumpToPost(seq: number): void;
	onOpenAssignment(assignmentId: string, artifactId?: string | null): void;
	onInspectEvents(member: SentinelSwarmMember): void;
	onOpenSession(member: SentinelSwarmMember): void;
	onTalkToCoordinator(): void;
}

function InspectorBody({
	card,
	posts,
	assignments,
	artifacts,
	reviews,
	onJumpToPost,
	onOpenAssignment,
	onInspectEvents,
	onOpenSession,
	onTalkToCoordinator,
}: InspectorActions & {
	card: SwarmCanvasCard;
	posts: readonly SentinelSwarmPost[];
	assignments: readonly SentinelSwarmAssignment[];
	artifacts: readonly SentinelSwarmArtifact[];
	reviews: readonly SentinelSwarmReview[];
}) {
	const stamp = (at: number): string => new Date(at).toLocaleString();
	switch (card.kind) {
		case "member": {
			const { member } = card;
			const state = memberStateMeta(member);
			const mine = assignments.filter((item) => item.ownerMemberId === member.id && item.status !== "cancelled");
			const verified = reviews.filter((item) => item.verifierMemberId === member.id);
			return (
				<div className="swarm-inspector">
					<div className="swarm-inspector__tags">
						<Tag color={state.status.color}>{state.status.label}</Tag>
						{state.reason && (
							<Tooltip title={member.stateDetail ?? undefined}>
								<Tag color={state.reason.color}>{state.reason.label}</Tag>
							</Tooltip>
						)}
						{member.groupName && <Tag bordered={false}>{t("分组 @{name}", { name: member.groupName })}</Tag>}
					</div>
					{member.stateDetail && <p className="swarm-inspector__note">{member.stateDetail}</p>}
					<dl className="swarm-inspector__facts">
						<dt>{t("模型")}</dt>
						<dd>{member.modelLabel ?? t("跟随主模型")}</dd>
						<dt>{t("预设")}</dt>
						<dd>{member.presetName ?? t("默认 Agent")}</dd>
						{member.workspace && (
							<>
								<dt>{t("工作目录")}</dt>
								<dd>
									<code>{member.workspace}</code>
								</dd>
							</>
						)}
						<dt>{t("加入于")}</dt>
						<dd>{stamp(member.createdAt)}</dd>
						<dt>{t("中枢提交")}</dt>
						<dd>{t("{count} 条漏洞", { count: member.vulns })}</dd>
						<dt>{t("Token")}</dt>
						<dd>{member.usage ? member.usage.total.toLocaleString() : "—"}</dd>
					</dl>
					{(mine.length > 0 || verified.length > 0) && (
						<section className="swarm-inspector__section">
							<Text strong>{t("分工与复核")}</Text>
							<div className="swarm-inspector__chips">
								{mine.map((item) => (
									<Tag key={item.id} className="is-clickable" color={assignmentTone(item.status)} onClick={() => onOpenAssignment(item.id)}>
										{item.title} · {assignmentStatusLabel(item.status)}
									</Tag>
								))}
								{verified.map((item) => (
									<Tag
										key={item.id}
										className="is-clickable"
										color={verdictTone(item.verdict)}
										onClick={() => onOpenAssignment(item.assignmentId, item.artifactId)}
									>
										{t("复核 v{version}", { version: item.artifactVersion })} · {reviewVerdictLabel(item.verdict)}
									</Tag>
								))}
							</div>
						</section>
					)}
					<div className="swarm-inspector__actions">
						{member.role === "coordinator" && <Button onClick={onTalkToCoordinator}>{t("发消息")}</Button>}
						<Button onClick={() => onInspectEvents(member)}>{t("执行记录")}</Button>
						{member.role !== "coordinator" && member.sessionId && <Button onClick={() => onOpenSession(member)}>{t("在对话中查看")}</Button>}
					</div>
				</div>
			);
		}
		case "post": {
			const { post } = card;
			return (
				<div className="swarm-inspector">
					<div className="swarm-inspector__tags">
						<Tag color={ROLE_META[post.authorRole].color}>{t(ROLE_META[post.authorRole].label)}</Tag>
						<Tag bordered={false} color={KIND_META[post.kind].color}>
							{t(KIND_META[post.kind].label)}
						</Tag>
						<Text type="secondary">{stamp(post.createdAt)}</Text>
					</div>
					{post.mentions.length > 0 && (
						<div className="swarm-inspector__chips">
							{post.mentions.map((mention) => (
								<Tag key={`${post.id}-${mention.raw}`} bordered={false} color="processing">
									{mention.raw}
								</Tag>
							))}
						</div>
					)}
					<SwarmMarkdown text={post.body} />
					<EvidenceList refs={post.evidenceRefs} title={t("证据引用")} />
					<div className="swarm-inspector__actions">
						<Button type="primary" onClick={() => onJumpToPost(post.seq)}>
							{t("在消息流中查看")}
						</Button>
					</div>
				</div>
			);
		}
		case "assignment": {
			const { assignment } = card;
			const versions = artifacts.filter((item) => item.assignmentId === assignment.id).sort((a, b) => a.version - b.version);
			return (
				<div className="swarm-inspector">
					<div className="swarm-inspector__tags">
						<Tag color={assignmentTone(assignment.status)}>{assignmentStatusLabel(assignment.status)}</Tag>
						{assignment.requiresReview ? <Tag bordered={false}>{t("需要独立复核")}</Tag> : <Tag bordered={false}>{t("无需复核")}</Tag>}
					</div>
					<dl className="swarm-inspector__facts">
						<dt>{t("负责人")}</dt>
						<dd>@{assignment.ownerName}</dd>
						<dt>{t("验证者")}</dt>
						<dd>{assignment.verifierName ? `@${assignment.verifierName}` : "—"}</dd>
						<dt>{t("目标")}</dt>
						<dd>{assignment.target ?? "—"}</dd>
						<dt>{t("发布于")}</dt>
						<dd>{stamp(assignment.createdAt)}</dd>
					</dl>
					<section className="swarm-inspector__section">
						<Text strong>{t("目标与要求")}</Text>
						<SwarmMarkdown text={assignment.objective} />
					</section>
					{assignment.scopeRules && (
						<section className="swarm-inspector__section">
							<Text strong>{t("范围与禁止操作")}</Text>
							<SwarmMarkdown text={assignment.scopeRules} />
						</section>
					)}
					{assignment.criteria.length > 0 && (
						<section className="swarm-inspector__section">
							<Text strong>{t("验收标准")}</Text>
							<ol className="swarm-inspector__list">
								{assignment.criteria.map((criterion, index) => (
									<li key={`${index}-${criterion}`}>{criterion}</li>
								))}
							</ol>
						</section>
					)}
					{versions.length > 0 && (
						<section className="swarm-inspector__section">
							<Text strong>{t("成果版本")}</Text>
							<div className="swarm-inspector__chips">
								{versions.map((version) => (
									<Tag key={version.id} className="is-clickable" color={artifactTone(version.status)} onClick={() => onOpenAssignment(assignment.id, version.id)}>
										{t("v{version}", { version: version.version })} · {artifactStatusLabel(version.status)}
									</Tag>
								))}
							</div>
						</section>
					)}
					<div className="swarm-inspector__actions">
						<Button type="primary" onClick={() => onOpenAssignment(assignment.id)}>
							{t("查看成果与复核")}
						</Button>
					</div>
				</div>
			);
		}
		case "artifact": {
			const { artifact } = card;
			return (
				<div className="swarm-inspector">
					<div className="swarm-inspector__tags">
						<Tag color={artifactTone(artifact.status)}>{artifactStatusLabel(artifact.status)}</Tag>
						<Text type="secondary">{stamp(artifact.createdAt)}</Text>
					</div>
					<dl className="swarm-inspector__facts">
						<dt>{t("提交者")}</dt>
						<dd>@{artifact.authorName}</dd>
					</dl>
					{artifact.summary && (
						<section className="swarm-inspector__section">
							<Text strong>{t("摘要")}</Text>
							<SwarmMarkdown text={artifact.summary} />
						</section>
					)}
					{artifact.conclusion && (
						<section className="swarm-inspector__section">
							<Text strong>{t("结论")}</Text>
							<SwarmMarkdown text={artifact.conclusion} />
						</section>
					)}
					<EvidenceList refs={artifact.evidenceRefs} title={t("证据引用")} />
					<div className="swarm-inspector__actions">
						<Button type="primary" onClick={() => onOpenAssignment(artifact.assignmentId, artifact.id)}>
							{t("查看复核")}
						</Button>
					</div>
				</div>
			);
		}
		case "review": {
			const { review } = card;
			return (
				<div className="swarm-inspector">
					<div className="swarm-inspector__tags">
						<Tag color={verdictTone(review.verdict)}>{reviewVerdictLabel(review.verdict)}</Tag>
						<Text type="secondary">{stamp(review.createdAt)}</Text>
					</div>
					<dl className="swarm-inspector__facts">
						<dt>{t("验证者")}</dt>
						<dd>@{review.verifierName}</dd>
						<dt>{t("复核对象")}</dt>
						<dd>{t("成果 v{version}", { version: review.artifactVersion })}</dd>
					</dl>
					{review.summary && (
						<section className="swarm-inspector__section">
							<Text strong>{t("复核结论")}</Text>
							<SwarmMarkdown text={review.summary} />
						</section>
					)}
					{review.issues.length > 0 && (
						<section className="swarm-inspector__section">
							<Text strong>{t("需要处理的问题")}</Text>
							<ol className="swarm-inspector__list">
								{review.issues.map((issue, index) => (
									<li key={`${index}-${issue}`}>{issue}</li>
								))}
							</ol>
						</section>
					)}
					<EvidenceList refs={review.checkedEvidence} title={t("已核查的证据")} />
					<div className="swarm-inspector__actions">
						<Button type="primary" onClick={() => onOpenAssignment(review.assignmentId, review.artifactId)}>
							{t("查看成果与复核")}
						</Button>
					</div>
				</div>
			);
		}
	}
}

/** A clicked line: which post drew it, and a way there. */
function PathInspector({ path, posts, onJumpToPost }: { path: SwarmCanvasPath; posts: readonly SentinelSwarmPost[]; onJumpToPost(seq: number): void }) {
	const post = posts.find((item) => item.seq === path.postSeq);
	const what =
		path.kind === "mention"
			? t("提及：这条帖子点名了一位成员")
			: path.kind === "artifact"
				? t("提交：分工产出了这个成果版本")
				: path.kind === "review"
					? t("复核：{verdict}", { verdict: reviewVerdictLabel(path.verdict ?? "approved") })
					: t("返工：复核没有通过，随后提交了新版本");
	return (
		<div className="swarm-inspector">
			<Text type="secondary">{what}</Text>
			{post ? (
				<>
					<SwarmMarkdown text={post.body} />
					<div className="swarm-inspector__actions">
						<Button type="primary" onClick={() => onJumpToPost(post.seq)}>
							{t("在消息流中查看 #{seq}", { seq: post.seq })}
						</Button>
					</div>
				</>
			) : (
				<Text type="secondary">{t("对应的帖子不在当前的黑板快照里。")}</Text>
			)}
		</div>
	);
}
