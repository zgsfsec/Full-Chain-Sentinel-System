/**
 * The collaboration canvas: a lane per member, dragged and zoomed as one
 * surface.
 *
 * Pan, zoom and card drags write to the DOM directly on the next animation
 * frame, so moving the board never re-renders React. Only the new data, a
 * selection, a filter or the replay cursor do. Cards outside the viewport are
 * hidden with a class, the same way an edge whose cards are both out of view
 * is. A cancelled frame or view change keeps the old picture on screen.
 */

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
import {
	Fragment,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
	type RefObject,
} from "react";
import { t } from "../i18n.ts";
import {
	artifactKindMeta,
	artifactStatusLabel,
	artifactTone,
	assignmentKindLabel,
	assignmentStatusLabel,
	assignmentTone,
	KIND_META,
	memberStateMeta,
	objectKindLabel,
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
	fitSwarmCanvasZone,
	layoutSwarmCanvas,
	memberCardId,
	offsetSwarmCanvasLayout,
	routeSwarmCanvasEdge,
	zoomedSwarmCanvas,
	type SwarmCanvasCard,
	type SwarmCanvasCardKind,
	type SwarmCanvasLayout,
	type SwarmCanvasNode,
	type SwarmCanvasPath,
	type SwarmCanvasSize,
} from "../swarm-canvas.ts";
import { markdownPreview } from "../swarm-text.ts";
import {
	SENTINEL_ASSET_KIND_LABELS,
	SENTINEL_ASSET_OUTCOME_LABELS,
	SENTINEL_ASSET_STATE_LABELS,
	SENTINEL_VULN_SEVERITY_LABELS,
	SENTINEL_VULN_STATUS_LABELS,
	type SentinelAssetSummary,
	type SentinelSwarmArtifact,
	type SentinelSwarmAssetOutput,
	type SentinelSwarmAssignment,
	type SentinelSwarmDelivery,
	type SentinelSwarmDeliveryStatus,
	type SentinelSwarmHive,
	type SentinelSwarmMember,
	type SentinelSwarmObject,
	type SentinelSwarmPost,
	type SentinelSwarmResourceLock,
	type SentinelSwarmReview,
	type SentinelTeamGoal,
	type SentinelVulnSeverity,
	type SentinelVulnSummary,
} from "../types.ts";
import { TeamGoalDrawer, TeamGoalPill } from "./EngineTeamGoal.tsx";
import { SwarmMarkdown } from "./SwarmMarkdown.tsx";
import "./swarm-canvas.css";

const { Text } = Typography;

export interface SwarmCanvasProps {
	/** The run whose view is remembered; without it the view is not saved. */
	engineId?: string;
	/** Whether the canvas tab is showing. A hidden canvas holds its last render. */
	active?: boolean;
	goal?: SentinelTeamGoal | null;
	/** Multi-hive partitions; shown as per-hive status pills when the run uses them. */
	hives?: readonly SentinelSwarmHive[];
	roundLimit?: number;
	members: readonly SentinelSwarmMember[];
	objects?: readonly SentinelSwarmObject[];
	posts: readonly SentinelSwarmPost[];
	assignments: readonly SentinelSwarmAssignment[];
	artifacts: readonly SentinelSwarmArtifact[];
	reviews: readonly SentinelSwarmReview[];
	/** Active exclusive resource locks held by members or assignments. */
	locks?: readonly SentinelSwarmResourceLock[];
	/** Per-recipient notification delivery states for blackboard posts. */
	deliveries?: readonly SentinelSwarmDelivery[];
	/** Findings this run's members submitted to the vulnerability hub. */
	vulns?: readonly SentinelVulnSummary[];
	/** Assets this run's members reported or tested, with their member attribution. */
	assets?: readonly SentinelSwarmAssetOutput[];
	onJumpToPost(seq: number): void;
	onOpenVuln?(vulnId: string): void;
	onOpenAsset?(assetId: string): void;
	onOpenAssignment(assignmentId: string, artifactId?: string | null): void;
	onInspectEvents(member: SentinelSwarmMember): void;
	/** Opens the read-only local-board drawer for an executor member. */
	onOpenLocalBoard(member: SentinelSwarmMember): void;
	onOpenSession(member: SentinelSwarmMember): void;
	/** Opens the conversation with the coordinator: the one place the operator writes to it. */
	onTalkToCoordinator(): void;
}

type Selection = { type: "card"; id: string };
type Offset = { dx: number; dy: number };
/** The DOM of one line attached to the card being dragged: its visible path and moving dot. */
interface LiveDragEdge {
	path: SwarmCanvasPath;
	line: SVGPathElement;
	motion: SVGAnimationElement | null;
}
/** The member block of the card being dragged: its frame and label, and the cards that decide its bounds. */
interface LiveDragZone {
	rect: SVGRectElement | null;
	label: HTMLElement | null;
	cards: string[];
}
type Drag =
	| { kind: "pan"; startX: number; startY: number; x: number; y: number }
	| {
			kind: "card";
			id: string;
			element: HTMLElement;
			startX: number;
			startY: number;
			startOffset: Offset;
			current: Offset;
			moved: boolean;
			edges: LiveDragEdge[];
			zone: LiveDragZone | null;
	  };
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
/** A board that fits whole at this zoom or better is shown whole; otherwise as wide as the viewport from its top. */
const WHOLE_MIN = 0.36;
const FIT_MAX = 1;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 2;
const VIEW_KEY_PREFIX = "sentinel.swarm-canvas.view.v1.";
const PLAY_STEP_MS = 450;
/** Flowing dots only make things busy on a large graph: they stay for a handful of lines. */
const FLOW_DOT_MAX = 24;
/** Mention lines cross blocks and become a rope on a busy board: they show by default only when there are few. */
const MENTION_EDGE_MAX = 40;
const EDGE_TONES = [
	"flow",
	"success",
	"warning",
	"error",
	"rework",
	"derive",
	"mention",
	"role-coordinator",
	"role-executor",
	"role-verifier",
	"role-operator",
	"role-system",
] as const;
const NO_OFFSET: Offset = { dx: 0, dy: 0 };
const NO_SIZES: Record<string, SwarmCanvasSize | undefined> = {};
const NO_OBJECTS: readonly SentinelSwarmObject[] = [];
const NO_HIVES: readonly SentinelSwarmHive[] = [];
const NO_LOCKS: readonly SentinelSwarmResourceLock[] = [];
const NO_DELIVERIES: readonly SentinelSwarmDelivery[] = [];
const NO_VULNS: readonly SentinelVulnSummary[] = [];
const NO_ASSETS: readonly SentinelSwarmAssetOutput[] = [];
const NO_POST_DELIVERIES: readonly SentinelSwarmDelivery[] = [];
const DELIVERY_STATUS_LABELS: Record<SentinelSwarmDeliveryStatus, string> = {
	pending: "待处理",
	delivered: "已送达",
	acked: "已消费",
	skipped: "已跳过",
};
const DELIVERY_STATUS_COLORS: Record<SentinelSwarmDeliveryStatus, string> = {
	pending: "warning",
	delivered: "processing",
	acked: "success",
	skipped: "default",
};
/** Tag colours per finding level; the hub's severity column uses the same map. */
const SEVERITY_COLORS: Record<SentinelVulnSeverity, string> = {
	critical: "red",
	high: "volcano",
	medium: "gold",
	low: "blue",
	info: "default",
};
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const KIND_FILTERS: Array<{ value: "all" | SwarmCanvasCardKind; label: string }> = [
	{ value: "all", label: "全部" },
	{ value: "post", label: "消息" },
	{ value: "assignment", label: "分工" },
	{ value: "artifact", label: "成果" },
	{ value: "review", label: "复核" },
	{ value: "vuln", label: "漏洞" },
	{ value: "asset", label: "资产" },
];
const ROLE_FILTERS = [
	{ value: "all", label: "全部角色" },
	{ value: "coordinator", label: "协调者" },
	{ value: "executor", label: "执行者" },
	{ value: "verifier", label: "验证者" },
	{ value: "operator", label: "操作员" },
	{ value: "system", label: "系统" },
];

function readStoredView(engineId: string | undefined): View | null {
	if (!engineId) return null;
	try {
		const raw = globalThis.localStorage?.getItem(VIEW_KEY_PREFIX + engineId);
		if (!raw) return null;
		const value = JSON.parse(raw) as Partial<View> | null;
		if (!value || typeof value !== "object") return null;
		const { x, y, scale } = value;
		if (typeof x !== "number" || typeof y !== "number" || typeof scale !== "number") return null;
		if (![x, y, scale].every(Number.isFinite) || scale < ZOOM_MIN || scale > ZOOM_MAX) return null;
		return { x, y, scale };
	} catch {
		return null;
	}
}

function storeView(engineId: string | undefined, view: View): void {
	if (!engineId) return;
	try {
		globalThis.localStorage?.setItem(VIEW_KEY_PREFIX + engineId, JSON.stringify(view));
	} catch {
		// A blocked or full storage only costs the remembered view.
	}
}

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
		case "vuln":
		case "asset":
			return card.memberIds.includes(memberId);
		case "member":
			return false;
	}
}

/** The clock time of a record whose timestamp is an ISO string. */
function recordClock(value: string | undefined): string {
	const at = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(at) ? postClock(at) : "";
}

function sameMemberIds(left: readonly string[], right: readonly string[]): boolean {
	return left === right || (left.length === right.length && left.every((id, index) => id === right[index]));
}

