/** Copy only a project's public MITM CA into its own work container's system trust store. */
import { randomUUID, X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { recordConsoleExec, runDocker } from "./docker.ts";

export function projectMitmDirectory(agentDir: string, id: string): string {
	if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error("MITM 项目 ID 无效。");
	const root = join(agentDir, "mitm", id);
	const pointer = join(root, "capture.json");
	if (!existsSync(pointer)) return join(root, "data");
	const name: unknown = JSON.parse(readFileSync(pointer, "utf8"));
	if (typeof name !== "string" || !/^data-[a-f0-9-]{36}$/.test(name)) throw new Error("MITM 数据目录索引损坏。");
	return join(root, name);
}

const INSTALL_CA = `import base64, fcntl, hashlib, os, pathlib, re, ssl, subprocess, sys, tempfile
certificate = base64.b64decode(sys.argv[1], validate=True)
target = pathlib.Path("/usr/local/share/ca-certificates/" + sys.argv[2] + ".crt")
bundle = pathlib.Path("/etc/ssl/certs/ca-certificates.crt")
fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(certificate.decode("ascii"))).digest()
def trusted():
    if not bundle.is_file():
        return False
    certificates = re.findall(b"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", bundle.read_bytes(), re.S)
    return any(hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem.decode("ascii"))).digest() == fingerprint for pem in certificates)
with open("/run/sentinel-mitm-ca.lock", "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    if target.is_file() and not target.is_symlink() and target.read_bytes() == certificate and trusted():
        needs_update = False
    else:
        needs_update = True
    if needs_update:
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temporary:
            temporary.write(certificate)
            temporary_path = temporary.name
        try:
            os.chmod(temporary_path, 0o644)
            os.replace(temporary_path, target)
            subprocess.run(["update-ca-certificates"], check=True, timeout=45)
        finally:
            if os.path.exists(temporary_path):
                os.unlink(temporary_path)
    if not trusted():
        raise RuntimeError("installed CA is missing from the system certificate bundle")
    # Same-subject roots have different keys. Verify exact bundle membership
    # above; asking OpenSSL to build a root chain can select the other root.
    subprocess.run(["openssl", "verify", "-check_ss_sig", "-CAfile", str(target), str(target)], check=True, timeout=5)
    import shutil
    if shutil.which("keytool"):
        current = subprocess.run(["keytool", "-list", "-cacerts", "-storepass", "changeit", "-alias", sys.argv[2], "-rfc"], capture_output=True, timeout=10)
        if certificate.strip() not in current.stdout:
            subprocess.run(["keytool", "-delete", "-cacerts", "-storepass", "changeit", "-alias", sys.argv[2]], capture_output=True, timeout=10)
            subprocess.run(["keytool", "-importcert", "-noprompt", "-cacerts", "-storepass", "changeit", "-alias", sys.argv[2], "-file", str(target)], check=True, capture_output=True, timeout=15)
    if shutil.which("certutil"):
        nss = pathlib.Path("/root/.pki/nssdb")
        nss.mkdir(parents=True, exist_ok=True)
        if not (nss / "cert9.db").exists():
            subprocess.run(["certutil", "-N", "--empty-password", "-d", "sql:" + str(nss)], check=True, timeout=10)
        subprocess.run(["certutil", "-A", "-d", "sql:" + str(nss), "-n", sys.argv[2], "-t", "C,,", "-i", str(target)], check=True, timeout=10)
`;

/** Missing or stopped work containers are left alone; their next start installs the CA. */
export async function installProjectMitmCa(
	agentDir: string,
	project: { id: string; container?: string },
	docker: typeof runDocker = runDocker,
): Promise<void> {
	if (!project.container) return;
	const path = join(projectMitmDirectory(agentDir, project.id), "ca", "ca.crt");
	if (!existsSync(path)) return;
	await installProjectCa(project, path, "sentinel-mitm-center", docker);
}

export async function installProjectCa(
	project: { id: string; container?: string },
	path: string,
	name: "sentinel-mitm-center" | "sentinel-traffic",
	docker: typeof runDocker = runDocker,
): Promise<void> {
	if (!project.container) return;
	const certificate = new X509Certificate(readFileSync(path));
	if (!certificate.ca) throw new Error("MITM 中心的证书不是有效的 CA 证书。");
	const state = await docker(["inspect", "--format", "{{.State.Running}}", project.container], { timeoutMs: 15000 });
	if (state.code !== 0) {
		if (/no such (object|container)/i.test(state.stderr)) return;
		throw new Error(`无法检查工作容器证书状态：${state.stderr.trim().slice(-1000)}`);
	}
	if (state.stdout.trim() !== "true") return;
	const execId = randomUUID();
	recordConsoleExec({
		type: "start",
		container: project.container,
		kind: "exec",
		id: execId,
		command: "python3 update-ca-certificates openssl keytool certutil",
	});
	const result = await docker(
		[
			"exec",
			"--user",
			"0",
			"-e",
			`SENTINEL_EXEC_ID=${execId}`,
			project.container,
			"python3",
			"-c",
			INSTALL_CA,
			Buffer.from(certificate.toString()).toString("base64"),
			name,
		],
		{ timeoutMs: 60000 },
	);
	recordConsoleExec({ type: "end", container: project.container, id: execId, endedAt: Date.now() });
	if (result.code !== 0)
		throw new Error(`MITM CA 自动安装失败：${(result.stderr || result.stdout).trim().slice(-1500)}`);
}
