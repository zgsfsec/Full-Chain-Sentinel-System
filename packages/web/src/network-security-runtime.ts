/** Executed exclusively inside the project's isolated Linux gateway. */
export const NETWORK_SECURITY_RUNTIME = `import contextlib, fcntl, hashlib, ipaddress, json, os, pathlib, signal, subprocess, sys, time
root = pathlib.Path('/etc/sentinel-gateway')
state = pathlib.Path('/run/sentinel-security')
chain = 'SENTINEL_SECURITY'

@contextlib.contextmanager
def policy_lock():
    state.mkdir(exist_ok=True)
    with (state / 'policy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield

def run(args, required=True):
    result = subprocess.run(args, capture_output=True, text=True, timeout=8)
    if required and result.returncode:
        raise RuntimeError('security firewall command failed: ' + ' '.join(args[:5]))
    return result

def families():
    base = pathlib.Path('/proc/sys/net/ipv6/conf')
    if not base.exists():
        return ['iptables']
    disabled = list(base.glob('*/disable_ipv6'))
    return ['iptables'] if disabled and all(p.read_text().strip() == '1' for p in disabled) else ['iptables', 'ip6tables']

def load():
    cfg = json.loads((root / 'security.json').read_text())
    if type(cfg.get('enabled')) is not bool or not isinstance(cfg.get('allow'), list):
        raise RuntimeError('invalid security configuration')
    return cfg

def digest(cfg):
    return hashlib.sha256(json.dumps(cfg, sort_keys=True).encode()).hexdigest()

def source_hash():
    return hashlib.sha256((root / 'security.py').read_bytes()).hexdigest()

def blocked_networks(cfg, version):
    defaults = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '192.0.0.0/24', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4'] if version == 4 else ['::/96', '::ffff:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', 'fc00::/7', 'fe80::/10', 'ff00::/8']
    networks = [ipaddress.ip_network(n) for n in defaults]
    for value in cfg.get('hostNetworks', []):
        n = ipaddress.ip_network(value, strict=False)
        if n.version == version and not n.is_loopback:
            networks.append(n)
    # Docker peers may use publicly numbered bridge networks as well.
    for route in json.loads(run(['ip', '-j', '-4' if version == 4 else '-6', 'route', 'show', 'scope', 'link']).stdout or '[]'):
        if route.get('dev') == 'lo' or route.get('dev', '').startswith(('tun', 'wg')):
            continue
        value = route.get('dst', '')
        if value and value != 'default':
            networks.append(ipaddress.ip_network(value, strict=False))
    return list(ipaddress.collapse_addresses(networks))

def rules(cfg, table, version):
    verdict = 'DROP' if table == 'raw' else 'REJECT'
    controller = (root / 'port').read_text().strip()
    if not controller.isdigit():
        raise RuntimeError('invalid gateway controller port')
    reply = [] if table == 'raw' else ['-m', 'conntrack', '--ctdir', 'REPLY', '--ctstate', 'ESTABLISHED']
    yield ['-p', 'tcp', '--sport', controller, '-m', 'owner', '--gid-owner', '65530'] + reply + ['-j', 'RETURN']
    # REDIRECT keeps the client's original Docker source address. Only the
    # capture listener may reply to that local address, never dial LAN peers.
    yield ['-p', 'tcp', '--sport', '18080', '-m', 'owner', '--gid-owner', '65529', '-m', 'addrtype', '--dst-type', 'LOCAL'] + reply + ['-j', 'RETURN']
    # Work containers have no SETGID/SETUID/file-capability escalation. They
    # cannot impersonate the gateway/traffic groups or change socket marks.
    yield ['-p', 'tcp', '--dport', controller, '-m', 'addrtype', '--dst-type', 'LOCAL', '-m', 'owner', '!', '--gid-owner', '65530', '-j', verdict]
    yield ['-d', '127.0.0.0/8' if version == 4 else '::1/128', '-j', 'RETURN']
    for item in cfg['allow']:
        network = ipaddress.ip_network(item['cidr'], strict=False)
        if network.version != version:
            continue
        protocol = item['protocol']
        if protocol not in ('tcp', 'udp', 'any'):
            raise RuntimeError('invalid whitelist protocol')
        ports = item['ports']
        if ports and protocol == 'any':
            raise RuntimeError('ports require tcp or udp')
        args = ['-d', str(network)]
        if protocol != 'any':
            args += ['-p', protocol]
        if ports:
            args += ['--dport', ports.replace('-', ':')]
        yield args + ['-j', 'RETURN']
    for network in blocked_networks(cfg, version):
        yield ['-d', str(network), '-j', verdict]
    yield ['-j', 'RETURN']

def emergency():
    state.mkdir(exist_ok=True)
    (state / 'failed').touch()
    # A failed ruleset never falls back to an unrestricted exit.
    for tool in families():
        if run([tool, '-w', '2', '-C', 'OUTPUT', '-m', 'comment', '--comment', 'sentinel-security-failure', '-j', 'DROP'], False).returncode:
            run([tool, '-w', '2', '-I', 'OUTPUT', '1', '-m', 'comment', '--comment', 'sentinel-security-failure', '-j', 'DROP'])

def apply():
    cfg = load()
    state.mkdir(exist_ok=True)
    # A live Python watcher retains the old functions after its mounted source
    # changes. Replace it before publishing a new ruleset it would reject.
    stamp = state / 'watch.source'
    pidfile = state / 'watch.pid'
    if pidfile.exists() and (not stamp.exists() or stamp.read_text() != source_hash()):
        try:
            pid = int(pidfile.read_text())
            args = (pathlib.Path('/proc') / str(pid) / 'cmdline').read_bytes().split(bytes([0]))
            if b'/etc/sentinel-gateway/security.py' in args and b'watch' in args:
                os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, FileNotFoundError):
            pass
        pidfile.unlink(missing_ok=True)
    snapshots = {}
    if cfg['enabled']:
        emergency()
    for tool in families():
        version = 4 if tool == 'iptables' else 6
        # raw precedes capture NFQUEUE verdicts in mangle and NAT redirection.
        for table in ('raw', 'filter'):
            prefix = [tool, '-w', '2', '-t', table]
            run(prefix + ['-N', chain], False)
            run(prefix + ['-F', chain])
            if cfg['enabled']:
                for rule in rules(cfg, table, version):
                    run(prefix + ['-A', chain] + rule)
                if run(prefix + ['-C', 'OUTPUT', '-j', chain], False).returncode:
                    run(prefix + ['-I', 'OUTPUT', '1', '-j', chain])
                snapshots[tool + ':' + table] = {'rules': list(rules(cfg, table, version)), 'installed': run(prefix + ['-S', chain]).stdout}
            else:
                while run(prefix + ['-C', 'OUTPUT', '-j', chain], False).returncode == 0:
                    run(prefix + ['-D', 'OUTPUT', '-j', chain])
        # Remove only our own emergency rule, identified by our failure marker.
        if (state / 'failed').exists():
            while run([tool, '-w', '2', '-C', 'OUTPUT', '-m', 'comment', '--comment', 'sentinel-security-failure', '-j', 'DROP'], False).returncode == 0:
                run([tool, '-w', '2', '-D', 'OUTPUT', '-m', 'comment', '--comment', 'sentinel-security-failure', '-j', 'DROP'])
    (state / 'failed').unlink(missing_ok=True)
    (state / 'rules.json').write_text(json.dumps(snapshots))
    (state / 'hash').write_text(digest(cfg))
    check()

def check():
    cfg = load()
    if len(sys.argv) > 2:
        expected = json.loads(sys.argv[2])
        if any(cfg.get(k) != expected.get(k) for k in ('enabled', 'allow')):
            raise RuntimeError('gateway security configuration is stale')
    if not cfg['enabled']:
        return
    if (state / 'failed').exists() or (state / 'hash').read_text() != digest(cfg):
        raise RuntimeError('security policy not applied')
    snapshots = json.loads((state / 'rules.json').read_text())
    for tool in families():
        version = 4 if tool == 'iptables' else 6
        for table in ('raw', 'filter'):
            prefix = [tool, '-w', '2', '-t', table]
            run(prefix + ['-C', 'OUTPUT', '-j', chain])
            expected = snapshots[tool + ':' + table]
            if expected['rules'] != list(rules(cfg, table, version)) or expected['installed'] != run(prefix + ['-S', chain]).stdout:
                raise RuntimeError('security rules changed')

try:
    if json.loads((root / 'security.json').read_text()).get('mode') == 'allowlist':
        os.execv(sys.executable, [sys.executable, str(root / 'egress.py'), *sys.argv[1:]])
    if sys.argv[1] == 'apply' and pathlib.Path('/run/sentinel-egress').exists():
        subprocess.run([sys.executable, str(root / 'egress.py'), 'cleanup'], check=True)
    if sys.argv[1] == 'watch':
        state.mkdir(exist_ok=True)
        lock = os.open(state / 'watch.lock', os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(0)
        (state / 'watch.source').write_text(source_hash())
        (state / 'watch.pid').write_text(str(os.getpid()))
        while True:
            if not pathlib.Path('/run/sentinel-gateway/switching').exists():
                with policy_lock():
                    try:
                        check()
                    except Exception:
                        emergency()
            time.sleep(2)
    else:
        if sys.argv[1] == 'status':
            for attempt in range(10):
                if (state / 'watch.pid').exists():
                    break
                time.sleep(0.1)
        with policy_lock():
            if sys.argv[1] == 'apply':
                apply()
            elif sys.argv[1] in ('check', 'status'):
                check()
                if sys.argv[1] == 'status':
                    os.kill(int((state / 'watch.pid').read_text()), 0)
            else:
                raise RuntimeError('invalid security command')
except Exception as error:
    try:
        with policy_lock():
            emergency()
    finally:
        print(str(error), file=sys.stderr)
    sys.exit(1)
`;