export const SwarmCanvas = memo(
	function SwarmCanvas({
		engineId,
		goal = null,
		hives = NO_HIVES,
		roundLimit = 0,
		members,
		objects = NO_OBJECTS,
		posts,
		assignments,
		artifacts,
		reviews,
		locks = NO_LOCKS,
		deliveries = NO_DELIVERIES,
		vulns = NO_VULNS,
		assets = NO_ASSETS,
		onJumpToPost,
		onOpenVuln,
		onOpenAsset,
		onOpenAssignment,
		onInspectEvents,
		onOpenLocalBoard,
		onOpenSession,
		onTalkToCoordinator,
	}: SwarmCanvasProps) {
		const viewportRef = useRef<HTMLDivElement | null>(null);
		const worldRef = useRef<HTMLDivElement | null>(null);
		const percentRef = useRef<HTMLButtonElement | null>(null);
		const minimapWindowRef = useRef<SVGRectElement | null>(null);
		const [viewport, setViewport] = useState({ w: 0, h: 0 });
		const viewportSizeRef = useRef(viewport);
		viewportSizeRef.current = viewport;
		const [offsets, setOffsets] = useState<Record<string, Offset>>({});
		const offsetsRef = useRef(offsets);
		offsetsRef.current = offsets;
		const [selected, setSelected] = useState<Selection | null>(null);
		const [hoveredCardId, setHoveredCardId] = useState<string | null>(null);
		/** The drawer with a card's details. A jump from the team panel or the search only selects and centres. */
		const [inspectorOpen, setInspectorOpen] = useState(false);
		const [query, setQuery] = useState("");
		const [kindFilter, setKindFilter] = useState<"all" | SwarmCanvasCardKind>("all");
		const [roleFilter, setRoleFilter] = useState("all");
		const [objectFilter, setObjectFilter] = useState<string>("all");
		const [goalOpen, setGoalOpen] = useState(false);
		const goalPillRef = useRef<HTMLButtonElement>(null);
		const goalCloseRef = useRef<HTMLButtonElement>(null);
		const [cursor, setCursor] = useState<number | null>(null);
		const [playing, setPlaying] = useState(false);
		const [teamOpen, setTeamOpen] = useState(true);
		const [dragging, setDragging] = useState(false);
		const drag = useRef<Drag | null>(null);
		const viewRef = useRef<View>({ x: 0, y: 0, scale: 1 });
		const layoutRef = useRef<SwarmCanvasLayout | null>(null);
		const boundsRef = useRef<Bounds>({ left: 0, top: 0, width: 0, height: 0 });
		const edgeBoxRef = useRef(new Map<string, { left: number; top: number; right: number; bottom: number }>());
		const initialised = useRef(false);
		const loadedEngine = useRef<string | undefined>(undefined);
		const rafRef = useRef(0);
		const animRef = useRef(0);
		const saveRef = useRef(0);
		const engineIdRef = useRef(engineId);
		engineIdRef.current = engineId;

		const model = useMemo(
			() => buildSwarmCanvas(members, posts, assignments, artifacts, reviews, objects, vulns, assets),
			[members, posts, assignments, artifacts, reviews, objects, vulns, assets],
		);
		const objectById = useMemo(() => new Map(objects.map((object) => [object.id, object])), [objects]);
		/** The object label an artifact inherits from the assignment it belongs to. */
		const objectLabelOfAssignment = useMemo(() => {
			const labels = new Map<string, string | undefined>();
			for (const assignment of assignments) {
				labels.set(assignment.id, assignment.objectId ? objectById.get(assignment.objectId)?.label : undefined);
			}
			return labels;
		}, [assignments, objectById]);
		const locksByMember = useMemo(() => {
			const map = new Map<string, SentinelSwarmResourceLock[]>();
			for (const lock of locks) {
				const list = map.get(lock.ownerMemberId) ?? [];
				list.push(lock);
				map.set(lock.ownerMemberId, list);
			}
			return map;
		}, [locks]);
		const locksByAssignment = useMemo(() => {
			const map = new Map<string, SentinelSwarmResourceLock[]>();
			for (const lock of locks) {
				if (!lock.assignmentId) continue;
				const list = map.get(lock.assignmentId) ?? [];
				list.push(lock);
				map.set(lock.assignmentId, list);
			}
			return map;
		}, [locks]);
		const deliveriesByPost = useMemo(() => {
			const map = new Map<string, SentinelSwarmDelivery[]>();
			for (const delivery of deliveries) {
				const list = map.get(delivery.postId) ?? [];
				list.push(delivery);
				map.set(delivery.postId, list);
			}
			return map;
		}, [deliveries]);
		const modelRef = useRef(model);
		modelRef.current = model;
		const visible = useCallback((seq: number | null): boolean => seq === null || cursor === null || seq <= cursor, [cursor]);
		/** The part of the viewport the floating controls leave free for the board. */
		const area = useMemo(
			() => ({
				w: Math.max(240, viewport.w - (teamOpen ? 336 : 16) - 16),
				h: Math.max(160, viewport.h - INSET.top - INSET.bottom),
			}),
			[viewport, teamOpen],
		);
		const layout = useMemo(() => layoutSwarmCanvas(model, NO_SIZES, visible), [model, visible]);
		layoutRef.current = layout;
		/** The board with every dragged card at its moved place: lines re-routed and member blocks refitted. */
		const placed = useMemo(() => offsetSwarmCanvasLayout(layout, model, offsets), [layout, model, offsets]);
		const hasCards = model.cards.length > 0;
		const cardById = useMemo(() => new Map(model.cards.map((card) => [card.id, card])), [model]);
		const laneRole = useMemo(() => new Map(model.lanes.map((lane) => [lane.id, lane.role])), [model]);
		const entities = useMemo(() => ({ assignments, artifacts, reviews }), [assignments, artifacts, reviews]);

		/** The board including cards dragged out of their place. */
		const bounds = useMemo<Bounds>(() => {
			const nodes = Object.values(placed.nodes);
			if (nodes.length === 0) return { left: 0, top: 0, width: placed.width, height: placed.height };
			let left = Infinity;
			let top = Infinity;
			let right = -Infinity;
			let bottom = -Infinity;
			for (const node of nodes) {
				left = Math.min(left, node.x);
				top = Math.min(top, node.y);
				right = Math.max(right, node.x + node.w);
				bottom = Math.max(bottom, node.y + node.h);
			}
			left -= 24;
			top -= 24;
			return { left, top, width: right - left + 24, height: bottom - top + 24 };
		}, [placed]);
		boundsRef.current = bounds;

		/** A box around each line, wide enough for its curve, for viewport culling. */
		const edgeBoxes = useMemo(() => {
			const boxes = new Map<string, { left: number; top: number; right: number; bottom: number }>();
			for (const path of placed.paths) {
				const from = placed.nodes[path.from];
				const to = placed.nodes[path.to];
				if (!from || !to) continue;
				boxes.set(path.id, {
					left: Math.min(from.x, to.x) - 40,
					top: Math.min(from.y, to.y) - 40,
					right: Math.max(from.x + from.w, to.x + to.w) + 40,
					bottom: Math.max(from.y + from.h, to.y + to.h) + 40,
				});
			}
			return boxes;
		}, [placed]);
		edgeBoxRef.current = edgeBoxes;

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

		/**
		 * The view a fit lands on. The whole board when that stays readable;
		 * a board taller than that is shown as wide as the viewport, from its top.
		 */
		const computeFit = useCallback((): View => {
			const whole = fitSwarmCanvas(bounds, area, FIT_MAX);
			const fitted = whole.scale >= WHOLE_MIN ? whole : fitSwarmCanvasWidth(bounds, area, FIT_MAX);
			return { scale: fitted.scale, x: fitted.x + 16 - bounds.left * fitted.scale, y: fitted.y + INSET.top - bounds.top * fitted.scale };
		}, [bounds, area]);

		/** Write the current view to the DOM: transform, dot grid, zoom label, minimap window, culling. */
		const applyNow = useCallback(() => {
			const world = worldRef.current;
			const view = viewRef.current;
			if (world) world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
			const node = viewportRef.current;
			if (node) {
				node.style.backgroundSize = `${28 * view.scale}px ${28 * view.scale}px`;
				node.style.backgroundPosition = `${view.x}px ${view.y}px`;
			}
			if (percentRef.current) percentRef.current.textContent = `${Math.round(view.scale * 100)}%`;
			const size = viewportSizeRef.current;
			const box = boundsRef.current;
			const viewWindow = minimapWindowRef.current;
			if (viewWindow && box.width > 0 && box.height > 0) {
				const ms = Math.min(MINIMAP.w / box.width, MINIMAP.h / box.height);
				const left = (-view.x / view.scale - box.left) * ms;
				const top = (-view.y / view.scale - box.top) * ms;
				const x = Math.max(0, left);
				const y = Math.max(0, top);
				viewWindow.setAttribute("x", String(x));
				viewWindow.setAttribute("y", String(y));
				viewWindow.setAttribute("width", String(Math.max(0, Math.min(box.width * ms, left + (size.w / view.scale) * ms) - x)));
				viewWindow.setAttribute("height", String(Math.max(0, Math.min(box.height * ms, top + (size.h / view.scale) * ms) - y)));
			}
			if (!world || size.w === 0 || size.h === 0) return;
			const pad = 160 / view.scale;
			const vx0 = -view.x / view.scale - pad;
			const vy0 = -view.y / view.scale - pad;
			const vx1 = (size.w - view.x) / view.scale + pad;
			const vy1 = (size.h - view.y) / view.scale + pad;
			const current = drag.current;
			const dragged = current?.kind === "card" ? current.id : "";
			const nodes = layoutRef.current?.nodes;
			if (nodes) {
				for (const element of world.querySelectorAll<HTMLElement>(".swarm-cc")) {
					const id = element.dataset.id;
					const card = id ? nodes[id] : undefined;
					if (!id || !card) continue;
					const offset = offsetsRef.current[id];
					const x = card.x + (offset?.dx ?? 0);
					const y = card.y + (offset?.dy ?? 0);
					const outside = x + card.w < vx0 || x > vx1 || y + card.h < vy0 || y > vy1;
					element.classList.toggle("is-offscreen", outside && id !== dragged);
				}
			}
			for (const group of world.querySelectorAll<SVGGElement>(".swarm-edge-group")) {
				const id = group.dataset.id;
				const line = id ? edgeBoxRef.current.get(id) : undefined;
				if (!line) continue;
				group.classList.toggle("is-offscreen", line.right < vx0 || line.left > vx1 || line.bottom < vy0 || line.top > vy1);
			}
		}, []);

		const scheduleApply = useCallback(() => {
			if (rafRef.current) return;
			rafRef.current = requestAnimationFrame(() => {
				rafRef.current = 0;
				applyNow();
			});
		}, [applyNow]);

		const saveSoon = useCallback(() => {
			if (!engineIdRef.current) return;
			window.clearTimeout(saveRef.current);
			saveRef.current = window.setTimeout(() => storeView(engineIdRef.current, viewRef.current), 350);
		}, []);

		const stopAnimation = useCallback(() => {
			if (animRef.current) {
				cancelAnimationFrame(animRef.current);
				animRef.current = 0;
			}
		}, []);

		const animateTo = useCallback(
			(target: View, ms = 200) => {
				stopAnimation();
				const from = { ...viewRef.current };
				const started = performance.now();
				const step = (now: number) => {
					const progress = Math.min(1, (now - started) / ms);
					const ease = 1 - Math.pow(1 - progress, 3);
					viewRef.current = {
						x: from.x + (target.x - from.x) * ease,
						y: from.y + (target.y - from.y) * ease,
						scale: from.scale + (target.scale - from.scale) * ease,
					};
					applyNow();
					if (progress < 1) animRef.current = requestAnimationFrame(step);
					else {
						animRef.current = 0;
						saveSoon();
					}
				};
				animRef.current = requestAnimationFrame(step);
			},
			[applyNow, saveSoon, stopAnimation],
		);

		const applyFit = useCallback(
			(animate: boolean): void => {
				if (viewportSizeRef.current.w === 0 || viewportSizeRef.current.h === 0) return;
				stopAnimation();
				const target = computeFit();
				if (animate) animateTo(target, 220);
				else {
					viewRef.current = target;
					applyNow();
				}
			},
			[computeFit, animateTo, applyNow, stopAnimation],
		);

		const zoomBy = useCallback(
			(factor: number): void => {
				const current = viewRef.current;
				const scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, current.scale * factor));
				const { w, h } = viewportSizeRef.current;
				// Buttons zoom around what is on screen, not the middle of an empty
				// column: the board is wider than the cards shown at its top.
				let cx = w / 2;
				let cy = h / 2;
				const viewportNode = viewportRef.current;
				if (viewportNode) {
					const vp = viewportNode.getBoundingClientRect();
					let left = Infinity;
					let top = Infinity;
					let right = -Infinity;
					let bottom = -Infinity;
					for (const element of viewportNode.querySelectorAll<HTMLElement>(".swarm-cc")) {
						if (element.classList.contains("is-offscreen")) continue;
						const rect = element.getBoundingClientRect();
						const l = Math.max(rect.left, vp.left);
						const t = Math.max(rect.top, vp.top);
						const r = Math.min(rect.right, vp.right);
						const b = Math.min(rect.bottom, vp.bottom);
						if (r <= l || b <= t) continue;
						if (l < left) left = l;
						if (t < top) top = t;
						if (r > right) right = r;
						if (b > bottom) bottom = b;
					}
					if (left < right && top < bottom) {
						cx = (left + right) / 2 - vp.left;
						cy = (top + bottom) / 2 - vp.top;
					}
				}
				const target = {
					scale,
					x: cx - (cx - current.x) * (scale / current.scale),
					y: cy - (cy - current.y) * (scale / current.scale),
				};
				stopAnimation();
				animateTo(target, 160);
			},
			[animateTo, stopAnimation],
		);

		// The viewport measures itself once it is on screen; before that the board is not shown.
		useIsomorphicLayoutEffect(() => {
			const node = viewportRef.current;
			if (!node) return;
			const update = (w: number, h: number): void => {
				if (w === 0 || h === 0) return;
				viewportSizeRef.current = { w, h };
				setViewport((previous) => (previous.w === w && previous.h === h ? previous : { w, h }));
			};
			const rect = node.getBoundingClientRect();
			update(rect.width, rect.height);
			const observer = new ResizeObserver((entries) => {
				const entry = entries[0];
				if (entry) update(entry.contentRect.width, entry.contentRect.height);
			});
			observer.observe(node);
			return () => observer.disconnect();
		}, [hasCards]);

		// The first view of a run: the one it was left at, or a fit that is readable from the start.
		useIsomorphicLayoutEffect(() => {
			if (!hasCards || viewport.w === 0 || viewport.h === 0) return;
			const engine = engineId ?? "";
			if (initialised.current) {
				if (loadedEngine.current === engine) return;
				loadedEngine.current = engine;
				viewRef.current = readStoredView(engineId) ?? computeFit();
				applyNow();
				setSelected(null);
				setInspectorOpen(false);
				setOffsets({});
				return;
			}
			initialised.current = true;
			loadedEngine.current = engine;
			viewRef.current = readStoredView(engineId) ?? computeFit();
			applyNow();
		}, [hasCards, viewport, computeFit, applyNow, engineId]);

		// New cards, dragged cards or another viewport change the minimap and what is in view.
		useIsomorphicLayoutEffect(() => {
			if (initialised.current) applyNow();
		}, [bounds, layout, viewport, applyNow]);

		useEffect(
			() => () => {
				window.clearTimeout(saveRef.current);
				if (rafRef.current) cancelAnimationFrame(rafRef.current);
				if (animRef.current) cancelAnimationFrame(animRef.current);
				// Before the first fit the view is still the default one: a StrictMode
				// remount must not save it as the view the user chose.
				if (initialised.current) storeView(engineIdRef.current, viewRef.current);
			},
			[],
		);

		// A plain wheel pans; a trackpad pinch or ctrl+wheel zooms around the pointer.
		useEffect(() => {
			const node = viewportRef.current;
			if (!node) return;
			const onWheel = (event: WheelEvent): void => {
				event.preventDefault();
				stopAnimation();
				const current = viewRef.current;
				if (event.ctrlKey || event.metaKey) {
					const rect = node.getBoundingClientRect();
					const px = event.clientX - rect.left;
					const py = event.clientY - rect.top;
					const scale = zoomedSwarmCanvas(current.scale, event.deltaY);
					viewRef.current = {
						scale,
						x: px - (px - current.x) * (scale / current.scale),
						y: py - (py - current.y) * (scale / current.scale),
					};
				} else {
					viewRef.current = { ...current, x: current.x - event.deltaX, y: current.y - event.deltaY };
				}
				scheduleApply();
				saveSoon();
			};
			node.addEventListener("wheel", onWheel, { passive: false });
			return () => node.removeEventListener("wheel", onWheel);
		}, [hasCards, scheduleApply, saveSoon, stopAnimation]);

		useEffect(() => {
			if (!playing) return;
			if (cursor === null || cursor >= model.maxSeq) {
				setPlaying(false);
				return;
			}
			const timer = window.setTimeout(() => setCursor((current) => (current === null ? 0 : Math.min(model.maxSeq, current + 1))), PLAY_STEP_MS);
			return () => window.clearTimeout(timer);
		}, [playing, cursor, model.maxSeq]);

		/** Centres a card, and shows it in full: jumping to a member is a request to read its lane. */
		const centreOn = useCallback(
			(cardId: string): void => {
				const node = layoutRef.current?.nodes[cardId];
				if (!node) return;
				const offset = offsetsRef.current[cardId] ?? NO_OFFSET;
				const scale = Math.max(viewRef.current.scale, 0.9);
				const { w, h } = viewportSizeRef.current;
				animateTo(
					{
						scale,
						x: w / 2 - (node.x + offset.dx + node.w / 2) * scale,
						y: h / 2 - (node.y + offset.dy + node.h / 2) * scale,
					},
					180,
				);
			},
			[animateTo],
		);

		const navigateMinimap = useCallback(
			(x: number, y: number): void => {
				stopAnimation();
				const { w, h } = viewportSizeRef.current;
				const current = viewRef.current;
				viewRef.current = { ...current, x: w / 2 - x * current.scale, y: h / 2 - y * current.scale };
				scheduleApply();
				saveSoon();
			},
			[scheduleApply, saveSoon, stopAnimation],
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

		const onViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
			if (event.button !== 0) return;
			stopAnimation();
			if (!drag.current) {
				const view = viewRef.current;
				drag.current = { kind: "pan", startX: event.clientX, startY: event.clientY, x: view.x, y: view.y };
			}
			setDragging(true);
			// Capture here, on the viewport, wherever the press started: the move and
			// the release are then delivered to these handlers in every case.
			try {
				event.currentTarget.setPointerCapture(event.pointerId);
			} catch {
				// A synthetic pointer has no active pointer to capture; the events still arrive.
			}
		};
		const onCardPointerDown = useCallback(
			(event: ReactPointerEvent<HTMLElement>): void => {
				if (event.button !== 0) return;
				const id = event.currentTarget.dataset.id;
				if (!id) return;
				stopAnimation();
				const offset = offsetsRef.current[id] ?? NO_OFFSET;
				const base = layoutRef.current;
				const world = worldRef.current;
				const edges: LiveDragEdge[] = [];
				if (base && world) {
					const touching = new Map<string, SwarmCanvasPath>();
					for (const path of base.paths) {
						if (path.from === id || path.to === id) touching.set(path.id, path);
					}
					if (touching.size > 0) {
						for (const group of world.querySelectorAll<SVGGElement>(".swarm-edge-group")) {
							if (group.classList.contains("is-offscreen")) continue;
							const pathId = group.dataset.id;
							const path = pathId ? touching.get(pathId) : undefined;
							const line = path ? group.querySelector<SVGPathElement>(".swarm-edge") : null;
							if (!path || !line) continue;
							// Hidden mention lines are not drawn while dragging; the render after the
							// drop re-routes every line from the stored offset.
							if (path.kind === "mention" && !group.classList.contains("is-shown") && !group.classList.contains("is-lit")) continue;
							edges.push({
								path,
								line,
								motion: group.querySelector<SVGAnimationElement>("animateMotion"),
							});
						}
					}
				}
				// A card of a member block drags its block's frame and label along, so the
				// role-coloured box always encloses the cards that belong to that member.
				const cards = modelRef.current.cards;
				const card = cards.find((item) => item.id === id);
				let zone: LiveDragZone | null = null;
				if (card && (card.kind === "member" || card.kind === "post") && base && world) {
					const zoneId = card.laneId;
					if (base.zones.some((item) => item.id === zoneId && item.kind === "lane")) {
						zone = {
							rect:
								[...world.querySelectorAll<SVGRectElement>(".swarm-canvas__zone")].find((item) => item.dataset.zone === zoneId) ??
								null,
							label:
								[...world.querySelectorAll<HTMLElement>(".swarm-canvas__lane-label")].find((item) => item.dataset.zone === zoneId) ??
								null,
							cards: cards
								.filter((item) => (item.kind === "member" || item.kind === "post") && item.laneId === zoneId)
								.map((item) => item.id),
						};
					}
				}
				drag.current = {
					kind: "card",
					id,
					element: event.currentTarget,
					startX: event.clientX,
					startY: event.clientY,
					startOffset: offset,
					current: offset,
					moved: false,
					edges,
					zone,
				};
			},
			[stopAnimation],
		);
		const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
			const current = drag.current;
			if (!current) return;
			const dx = event.clientX - current.startX;
			const dy = event.clientY - current.startY;
			if (current.kind === "pan") {
				if (dx === 0 && dy === 0) return;
				viewRef.current = { ...viewRef.current, x: current.x + dx, y: current.y + dy };
				scheduleApply();
				return;
			}
			if (!current.moved && Math.hypot(dx, dy) < 4) return;
			if (!current.moved) {
				current.moved = true;
				current.element.classList.add("is-dragging");
			}
			const scale = viewRef.current.scale;
			const offset = { dx: current.startOffset.dx + dx / scale, dy: current.startOffset.dy + dy / scale };
			current.current = offset;
			const base = layoutRef.current;
			const node = base?.nodes[current.id];
			if (node) {
				current.element.style.left = `${node.x + offset.dx}px`;
				current.element.style.top = `${node.y + offset.dy}px`;
			}
			if (!base) return;
			// Keep every line attached to the card while it moves, and refit the block
			// frame around the cards so nothing is left hovering at the old place.
			const placedCard = (cardId: string): SwarmCanvasNode | undefined => {
				const baseNode = base.nodes[cardId];
				if (!baseNode) return undefined;
				const applied = cardId === current.id ? offset : (offsetsRef.current[cardId] ?? NO_OFFSET);
				return { id: baseNode.id, x: baseNode.x + applied.dx, y: baseNode.y + applied.dy, w: baseNode.w, h: baseNode.h };
			};
			for (const live of current.edges) {
				const from = placedCard(live.path.from);
				const to = placedCard(live.path.to);
				if (!from || !to) continue;
				const d = routeSwarmCanvasEdge(from, to);
				live.line.setAttribute("d", d);
				live.motion?.setAttribute("path", d);
			}
			if (current.zone) {
				const zoneCards: SwarmCanvasNode[] = [];
				for (const cardId of current.zone.cards) {
					const placedNode = placedCard(cardId);
					if (placedNode) zoneCards.push(placedNode);
				}
				const fitted = fitSwarmCanvasZone(zoneCards);
				if (fitted) {
					current.zone.rect?.setAttribute("x", String(fitted.x - 10));
					current.zone.rect?.setAttribute("y", String(fitted.y + 8));
					current.zone.rect?.setAttribute("width", String(fitted.w + 20));
					current.zone.rect?.setAttribute("height", String(fitted.h));
					if (current.zone.label) {
						current.zone.label.style.left = `${fitted.x}px`;
						current.zone.label.style.top = `${fitted.y}px`;
					}
				}
			}
		};
		const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
			const current = drag.current;
			drag.current = null;
			setDragging(false);
			if (!current) return;
			const moved = Math.hypot(event.clientX - current.startX, event.clientY - current.startY) >= 4;
			if (current.kind === "card") {
				current.element.classList.remove("is-dragging");
				if (moved) {
					const next = current.current;
					setOffsets((previous) => ({ ...previous, [current.id]: next }));
				} else {
					// A press without movement is a click: on a card it opens the card.
					const again = selected?.type === "card" && selected.id === current.id;
					setSelected(again ? null : { type: "card", id: current.id });
					setInspectorOpen(!again);
					if (again) restoreTeamPanel();
				}
				return;
			}
			if (moved) {
				saveSoon();
				return;
			}
			// A click on the background clears the selection.
			setSelected(null);
			setInspectorOpen(false);
			restoreTeamPanel();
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
			const assignmentById = new Map(assignments.map((item) => [item.id, item]));
			const set = new Set<string>();
			for (const [id, card] of cardById) {
				if (kindFilter !== "all" && card.kind !== kindFilter) continue;
				if (roleFilter !== "all" && laneRole.get(card.laneId) !== roleFilter) continue;
				if (objectFilter !== "all") {
					const cardObj =
						card.kind === "assignment"
							? card.assignment.objectId
							: card.kind === "artifact"
								? assignmentById.get(card.artifact.assignmentId)?.objectId
								: card.kind === "review"
									? assignmentById.get(card.review.assignmentId)?.objectId
									: null;
					if (cardObj !== objectFilter) continue;
				}
				if (keyword && !matches.has(id)) continue;
				set.add(id);
			}
			return set;
		}, [cardById, laneRole, kindFilter, roleFilter, objectFilter, assignments, keyword, matches]);
		const filtersActive = kindFilter !== "all" || roleFilter !== "all" || objectFilter !== "all" || Boolean(keyword);

		/** The cards and lines that belong to the selected or hovered card/line; everything else fades. */
		const highlight = useMemo(() => {
			const cards = new Set<string>();
			const paths = new Set<string>();
			const link = (id: string, withMentions: boolean): void => {
				cards.add(id);
				for (const path of layout.paths) {
					if (path.from !== id && path.to !== id) continue;
					// Mention lines cross lanes; a member's whole work would draw a rope of them.
					if (!withMentions && path.kind === "mention") continue;
					paths.add(path.id);
					cards.add(path.from);
					cards.add(path.to);
				}
			};
			const focusCardId = selected ? selected.id : hoveredCardId;
			if (focusCardId) {
				// A member's card lights up everything the member did, not only lines into the card.
				const member = cardById.get(focusCardId);
				if (member?.kind === "member") {
					for (const card of model.cards) {
						if (isWorkOf(card, member.member.id)) link(card.id, false);
					}
				}
				link(focusCardId, member?.kind !== "member");
			}
			return { active: selected !== null || hoveredCardId !== null, cards, paths };
		}, [selected, hoveredCardId, layout.paths, cardById, model.cards]);
		const filterDimmed = useMemo(() => {
			if (!filtersActive) return null;
			const dropped = new Set<string>();
			for (const card of model.cards) {
				if (!filterKept.has(card.id)) dropped.add(card.id);
			}
			return dropped;
		}, [filtersActive, filterKept, model.cards]);

		// Fading and highlights are classes on the cards and lines themselves, not
		// a rewrite of the whole stylesheet: hovering and selecting stay cheap.
		useEffect(() => {
			const world = worldRef.current;
			if (!world) return;
			const active = highlight.active;
			const selectedCard = selected ? selected.id : null;
			for (const element of world.querySelectorAll<HTMLElement>(".swarm-cc")) {
				const id = element.dataset.id ?? "";
				const lit = active && highlight.cards.has(id);
				element.classList.toggle("is-dim", (active && !lit) || (filterDimmed?.has(id) ?? false));
				element.classList.toggle("is-lit", lit);
				element.classList.toggle("is-selected", selectedCard === id);
			}
			for (const group of world.querySelectorAll<SVGGElement>(".swarm-edge-group")) {
				const id = group.dataset.id ?? "";
				const lit = active && highlight.paths.has(id);
				group.classList.toggle("is-dim", active && !lit);
				group.classList.toggle("is-lit", lit);
			}
		}, [highlight, filterDimmed, selected, layout, model]);

		const matchList = [...matches];
		const selectMatch = (): void => {
			if (!matchList.length) return;
			const index = matchList.indexOf(selected?.id ?? "");
			const id = matchList[(index + 1) % matchList.length];
			setSelected({ type: "card", id });
			setInspectorOpen(false);
			centreOn(id);
		};

		// The lines and zone surfaces are redrawn only when a line or a zone really
		// moved: a member status update keeps the same picture.
		const edgeSignature = useMemo(() => {
			const parts: string[] = [];
			for (const zone of placed.zones) parts.push(`z:${zone.id}:${zone.x}:${zone.y}:${zone.w}:${zone.h}:${zone.role ?? ""}`);
			for (const path of placed.paths) parts.push(`e:${path.id}:${path.d}:${edgeTone(path)}`);
			return parts.join("|");
		}, [placed]);
		const edgeSourceRef = useRef({ layout: placed });
		edgeSourceRef.current = { layout: placed };
		const edges = useMemo<ReactNode>(() => {
			const { layout } = edgeSourceRef.current;
			const showDots = layout.paths.length > 0 && layout.paths.length <= FLOW_DOT_MAX;
			const mentions = layout.paths.filter((path) => path.kind === "mention").length;
			const showMentions = mentions > 0 && mentions <= MENTION_EDGE_MAX;
			return (
				<svg className="swarm-canvas__edges" width={layout.width} height={layout.height} aria-hidden="true">
					<defs>
						{EDGE_TONES.map((tone) => (
							<marker
								key={tone}
								id={`swarm-arrow-${tone}`}
								viewBox="0 0 10 10"
								refX="8.5"
								refY="5"
								markerWidth="6"
								markerHeight="6"
								orient="auto-start-reverse"
							>
								<path className={`swarm-edge-arrow tone-${tone}`} d="M 0 0 L 10 5 L 0 10 z" />
							</marker>
						))}
					</defs>
					{layout.zones.map((zone) => (
						<rect
							key={`zone-${zone.id}`}
							className={`swarm-canvas__zone is-${zone.kind}${zone.role ? ` role-${zone.role}` : ""}`}
							data-zone={zone.id}
							x={zone.x - 10}
							y={zone.kind === "lane" ? zone.y + 8 : zone.y - 6}
							width={zone.w + 20}
							height={zone.kind === "lane" ? zone.h : zone.h + 18}
							rx={12}
						/>
					))}
					{layout.paths.map((path, index) => {
						const tone = edgeTone(path);
						const mention = path.kind === "mention";
						return (
							<g
								key={path.id}
								className={`swarm-edge-group${mention ? " is-mention" : ""}${mention && showMentions ? " is-shown" : ""}`}
								data-id={path.id}
							>
								<path
									className={`swarm-edge swarm-edge--${path.kind} tone-${tone}`}
									data-id={path.id}
									d={path.d}
									markerEnd={`url(#swarm-arrow-${tone})`}
								/>
								{showDots && (
									<circle className={`swarm-edge-dot tone-${tone}`} r={3}>
										<animateMotion dur={`${2 + (index % 4) * 0.4}s`} repeatCount="indefinite" path={path.d} />
									</circle>
								)}
							</g>
						);
					})}
				</svg>
			);
		}, [edgeSignature]);

		const cards = useMemo(
			() => (
				<>
					{placed.zones.map((zone) => {
						if (zone.kind === "work") {
							return (
								<Fragment key={`zone-${zone.id}`}>
									<div className="swarm-canvas__zone-label" style={{ top: zone.y, left: zone.x }}>
										{t("任务流")}
									</div>
									{zone.columns.map((column) => (
										<div key={`${column.label}-${column.x}`} className="swarm-canvas__col-head" style={{ top: column.y, left: column.x }}>
											{t(column.label)}
										</div>
									))}
								</Fragment>
							);
						}
						if (zone.kind === "outputs") {
							return (
								<div key={`zone-${zone.id}`} className="swarm-canvas__zone-label" style={{ top: zone.y, left: zone.x }}>
									{t("协作产出")}
								</div>
							);
						}
						const lane = model.lanes.find((item) => item.id === zone.id);
						if (!lane) return null;
						const role = ROLE_META[lane.role];
						const who = lane.role === "operator" || lane.role === "system" ? t(role.label) : `@${lane.name}`;
						return (
							<div
								key={`label-${zone.id}`}
								className={`swarm-canvas__lane-label role-${lane.role}`}
								data-zone={zone.id}
								style={{ top: zone.y, left: zone.x }}
							>
								{lane.role !== "operator" && lane.role !== "system" ? `${t(role.label)} · ` : ""}
								{who}
							</div>
						);
					})}
					{model.cards.map((card) => {
						const node = layout.nodes[card.id];
						if (!node) return null;
						const objectLabel =
							card.kind === "assignment"
								? card.assignment.objectId
									? objectById.get(card.assignment.objectId)?.label
									: undefined
								: card.kind === "artifact"
									? objectLabelOfAssignment.get(card.artifact.assignmentId)
									: undefined;
						return (
							<CanvasCard
								key={card.id}
								card={card}
								node={node}
								offset={offsets[card.id] ?? NO_OFFSET}
								stats={card.kind === "member" ? memberStats.get(card.member.id) : undefined}
								objectLabel={objectLabel}
								cardLocks={
									card.kind === "member"
										? (locksByMember.get(card.member.id) ?? NO_LOCKS)
										: card.kind === "assignment"
											? (locksByAssignment.get(card.assignment.id) ?? NO_LOCKS)
											: NO_LOCKS
								}
								postDeliveries={card.kind === "post" ? (deliveriesByPost.get(card.post.id) ?? NO_POST_DELIVERIES) : NO_POST_DELIVERIES}
								onPointerDown={onCardPointerDown}
								onHover={setHoveredCardId}
							/>
						);
					})}
				</>
			),
			[
				placed,
				layout,
				model,
				offsets,
				memberStats,
				onCardPointerDown,
				objectById,
				objectLabelOfAssignment,
				locksByMember,
				locksByAssignment,
				deliveriesByPost,
			],
		);

		if (model.cards.length === 0) {
			return (
				<div className="swarm-canvas swarm-canvas--empty">
					<Empty description={t("黑板暂无消息，等待协调者组建团队与分工")} />
				</div>
			);
		}

		const selectedCard = selected?.type === "card" ? cardById.get(selected.id) : undefined;
		const live = cursor === null;
		const count = (kind: SwarmCanvasCardKind): number => model.cards.filter((card) => card.kind === kind).length;
		const working = members.filter((member) => member.status === "working").length;
		const livePosts = model.cards.filter((card) => card.kind === "post").length;
		const stats = t("成员 {members} · 消息 {posts} · 分工 {assignments} · 成果 {artifacts} · 复核 {reviews} · 漏洞 {vulns} · 资产 {assets}", {
			members: members.length,
			posts: livePosts,
			assignments: count("assignment"),
			artifacts: count("artifact"),
			reviews: count("review"),
			vulns: count("vuln"),
			assets: count("asset"),
		});

		return (
			<div className={`swarm-canvas${dragging ? " is-dragging" : ""}`}>
				<div
					ref={viewportRef}
					className="swarm-canvas__viewport"
					onPointerDown={onViewportPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerUp}
					onPointerCancel={onPointerUp}
				>
					<div
						ref={worldRef}
						className="swarm-canvas__world"
						style={{ width: layout.width, height: layout.height }}
					>
						{edges}
						{cards}
					</div>
				</div>

				<div className="swarm-canvas__float swarm-canvas__zoom">
					<Tooltip title={t("缩小")}>
						<Button size="small" type="text" icon={<MinusOutlined />} onClick={() => zoomBy(1 / 1.2)} />
					</Tooltip>
					<button type="button" ref={percentRef} className="swarm-canvas__percent" onClick={() => applyFit(true)} title={t("适应画布")}>
						100%
					</button>
					<Tooltip title={t("放大")}>
						<Button size="small" type="text" icon={<PlusOutlined />} onClick={() => zoomBy(1.2)} />
					</Tooltip>
					<Tooltip title={t("适应画布")}>
						<Button size="small" type="text" icon={<FullscreenExitOutlined />} onClick={() => applyFit(true)} />
					</Tooltip>
					<Tooltip title={t("一键整理：拖动过的卡片回到默认位置")}>
						<Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => setOffsets({})} disabled={Object.keys(offsets).length === 0} />
					</Tooltip>
					<span className="swarm-canvas__stats">
						{stats}
						{locks.length > 0 && ` · ${t("锁 {count}", { count: locks.length })}`}
						{working > 0 && <Tag color="processing">{t("{count} 个成员工作中", { count: working })}</Tag>}
					</span>
					{hives.length > 0 && (
						<span className="swarm-canvas__hives">
							{hives.map((hive) => {
								const status =
									hive.status === "closed"
										? t("已结案")
										: !hive.goal
											? t("待设 Goal")
											: hive.goal.status === "completed"
												? t("Goal 完成")
												: hive.goal.status === "blocked"
													? t("Goal 阻塞")
													: t("Goal {used}/{limit}", {
															used: hive.goal.roundsUsed,
															limit: roundLimit || 1,
														});
								return (
									<Tooltip
										key={hive.id}
										title={[hive.name, status, hive.goal?.objective, hive.closeNote]
											.filter(Boolean)
											.join(" · ")}
									>
										<Tag
											color={
												hive.status === "closed"
													? "default"
													: hive.goal?.status === "active"
														? "processing"
														: hive.goal?.status === "completed"
															? "success"
															: "warning"
											}
										>
											{t("蜂巢")} {hive.name} · {status}
										</Tag>
									</Tooltip>
								);
							})}
						</span>
					)}
					{goal && (
						<TeamGoalPill
							goal={goal}
							roundLimit={roundLimit}
							open={goalOpen}
							drawerId="swarm-canvas-goal-drawer"
							onToggle={() => setGoalOpen((open) => !open)}
							buttonRef={goalPillRef}
						/>
					)}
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
					{keyword ? (
						<button type="button" className="swarm-canvas__matches" onClick={selectMatch}>
							{matchList.length ? t("{count} 处匹配 · 回车逐个查看", { count: matchList.length }) : t("没有匹配")}
						</button>
					) : null}
					<Segmented
						size="small"
						value={kindFilter}
						onChange={(value) => setKindFilter(value as "all" | SwarmCanvasCardKind)}
						options={KIND_FILTERS.map((item) => ({ value: item.value, label: t(item.label) }))}
					/>
					<Select size="small" value={roleFilter} onChange={setRoleFilter} style={{ width: 112 }} options={ROLE_FILTERS.map((item) => ({ value: item.value, label: t(item.label) }))} />
					{objects.length > 0 && (
						<Select
							size="small"
							value={objectFilter}
							onChange={setObjectFilter}
							style={{ width: 132 }}
							options={[
								{ value: "all", label: t("全部对象") },
								...objects.map((object) => ({ value: object.id, label: object.label })),
							]}
						/>
					)}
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

				<Minimap
					bounds={bounds}
					nodes={layout.nodes}
					offsets={offsets}
					cardById={cardById}
					windowRef={minimapWindowRef}
					onNavigate={navigateMinimap}
				/>

				<Drawer
					className="swarm-inspector-drawer"
					width={480}
					open={inspectorOpen && selected !== null}
					onClose={() => {
						setInspectorOpen(false);
						setSelected(null);
						restoreTeamPanel();
					}}
					title={selectedCard ? <InspectorTitle card={selectedCard} /> : null}
				>
					{selectedCard ? (
						<InspectorBody
							card={selectedCard}
							posts={posts}
							objects={objects}
							members={members}
							assignments={assignments}
							artifacts={artifacts}
							reviews={reviews}
							locks={locks}
							deliveries={deliveries}
							vulns={vulns}
							assets={assets}
							onJumpToPost={onJumpToPost}
							onOpenVuln={onOpenVuln}
							onOpenAsset={onOpenAsset}
							onOpenAssignment={onOpenAssignment}
							onInspectEvents={onInspectEvents}
							onOpenLocalBoard={onOpenLocalBoard}
							onOpenSession={onOpenSession}
							onTalkToCoordinator={() => {
								// The conversation takes over from the canvas: nothing of it stays selected or open.
								setInspectorOpen(false);
								setSelected(null);
								restoreTeamPanel();
								onTalkToCoordinator();
							}}
						/>
					) : null}
				</Drawer>
				{goal && (
					<TeamGoalDrawer
						goal={goal}
						roundLimit={roundLimit}
						open={goalOpen}
						drawerId="swarm-canvas-goal-drawer"
						onClose={() => setGoalOpen(false)}
						closeButtonRef={goalCloseRef}
					/>
				)}
			</div>
		);
	},
	sameSwarmCanvasProps,
);

