/** Path display helpers for the file panel: container `/work` paths or host paths. */

export type FilePathMode = "container" | "local";

export interface FilePathCrumb {
	label: string;
	path: string;
}

function isWindowsPath(path: string): boolean {
	return /^[A-Za-z]:/.test(path) || path.startsWith("\\\\");
}

function isWindowsRoot(path: string): boolean {
	if (/^[A-Za-z]:[\\/]?$/.test(path)) return true;
	return /^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(path);
}

function trimLocal(path: string): string {
	if (path === "/" || path === "\\") return path;
	if (/^[A-Za-z]:[\\/]$/.test(path) || isWindowsRoot(path)) return path;
	return path.replace(/[\\/]+$/, "");
}

export function fileName(path: string): string {
	const trimmed = path.replace(/[\\/]+$/, "");
	return trimmed.split(/[\\/]/).pop() ?? "";
}

/** Append one entry name using the separator style of the directory. */
export function childPath(directory: string, name: string): string {
	if (directory.endsWith("/") || directory.endsWith("\\")) return `${directory}${name}`;
	const separator = isWindowsPath(directory) && directory.includes("\\") ? "\\" : "/";
	return `${directory}${separator}${name}`;
}

/** Display a project-relative /work API path at the container's real project directory. */
export function containerFileUiPath(path: string, containerRoot = "/work"): string {
	const root = containerRoot.replace(/\/+$/, "") || "/work";
	if (root === "/work") return path;
	if (path === "/work") return root;
	if (path.startsWith("/work/")) return `${root}${path.slice("/work".length)}`;
	return path;
}

/** Translate the displayed /work/<hash> path back to the project-relative API path. */
export function containerFileApiPath(path: string, containerRoot = "/work"): string {
	const root = containerRoot.replace(/\/+$/, "") || "/work";
	if (root === "/work") return path;
	if (path === root) return "/work";
	if (path.startsWith(`${root}/`)) return `/work${path.slice(root.length)}`;
	return path;
}

export function parentPath(path: string, mode: FilePathMode, containerRoot = "/work"): string {
	if (mode === "container") {
		const root = containerRoot.replace(/\/+$/, "") || "/work";
		if (path === root || !path.startsWith(`${root}/`)) return root;
		const trimmed = path.replace(/\/+$/, "");
		const index = trimmed.lastIndexOf("/");
		return index <= 0 ? root : trimmed.slice(0, index);
	}
	const trimmed = trimLocal(path);
	if (trimmed === "/" || isWindowsRoot(trimmed)) return trimmed;
	if (isWindowsPath(trimmed)) {
		const index = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
		if (index < 0) return trimmed;
		if (index === 0) return trimmed[0] ?? "/";
		if (index === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.slice(0, 3);
		return trimmed.slice(0, index);
	}
	const index = trimmed.lastIndexOf("/");
	return index <= 0 ? "/" : trimmed.slice(0, index);
}

export function atPathRoot(path: string, mode: FilePathMode, containerRoot = "/work"): boolean {
	if (mode === "container") {
		const root = containerRoot.replace(/\/+$/, "") || "/work";
		return path === root || path === "";
	}
	return parentPath(path, "local") === trimLocal(path);
}

export function filePathCrumbs(path: string, mode: FilePathMode, containerRoot = "/work"): FilePathCrumb[] {
	if (mode === "container") {
		const root = containerRoot.replace(/\/+$/, "") || "/work";
		const rootParts = root.split("/").filter(Boolean);
		const trail: FilePathCrumb[] = rootParts.map((part) => ({
			label: part,
			path: root,
		}));
		let acc = "";
		for (const part of path.split("/").filter(Boolean)) {
			acc += `/${part}`;
			if (!root.startsWith(`${acc}/`) && acc !== root) trail.push({ label: part, path: acc });
		}
		return trail;
	}
	const trimmed = trimLocal(path);
	if (trimmed === "/") return [{ label: "/", path: "/" }];
	if (isWindowsPath(trimmed)) {
		if (trimmed.startsWith("\\\\")) {
			const parts = trimmed.split(/[\\/]+/).filter(Boolean);
			if (parts.length < 2) return [{ label: trimmed, path: trimmed }];
			const root = `\\\\${parts[0]}\\${parts[1]}`;
			const trail: FilePathCrumb[] = [{ label: root, path: root }];
			let acc = root;
			for (const part of parts.slice(2)) {
				acc = `${acc}\\${part}`;
				trail.push({ label: part, path: acc });
			}
			return trail;
		}
		const separator = trimmed.includes("\\") ? "\\" : "/";
		const parts = trimmed.split(/[\\/]+/).filter(Boolean);
		if (parts.length === 0) return [{ label: "/", path: "/" }];
		const root = `${parts[0]}${separator}`;
		const trail: FilePathCrumb[] = [{ label: root, path: root }];
		let acc = root;
		for (const part of parts.slice(1)) {
			acc = acc.endsWith(separator) ? `${acc}${part}` : `${acc}${separator}${part}`;
			trail.push({ label: part, path: acc });
		}
		return trail;
	}
	const trail: FilePathCrumb[] = [{ label: "/", path: "/" }];
	let acc = "";
	for (const part of trimmed.split("/").filter(Boolean)) {
		acc += `/${part}`;
		trail.push({ label: part, path: acc });
	}
	return trail;
}
