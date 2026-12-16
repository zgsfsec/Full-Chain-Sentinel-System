/**
 * 容器 hosts：控制台为每个执行器环境维护的一段 `/etc/hosts` 记录。
 *
 * Docker 每次启动容器都会重写 `/etc/hosts`，容器里手工加的行下一次启动就没了，
 * 所以这里把操作员要的记录按环境（执行器 ID，旧项目是其项目 ID）存在宿主机上，
 * 容器起来之后再写回去。写的时候只动控制台自己那一段（两条标记行之间），文件里
 * 其它内容原样保留。
 *
 * 写文件用「先写临时文件、再 `cat` 回原路径」而不是 `sed -i`：容器里的
 * `/etc/hosts` 是绑定挂载的单个文件，`sed -i` 要靠改名替换，在挂载点上会失败。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname } from "node:path";
import { execInContainer } from "./docker.ts";
import { t } from "./i18n.ts";
import { isNetworkHost } from "./network-tools.ts";
import type { ContainerHostEntry } from "./network-tools-types.ts";

/** The two lines that fence the block this module owns. */
export const HOSTS_BLOCK_START = "# >>> sentinel-network-tools >>>";
export const HOSTS_BLOCK_END = "# <<< sentinel-network-tools <<<";

/** More than this is a mistake, not a configuration. */
const MAX_ENTRIES = 200;

type ContainerExec = (
	container: string,
	script: string,
	args: string[],
	options: { timeoutMs?: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

const defaultExec: ContainerExec = (container, script, args, options) =>
	execInContainer(container, script, args, options);

interface HostsFile {
	projects: Record<string, ContainerHostEntry[]>;
}

function hostsPath(agentDir: string): string {
	return `${agentDir}/container-hosts.json`;
}

function readFile(agentDir: string): HostsFile {
	const path = hostsPath(agentDir);
	if (!existsSync(path)) return { projects: {} };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as HostsFile;
		if (!parsed || typeof parsed !== "object" || typeof parsed.projects !== "object" || parsed.projects === null) {
			return { projects: {} };
		}
		return { projects: parsed.projects };
	} catch {
		// A corrupt file must not stop the page: the entries are a convenience, and the
		// container's own file is still readable.
		return { projects: {} };
	}
}

/** The entries saved for one project; an unknown project has none. */
export function readProjectHostEntries(agentDir: string, projectId: string): ContainerHostEntry[] {
	const saved = readFile(agentDir).projects[projectId];
	if (!Array.isArray(saved)) return [];
	return saved.flatMap((entry) => {
		const parsed = parseHostEntry(entry);
		return parsed ? [parsed] : [];
	});
}

/** Replace one project's entries. An empty list removes the block from the container. */
export function saveProjectHostEntries(agentDir: string, projectId: string, entries: ContainerHostEntry[]): void {
	const file = readFile(agentDir);
	if (entries.length === 0) delete file.projects[projectId];
	else file.projects[projectId] = entries;
	const path = hostsPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(file, null, "\t")}\n`, { mode: 0o600 });
}

/** Forget one environment's entries when its executor or legacy project is removed. */
export function deleteProjectHostEntries(agentDir: string, projectId: string): void {
	const file = readFile(agentDir);
	if (!(projectId in file.projects)) return;
	delete file.projects[projectId];
	const path = hostsPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(file, null, "\t")}\n`, { mode: 0o600 });
}

function parseHostEntry(value: unknown): ContainerHostEntry | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const { ip, host } = value as Record<string, unknown>;
	if (typeof ip !== "string" || typeof host !== "string") return null;
	const address = ip.trim();
	// Host names are case-insensitive, so lowercasing keeps two spellings of one name
	// from becoming two identical lines.
	const name = host.trim().toLowerCase();
	if (isIP(address) === 0 || !isNetworkHost(name)) return null;
	return { ip: address, host: name };
}