function sameSwarmCanvasProps(previous: SwarmCanvasProps, next: SwarmCanvasProps): boolean {
	if (previous.engineId !== next.engineId) return false;
	if (previous.active === false && next.active === false) return true;
	return (
		previous.active === next.active &&
		previous.goal === next.goal &&
		previous.hives === next.hives &&
		previous.roundLimit === next.roundLimit &&
		previous.members === next.members &&
		previous.objects === next.objects &&
		previous.posts === next.posts &&
		previous.assignments === next.assignments &&
		previous.artifacts === next.artifacts &&
		previous.reviews === next.reviews &&
		previous.locks === next.locks &&
		previous.deliveries === next.deliveries &&
		previous.vulns === next.vulns &&
		previous.assets === next.assets &&
		previous.onJumpToPost === next.onJumpToPost &&
		previous.onOpenVuln === next.onOpenVuln &&
		previous.onOpenAsset === next.onOpenAsset &&
		previous.onOpenAssignment === next.onOpenAssignment &&
		previous.onInspectEvents === next.onInspectEvents &&
		previous.onOpenLocalBoard === next.onOpenLocalBoard &&
		previous.onOpenSession === next.onOpenSession &&
		previous.onTalkToCoordinator === next.onTalkToCoordinator
	);
}

/** The colour family a line is drawn in: what produced what, how a review fell, the member a card belongs to, or the rework loop. */
function edgeTone(path: Pick<SwarmCanvasPath, "kind" | "verdict" | "role">): string {
	switch (path.kind) {
		case "artifact":
			return "flow";
		case "review":
			return verdictTone(path.verdict ?? "approved");
		case "rework":
			return "rework";
		case "derive":
		case "asset":
			return "derive";
		case "evidence":
			return "flow";
		case "author":
			return `role-${path.role ?? "system"}`;
		case "mention":
			return "mention";
	}
}

interface MinimapProps {
	bounds: Bounds;
	nodes: Record<string, SwarmCanvasNode>;
	offsets: Record<string, Offset>;
	cardById: ReadonlyMap<string, SwarmCanvasCard>;
	windowRef: RefObject<SVGRectElement | null>;
	onNavigate(worldX: number, worldY: number): void;
}

const Minimap = memo(function Minimap({ bounds, nodes, offsets, cardById, windowRef, onNavigate }: MinimapProps) {
	const scale = Math.min(MINIMAP.w / bounds.width, MINIMAP.h / bounds.height);
	const toWorld = (event: ReactPointerEvent<SVGSVGElement>): { x: number; y: number } => {
		const rect = event.currentTarget.getBoundingClientRect();
		return {
			x: ((event.clientX - rect.left) / rect.width) * MINIMAP.w / scale + bounds.left,
			y: ((event.clientY - rect.top) / rect.height) * MINIMAP.h / scale + bounds.top,
		};
	};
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
				const offset = offsets[id] ?? NO_OFFSET;
				return (
					<rect
						key={id}
						className={`swarm-canvas__minimap-card is-${cardById.get(id)?.kind ?? "post"}`}
						x={(node.x + offset.dx - bounds.left) * scale}
						y={(node.y + offset.dy - bounds.top) * scale}
						width={Math.max(1.5, node.w * scale)}
						height={Math.max(1.5, node.h * scale)}
						rx={1}
					/>
				);
			})}
			<rect ref={windowRef} className="swarm-canvas__minimap-view" x={0} y={0} width={0} height={0} />
		</svg>
	);
}, sameMinimapProps);