/** Read what the page sent: a list of `{ip, host}`, each refused with a reason. */
export function parseHostEntries(value: unknown): { entries: ContainerHostEntry[] } | { error: string } {
	if (!Array.isArray(value)) return { error: t("hosts 记录必须是数组") };
	if (value.length > MAX_ENTRIES) return { error: t("hosts 记录最多 {count} 条", { count: MAX_ENTRIES }) };
	const entries: ContainerHostEntry[] = [];
	const seen = new Set<string>();
	for (const [index, item] of value.entries()) {
		const entry = parseHostEntry(item);
		if (!entry) {
			return { error: t("第 {line} 条 hosts 记录不合格：地址必须是 IP，主机名不能含空格", { line: index + 1 }) };
		}
		// The same name twice would make the container's resolver pick whichever line
		// comes first, which is not something the operator can see from the page.
		if (seen.has(entry.host)) return { error: t("主机名重复：{host}", { host: entry.host }) };
		seen.add(entry.host);
		entries.push(entry);
	}
	return { entries };
}

/** The block body: one `地址 主机名` line per entry, fences included. */
export function renderHostsBlock(entries: ContainerHostEntry[]): string[] {
	if (entries.length === 0) return [];
	return [HOSTS_BLOCK_START, ...entries.map((entry) => `${entry.ip} ${entry.host}`), HOSTS_BLOCK_END];
}

/** The markers as awk patterns. Neither has a metacharacter today; escaping keeps it that way. */
const AWK_BLOCK_START = HOSTS_BLOCK_START.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const AWK_BLOCK_END = HOSTS_BLOCK_END.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * Rewrite the file with the managed block replaced by the arguments, which arrive
 * as `$1`, `$2`, … and are printed one per line. With no arguments the block is
 * only removed.
 */
/**
 * The script that rewrites the file. Exported so a test can run it against a
 * temporary file and check what it really does, instead of only reading it.
 */
export const HOSTS_APPLY_SCRIPT = `tmp=$(mktemp) || exit 1
awk 'BEGIN{skip=0} /^${AWK_BLOCK_START}$/{skip=1;next} /^${AWK_BLOCK_END}$/{skip=0;next} skip==0{print}' /etc/hosts > "$tmp" || exit 1
if [ "$#" -gt 0 ]; then
	for line in "$@"; do printf '%s\\n' "$line" >> "$tmp" || exit 1; done
fi
cat "$tmp" > /etc/hosts || exit 1
rm -f "$tmp"
`;

/**
 * Write this project's saved entries into its container.
 *
 * Called every time the container comes up: Docker rewrites `/etc/hosts` on start,
 * so entries written once are gone after a restart unless they are written again.
 * An empty list is applied too, which removes a block left over from an earlier
 * configuration.
 */
export async function applyProjectContainerHosts(
	agentDir: string,
	project: { id: string; container: string },
	options: { exec?: ContainerExec } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
	return applyContainerHosts(project.container, readProjectHostEntries(agentDir, project.id), options);
}

/** The container's whole `/etc/hosts`, fences and all. */
export async function readContainerHosts(
	container: string,
	options: { exec?: ContainerExec } = {},
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
	const exec = options.exec ?? defaultExec;
	const result = await exec(container, "cat /etc/hosts", [], { timeoutMs: 15_000 });
	if (result.code !== 0) {
		return { ok: false, error: result.stderr.trim() || t("读取容器里的 /etc/hosts 失败") };
	}
	return { ok: true, content: result.stdout };
}

/**
 * Write `entries` into the container's `/etc/hosts`, replacing the block this
 * module owns and leaving every other line alone.
 */
export async function applyContainerHosts(
	container: string,
	entries: ContainerHostEntry[],
	options: { exec?: ContainerExec } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
	const exec = options.exec ?? defaultExec;
	const result = await exec(container, HOSTS_APPLY_SCRIPT, renderHostsBlock(entries), { timeoutMs: 20_000 });
	if (result.code !== 0) {
		return { ok: false, error: result.stderr.trim() || t("写入容器里的 /etc/hosts 失败") };
	}
	return { ok: true };
}