function sameMinimapProps(previous: MinimapProps, next: MinimapProps): boolean {
	if (previous.onNavigate !== next.onNavigate || previous.windowRef !== next.windowRef || previous.offsets !== next.offsets) return false;
	const left = previous.bounds;
	const right = next.bounds;
	if (left.left !== right.left || left.top !== right.top || left.width !== right.width || left.height !== right.height) return false;
	const ids = Object.keys(previous.nodes);
	if (ids.length !== Object.keys(next.nodes).length) return false;
	for (const id of ids) {
		const before = previous.nodes[id];
		const after = next.nodes[id];
		if (!after || before.x !== after.x || before.y !== after.y || before.w !== after.w || before.h !== after.h) return false;
		if (previous.cardById.get(id)?.kind !== next.cardById.get(id)?.kind) return false;
	}
	return true;
}

interface CanvasCardProps {
	card: SwarmCanvasCard;
	node: SwarmCanvasNode;
	offset: Offset;
	stats?: { posts: number; assignments: number; reviews: number };
	objectLabel?: string;
	cardLocks: readonly SentinelSwarmResourceLock[];
	postDeliveries: readonly SentinelSwarmDelivery[];
	onPointerDown(event: ReactPointerEvent<HTMLElement>): void;
	onHover(cardId: string | null): void;
}

const CanvasCard = memo(function CanvasCard({
	card,
	node,
	offset,
	stats,
	objectLabel,
	cardLocks,
	postDeliveries,
	onPointerDown,
	onHover,
}: CanvasCardProps) {
	const style = { left: node.x + offset.dx, top: node.y + offset.dy, width: node.w, height: node.h };
	const handlers = {
		"data-id": card.id,
		onPointerDown,
		onPointerEnter: () => onHover(card.id),
		onPointerLeave: () => onHover(null),
	};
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
						{member.workspace && (
							<Tooltip title={t("隔离目录：{workspace}", { workspace: member.workspace })}>
								<Tag bordered={false}>{member.workspace}</Tag>
							</Tooltip>
						)}
						{cardLocks.length > 0 && (
							<Tooltip title={cardLocks.map((lock) => lock.resourceKey).join("、")}>
								<Tag bordered={false} color="gold">
									{t("锁 {count}", { count: cardLocks.length })}
								</Tag>
							</Tooltip>
						)}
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
							{member.usage && member.usage.total > 0 && (
								<span className="swarm-cc__usage">
									{member.usage.total >= 1000
										? `${(member.usage.total / 1000).toFixed(1)}k`
										: String(member.usage.total)}{" "}
									tok
								</span>
							)}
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
					{(post.mentions.length > 0 || post.evidenceRefs.length > 0 || postDeliveries.length > 0) && (
						<footer className="swarm-cc__foot">
							{post.mentions.slice(0, 3).map((mention) => (
								<span key={`${post.id}-${mention.raw}`} className="swarm-cc__mention">
									{mention.raw}
								</span>
							))}
							{post.mentions.length > 3 && <span>+{post.mentions.length - 3}</span>}
							{post.evidenceRefs.length > 0 && <span className="swarm-cc__evidence">{t("{count} 条证据", { count: post.evidenceRefs.length })}</span>}
							{postDeliveries.length > 0 && (() => {
								const pending = postDeliveries.filter((item) => item.status === "pending" || item.status === "delivered").length;
								const acked = postDeliveries.filter((item) => item.status === "acked").length;
								return (
									<span className={`swarm-cc__delivery ${pending > 0 ? "is-pending" : "is-acked"}`}>
										{pending > 0 ? t("待读 {count}", { count: pending }) : t("已读 {count}", { count: acked })}
									</span>
								);
							})()}
						</footer>
					)}
				</article>
			);
		}
		case "assignment": {
			const { assignment } = card;
			const derived = assignment.sourceArtifactId || assignment.sourceReviewId;
			return (
				<article className="swarm-cc swarm-cc--assignment" style={style} {...handlers}>
					<header className="swarm-cc__head">
						<Tag bordered={false} color={assignmentTone(assignment.status)}>
							{assignmentStatusLabel(assignment.status)}
						</Tag>
						{assignment.kind !== "general" && (
							<Tag bordered={false}>{assignmentKindLabel(assignment.kind)}</Tag>
						)}
						{cardLocks.length > 0 && (
							<Tooltip title={cardLocks.map((lock) => lock.resourceKey).join("、")}>
								<Tag bordered={false} color="gold">
									{t("锁 {count}", { count: cardLocks.length })}
								</Tag>
							</Tooltip>
						)}
						<span className="swarm-cc__seq">#{card.seq}</span>
					</header>
					<div className="swarm-cc__title" title={assignment.title}>
						{assignment.title}
					</div>
					{objectLabel && (
						<div className="swarm-cc__detail" title={objectLabel}>
							{t("对象")}：{objectLabel}
						</div>
					)}
					{assignment.target && (
						<div className="swarm-cc__detail" title={assignment.target}>
							{t("目标")}：{assignment.target}
						</div>
					)}
					{derived && (
						<div className="swarm-cc__detail">
							{t("派生自")}：{assignment.sourceArtifactId ? t("成果") : t("复核")} {assignment.sourceArtifactId ?? assignment.sourceReviewId}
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
			const kindMeta = artifactKindMeta(artifact.kind);
			return (
				<article className={`swarm-cc swarm-cc--artifact tone-${tone}`} style={style} {...handlers}>
					<header className="swarm-cc__head">
						<span className="swarm-cc__badge">{t("成果 v{version}", { version: artifact.version })}</span>
						<Tag bordered={false} color={kindMeta.color}>
							{t(kindMeta.label)}
						</Tag>
						<Tag bordered={false} color={tone}>
							{artifactStatusLabel(artifact.status)}
						</Tag>
						<time className="swarm-cc__time">{postClock(artifact.createdAt)}</time>
					</header>
					{objectLabel && (
						<div className="swarm-cc__detail" title={objectLabel}>
							{t("对象")}：{objectLabel}
						</div>
					)}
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
		case "vuln": {
			const { vuln } = card;
			return (
				<article className={`swarm-cc swarm-cc--vuln sev-${vuln.severity}`} style={style} {...handlers}>
					<header className="swarm-cc__head">
						<span className="swarm-cc__badge">{t("漏洞")}</span>
						<Tag bordered={false} color={SEVERITY_COLORS[vuln.severity]}>
							{SENTINEL_VULN_SEVERITY_LABELS[vuln.severity]}
						</Tag>
						<time className="swarm-cc__time">{recordClock(vuln.createdAt)}</time>
					</header>
					<div className="swarm-cc__title" title={vuln.title}>
						{vuln.title}
					</div>
					<div className="swarm-cc__detail" title={`${vuln.label} · ${vuln.target}`}>
						{vuln.label} · {vuln.target}
					</div>
					<footer className="swarm-cc__foot">
						<span>{SENTINEL_VULN_STATUS_LABELS[vuln.status]}</span>
						{vuln.source && <span>{vuln.source}</span>}
					</footer>
				</article>
			);
		}
		case "asset": {
			const { asset } = card;
			const tone =
				asset.status === "tested"
					? "success"
					: asset.status === "testing"
						? "processing"
						: asset.status === "out_of_scope"
							? "default"
							: "warning";
			return (
				<article className={`swarm-cc swarm-cc--asset tone-${tone}`} style={style} {...handlers}>
					<header className="swarm-cc__head">
						<span className="swarm-cc__badge">{t("资产")}</span>
						<Tag bordered={false}>{SENTINEL_ASSET_KIND_LABELS[asset.kind]}</Tag>
						<Tag bordered={false}>{SENTINEL_ASSET_STATE_LABELS[asset.status]}</Tag>
						<time className="swarm-cc__time">{recordClock(asset.firstSeenAt || asset.createdAt)}</time>
					</header>
					<div className="swarm-cc__title" title={asset.title || asset.name}>
						{asset.title || asset.name}
					</div>
					<div className="swarm-cc__detail" title={`${asset.label} · ${asset.host}`}>
						{asset.label} · {asset.host}
					</div>
					<footer className="swarm-cc__foot">
						{asset.lastOutcome && <span>{SENTINEL_ASSET_OUTCOME_LABELS[asset.lastOutcome]}</span>}
						{asset.source && <span>{asset.source}</span>}
						<span>{t("{count} 次测试", { count: asset.testCount })}</span>
					</footer>
				</article>
			);
		}
	}
}, sameCanvasCardProps);

function sameCanvasCardProps(previous: CanvasCardProps, next: CanvasCardProps): boolean {
	if (previous.onPointerDown !== next.onPointerDown) return false;
	if (
		previous.node.x !== next.node.x ||
		previous.node.y !== next.node.y ||
		previous.node.w !== next.node.w ||
		previous.node.h !== next.node.h
	)
		return false;
	if (previous.offset.dx !== next.offset.dx || previous.offset.dy !== next.offset.dy) return false;
	if (previous.objectLabel !== next.objectLabel) return false;
	if (previous.cardLocks !== next.cardLocks || previous.postDeliveries !== next.postDeliveries) return false;
	const left = previous.stats;
	const right = next.stats;
	if ((left === undefined) !== (right === undefined)) return false;
	if (left && right && (left.posts !== right.posts || left.assignments !== right.assignments || left.reviews !== right.reviews)) return false;
	if (previous.card === next.card) return true;
	if (previous.card.id !== next.card.id || previous.card.kind !== next.card.kind) return false;
	switch (previous.card.kind) {
		case "member":
			return next.card.kind === "member" && previous.card.member === next.card.member;
		case "post":
			return next.card.kind === "post" && previous.card.post === next.card.post;
		case "assignment":
			return next.card.kind === "assignment" && previous.card.assignment === next.card.assignment;
		case "artifact":
			return next.card.kind === "artifact" && previous.card.artifact === next.card.artifact;
		case "review":
			return next.card.kind === "review" && previous.card.review === next.card.review;
		case "vuln":
			return next.card.kind === "vuln" && previous.card.vuln === next.card.vuln && sameMemberIds(previous.card.memberIds, next.card.memberIds);
		case "asset":
			return next.card.kind === "asset" && previous.card.asset === next.card.asset && sameMemberIds(previous.card.memberIds, next.card.memberIds);
	}
}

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
		case "vuln":
			return (
				<span>
					{t("漏洞")} · {card.vuln.label}
				</span>
			);
		case "asset":
			return (
				<span>
					{t("资产")} · {card.asset.label}
				</span>
			);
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
	onOpenLocalBoard(member: SentinelSwarmMember): void;
	onOpenSession(member: SentinelSwarmMember): void;
	onTalkToCoordinator(): void;
	onOpenVuln?(vulnId: string): void;
	onOpenAsset?(assetId: string): void;
}

function InspectorBody({
	card,
	posts,
	objects,
	members,
	assignments,
	artifacts,
	reviews,
	locks,
	deliveries,
	vulns,
	assets,
	onJumpToPost,
	onOpenAssignment,
	onInspectEvents,
	onOpenLocalBoard,
	onOpenSession,
	onTalkToCoordinator,
	onOpenVuln,
	onOpenAsset,
}: InspectorActions & {
	card: SwarmCanvasCard;
	posts: readonly SentinelSwarmPost[];
	objects: readonly SentinelSwarmObject[];
	members: readonly SentinelSwarmMember[];
	assignments: readonly SentinelSwarmAssignment[];
	artifacts: readonly SentinelSwarmArtifact[];
	reviews: readonly SentinelSwarmReview[];
	locks: readonly SentinelSwarmResourceLock[];
	deliveries: readonly SentinelSwarmDelivery[];
	vulns: readonly SentinelVulnSummary[];
	assets: readonly SentinelSwarmAssetOutput[];
}) {
	const stamp = (at: number): string => new Date(at).toLocaleString();
	const stampIso = (value: string | undefined): string => {
		const at = value ? Date.parse(value) : Number.NaN;
		return Number.isFinite(at) ? stamp(at) : (value ?? "—");
	};
	const memberNames = (memberIds: readonly string[]): string => {
		const names = memberIds.flatMap((id) => {
			const member = members.find((item) => item.id === id);
			return member ? [`@${member.name}`] : [];
		});
		return names.length > 0 ? names.join(" ") : "—";
	};
	const assetSummary = (asset: SentinelAssetSummary): string => `${asset.label} · ${asset.host}`;
	switch (card.kind) {
		case "member": {
			const { member } = card;
			const state = memberStateMeta(member);
			const mine = assignments.filter((item) => item.ownerMemberId === member.id && item.status !== "cancelled");
			const verified = reviews.filter((item) => item.verifierMemberId === member.id);
			const heldLocks = locks.filter((item) => item.ownerMemberId === member.id);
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
						<dd>
							{member.usage
								? `${member.usage.total.toLocaleString()}（${t("入")} ${member.usage.input.toLocaleString()} / ${t("出")} ${member.usage.output.toLocaleString()}${
										typeof member.usage.cost === "number" ? ` · $${member.usage.cost.toFixed(4)}` : ""
									}）`
								: "—"}
						</dd>
					</dl>
					{heldLocks.length > 0 && (
						<section className="swarm-inspector__section">
							<Text strong>{t("持有资源锁")}</Text>
							<div className="swarm-inspector__chips">
								{heldLocks.map((lock) => (
									<Tag key={lock.resourceKey} color="gold">
										{lock.resourceKey} · {stamp(lock.acquiredAt)}
									</Tag>
								))}
							</div>
						</section>
					)}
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
						{member.role === "executor" && <Button onClick={() => onOpenLocalBoard(member)}>{t("小黑板")}</Button>}
						{member.role !== "coordinator" && member.sessionId && <Button onClick={() => onOpenSession(member)}>{t("在对话中查看")}</Button>}
					</div>
				</div>
			);
		}
		case "post": {
			const { post } = card;
			const postDeliveries = deliveries.filter((item) => item.postId === post.id);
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
					{postDeliveries.length > 0 && (
						<section className="swarm-inspector__section">
							<Text strong>{t("通知投递状态")}</Text>
							<div className="swarm-inspector__chips">
								{postDeliveries.map((delivery) => {
									const recipient = members.find((item) => item.id === delivery.recipientMemberId);
									return (
										<Tag key={delivery.id} color={DELIVERY_STATUS_COLORS[delivery.status]}>
											@{recipient?.name ?? delivery.recipientMemberId} · {t(DELIVERY_STATUS_LABELS[delivery.status])}
										</Tag>
									);
								})}
							</div>
						</section>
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
			const object = assignment.objectId ? objects.find((item) => item.id === assignment.objectId) : undefined;
			const assignmentLocks = locks.filter((item) => item.assignmentId === assignment.id);
			return (
				<div className="swarm-inspector">
					<div className="swarm-inspector__tags">
						<Tag color={assignmentTone(assignment.status)}>{assignmentStatusLabel(assignment.status)}</Tag>
						<Tag bordered={false}>{assignmentKindLabel(assignment.kind)}</Tag>
						{assignment.requiresReview ? <Tag bordered={false}>{t("需要独立复核")}</Tag> : <Tag bordered={false}>{t("无需复核")}</Tag>}
					</div>
					<dl className="swarm-inspector__facts">
						<dt>{t("负责人")}</dt>
						<dd>@{assignment.ownerName}</dd>
						<dt>{t("验证者")}</dt>
						<dd>{assignment.verifierName ? `@${assignment.verifierName}` : "—"}</dd>
						<dt>{t("对象")}</dt>
						<dd>{object ? `${object.label}（${objectKindLabel(object.kind)}）` : "全局"}</dd>
						<dt>{t("事项类型")}</dt>
						<dd>{assignmentKindLabel(assignment.kind)}</dd>
						{assignment.sourceArtifactId && (
							<>
								<dt>{t("派生自成果")}</dt>
								<dd>{assignment.sourceArtifactId}</dd>
							</>
						)}
						{assignment.sourceReviewId && (
							<>
								<dt>{t("派生自复核")}</dt>
								<dd>{assignment.sourceReviewId}</dd>
							</>
						)}
						<dt>{t("目标")}</dt>
						<dd>{assignment.target ?? "—"}</dd>
						<dt>{t("发布于")}</dt>
						<dd>{stamp(assignment.createdAt)}</dd>
					</dl>
					{assignmentLocks.length > 0 && (
						<section className="swarm-inspector__section">
							<Text strong>{t("独占资源锁")}</Text>
							<div className="swarm-inspector__chips">
								{assignmentLocks.map((lock) => (
									<Tag key={lock.resourceKey} color="gold">
										{lock.resourceKey} · @{lock.ownerName}
									</Tag>
								))}
							</div>
						</section>
					)}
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
			const kindMeta = artifactKindMeta(artifact.kind);
			const assignment = assignments.find((item) => item.id === artifact.assignmentId);
			const object = assignment?.objectId ? objects.find((item) => item.id === assignment.objectId) : undefined;
			return (
				<div className="swarm-inspector">
					<div className="swarm-inspector__tags">
						<Tag color={artifactTone(artifact.status)}>{artifactStatusLabel(artifact.status)}</Tag>
						<Tag bordered={false} color={kindMeta.color}>
							{t(kindMeta.label)}
						</Tag>
						<Text type="secondary">{stamp(artifact.createdAt)}</Text>
					</div>
					<dl className="swarm-inspector__facts">
						<dt>{t("提交者")}</dt>
						<dd>@{artifact.authorName}</dd>
						<dt>{t("结论类型")}</dt>
						<dd>{t(kindMeta.label)}</dd>
						<dt>{t("对象")}</dt>
						<dd>{object ? `${object.label}（${objectKindLabel(object.kind)}）` : "—"}</dd>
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
		case "vuln": {
			const { vuln } = card;
			const linkedAsset = vuln.assetId ? assets.find((output) => output.asset.id === vuln.assetId) : undefined;
			return (
				<div className="swarm-inspector">
					<div className="swarm-inspector__tags">
						<Tag color={SEVERITY_COLORS[vuln.severity]}>{SENTINEL_VULN_SEVERITY_LABELS[vuln.severity]}</Tag>
						<Tag bordered={false}>{SENTINEL_VULN_STATUS_LABELS[vuln.status]}</Tag>
						{vuln.category && <Tag bordered={false}>{vuln.category}</Tag>}
						<Text type="secondary">{stampIso(vuln.createdAt)}</Text>
					</div>
					<dl className="swarm-inspector__facts">
						<dt>{t("编号")}</dt>
						<dd>{vuln.label}</dd>
						<dt>{t("标题")}</dt>
						<dd>{vuln.title}</dd>
						<dt>{t("目标")}</dt>
						<dd>{vuln.target}</dd>
						<dt>{t("CVSS")}</dt>
						<dd>{vuln.cvss.toFixed(1)}</dd>
						<dt>{t("来源")}</dt>
						<dd>{vuln.source}</dd>
						<dt>{t("归属成员")}</dt>
						<dd>{memberNames(card.memberIds)}</dd>
						<dt>{t("更新时间")}</dt>
						<dd>{stampIso(vuln.updatedAt)}</dd>
					</dl>
					{linkedAsset && (
						<section className="swarm-inspector__section">
							<Text strong>{t("关联资产")}</Text>
							<div className="swarm-inspector__chips">
								<Tag
									className={onOpenAsset ? "is-clickable" : undefined}
									onClick={onOpenAsset ? () => onOpenAsset(linkedAsset.asset.id) : undefined}
								>
									{assetSummary(linkedAsset.asset)}
								</Tag>
							</div>
						</section>
					)}
					{vuln.description && (
						<section className="swarm-inspector__section">
							<Text strong>{t("描述")}</Text>
							<SwarmMarkdown text={vuln.description} />
						</section>
					)}
					{onOpenVuln && (
						<div className="swarm-inspector__actions">
							<Button type="primary" onClick={() => onOpenVuln(vuln.id)}>
								{t("查看漏洞详情")}
							</Button>
						</div>
					)}
				</div>
			);
		}
		case "asset": {
			const { asset } = card;
			const linkedVulns = vulns.filter((vuln) => vuln.assetId === asset.id);
			return (
				<div className="swarm-inspector">
					<div className="swarm-inspector__tags">
						<Tag bordered={false}>{SENTINEL_ASSET_KIND_LABELS[asset.kind]}</Tag>
						<Tag bordered={false}>{SENTINEL_ASSET_STATE_LABELS[asset.status]}</Tag>
						{asset.lastOutcome && <Tag bordered={false}>{SENTINEL_ASSET_OUTCOME_LABELS[asset.lastOutcome]}</Tag>}
						<Text type="secondary">{stampIso(asset.firstSeenAt || asset.createdAt)}</Text>
					</div>
					<dl className="swarm-inspector__facts">
						<dt>{t("编号")}</dt>
						<dd>{asset.label}</dd>
						<dt>{t("名称")}</dt>
						<dd>{asset.name}</dd>
						<dt>{t("主机")}</dt>
						<dd>{asset.host}</dd>
						{asset.title && (
							<>
								<dt>{t("标题")}</dt>
								<dd>{asset.title}</dd>
							</>
						)}
						{asset.tags.length > 0 && (
							<>
								<dt>{t("标签")}</dt>
								<dd>{asset.tags.join("、")}</dd>
							</>
						)}
						<dt>{t("来源")}</dt>
						<dd>{asset.source}</dd>
						<dt>{t("归属成员")}</dt>
						<dd>{memberNames(card.memberIds)}</dd>
						<dt>{t("测试次数")}</dt>
						<dd>{t("{count} 次", { count: asset.testCount })}</dd>
						{asset.lastTestedAt && (
							<>
								<dt>{t("最近测试")}</dt>
								<dd>{stampIso(asset.lastTestedAt)}</dd>
							</>
						)}
					</dl>
					{linkedVulns.length > 0 && (
						<section className="swarm-inspector__section">
							<Text strong>{t("关联漏洞")}</Text>
							<div className="swarm-inspector__chips">
								{linkedVulns.map((vuln) => (
									<Tag
										key={vuln.id}
										className={onOpenVuln ? "is-clickable" : undefined}
										color={SEVERITY_COLORS[vuln.severity]}
										onClick={onOpenVuln ? () => onOpenVuln(vuln.id) : undefined}
									>
										{vuln.label} · {vuln.title}
									</Tag>
								))}
							</div>
						</section>
					)}
					{onOpenAsset && (
						<div className="swarm-inspector__actions">
							<Button type="primary" onClick={() => onOpenAsset(asset.id)}>
								{t("查看资产详情")}
							</Button>
						</div>
					)}
				</div>
			);
		}
	}
}
