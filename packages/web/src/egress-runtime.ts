/** Runs inside the gateway; packets from raw sockets cross PREROUTING too. */
export const EGRESS_RUNTIME = String.raw`import contextlib, datetime, fcntl, hashlib, ipaddress, json, os, pathlib, signal, socket, socketserver, struct, subprocess, sys, threading, time
import dns.message, dns.query, dns.rcode, dns.rdatatype, dns.resolver
root = pathlib.Path('/etc/sentinel-gateway')
state = pathlib.Path('/run/sentinel-egress')
names = ['SE_ORIGIN', 'SE_EXIT', 'SE_DNS', 'SE_INPUT', 'SE_FORWARD']
metadata = ['169.254.0.0/16', '100.100.100.200/32', '168.63.129.16/32', 'fd00:ec2::254/128', 'fe80::/10']
private = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7']

@contextlib.contextmanager
def lock():
    state.mkdir(exist_ok=True)
    with (state / 'lock').open('a') as file:
        fcntl.flock(file, fcntl.LOCK_EX)
        yield

def run(args, required=True):
    reply = subprocess.run(args, capture_output=True, text=True, timeout=10)
    if required and reply.returncode:
        raise RuntimeError('egress firewall failed: ' + ' '.join(args[:6]))
    return reply

def families():
    base = pathlib.Path('/proc/sys/net/ipv6/conf')
    if not base.exists():
        return [4]
    disabled = list(base.glob('*/disable_ipv6'))
    return [4] if disabled and all(p.read_text().strip() == '1' for p in disabled) else [4, 6]

def tool(version):
    return 'iptables' if version == 4 else 'ip6tables'

def load():
    cfg = json.loads((root / 'security.json').read_text())
    if cfg.get('mode') != 'allowlist' or type(cfg.get('enabled')) is not bool:
        raise RuntimeError('invalid egress policy')
    return cfg

def digest(cfg):
    return hashlib.sha256(json.dumps(cfg, sort_keys=True).encode()).hexdigest()

def source_hash():
    return hashlib.sha256((root / 'egress.py').read_bytes()).hexdigest()

def service_pid(name, mode):
    pid = int((state / name).read_text())
    args = (pathlib.Path('/proc') / str(pid) / 'cmdline').read_bytes().split(bytes([0]))
    if b'/etc/sentinel-gateway/egress.py' not in args or mode not in args:
        raise RuntimeError('egress service is not running')
    os.kill(pid, 0)
    return pid

def cleanup():
    for name, mode in [('watch.pid', b'watch'), ('dns.pid', b'dns')]:
        path = state / name
        if not path.exists():
            continue
        try:
            pid = int(path.read_text())
            args = (pathlib.Path('/proc') / str(pid) / 'cmdline').read_bytes().split(bytes([0]))
            if b'/etc/sentinel-gateway/egress.py' in args and mode in args:
                os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, FileNotFoundError):
            pass
        path.unlink(missing_ok=True)
    for version in families():
        for table in ('raw', 'filter'):
            prefix = [tool(version), '-w', '2', '-t', table]
            for parent, match, target in hooks(table):
                while run(prefix + ['-C', parent] + match + ['-j', target], False).returncode == 0:
                    run(prefix + ['-D', parent] + match + ['-j', target])
        for parent, match in [('PREROUTING', ['-i', 's-worker']), ('OUTPUT', [])]:
            prefix = [tool(version), '-w', '2', '-t', 'raw']
            rule = match + ['-m', 'comment', '--comment', 'sentinel-egress-failure', '-j', 'DROP']
            while run(prefix + ['-C', parent] + rule, False).returncode == 0:
                run(prefix + ['-D', parent] + rule)
    run(['ip', 'link', 'del', 's-worker'], False)

def network(value):
    try:
        return ipaddress.ip_network(value, strict=False)
    except ValueError:
        return None

def matches(pattern, name):
    name = name.lower().rstrip('.')
    pattern = pattern.lower().rstrip('.')
    if pattern.startswith('*.'):
        base = pattern[2:]
        return name == base or name.endswith('.' + base)
    return name == pattern

def cache(cfg):
    path = state / 'dns.json'
    data = json.loads(path.read_text()) if path.exists() else {}
    return data.get('records', []) if data.get('policy') == digest(cfg) else []

def allowed_args(item, address):
    args = ['-d', str(address)]
    if item['protocol'] != 'any':
        args += ['-p', item['protocol']]
    if item['ports']:
        args += ['--dport', item['ports'].replace('-', ':')]
    return args

def policy_rules(cfg, version, records):
    if not cfg['enabled']:
        return [['-j', 'ACCEPT']]
    rules = []
    for item in cfg['allow']:
        address = network(item['cidr'])
        if address and address.version == version:
            rules.append(allowed_args(item, address) + ['-j', 'ACCEPT'])
    # Metadata never inherits a broad private-group or DNS allowance.
    for value in metadata:
        address = network(value)
        if address.version == version:
            rules.append(['-d', str(address), '-j', 'DROP'])
    if cfg.get('allowPrivate'):
        for value in private + cfg.get('hostNetworks', []) + local_networks(version):
            address = network(value)
            if address and address.version == version and not address.is_loopback:
                rules.append(['-d', str(address), '-j', 'ACCEPT'])
    rules.append(['-j', 'SE_DNS'])
    rules.append(['-j', 'DROP'])
    return rules

def local_networks(version):
    routes = json.loads(run(['ip', '-j', '-' + str(version), 'route', 'show', 'scope', 'link']).stdout or '[]')
    return [r['dst'] for r in routes if r.get('dst') not in (None, 'default') and r.get('dev') not in ('lo', 's-worker') and not r.get('dev', '').startswith(('tun', 'wg'))]

def expected(cfg, version, table, records):
    gateway = '10.254.254.1/32' if version == 4 else 'fdfe:5e17::1/128'
    worker = '10.254.254.2/32' if version == 4 else 'fdfe:5e17::2/128'
    policy = policy_rules(cfg, version, records)
    chains = {name: [] for name in names}
    chains['SE_ORIGIN'] = [
        ['!', '-s', worker, '-j', 'DROP'],
        *[['-d', gateway, '-p', p, '--dport', '53', '-j', 'ACCEPT'] for p in ('tcp', 'udp')],
        *policy,
    ]
    chains['SE_EXIT'] = [
        ['-m', 'owner', '--gid-owner', '65530', '-j', 'RETURN'],
        ['-o', 'lo', '-j', 'RETURN'],
        *([['-p', 'ipv6-icmp', '--icmpv6-type', kind, '-m', 'hl', '--hl-eq', '255', '-j', 'RETURN'] for kind in ('135', '136')] if version == 6 else []),
        ['-d', worker, '-m', 'conntrack', '--ctdir', 'REPLY', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'RETURN'] if table == 'filter' else ['-d', worker, '-j', 'RETURN'],
        *policy,
    ]
    for record in records:
        address = network(record['ip'])
        if address.version != version:
            continue
        item = cfg['allow'][record['rule']]
        stop = datetime.datetime.fromtimestamp(record['until'], datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
        chains['SE_DNS'].append(allowed_args(item, address) + ['-m', 'time', '--datestop', stop, '-j', 'ACCEPT'])
    chains['SE_INPUT'] = [*([['-p', 'ipv6-icmp', '--icmpv6-type', '135', '-j', 'ACCEPT'], ['-p', 'ipv6-icmp', '--icmpv6-type', '136', '-j', 'ACCEPT']] if version == 6 else []),
        *[['-p', p, '--dport', '1053', '-j', 'ACCEPT'] for p in ('tcp', 'udp')], ['-j', 'DROP']]
    chains['SE_FORWARD'] = policy
    return chains

def hooks(table):
    if table == 'raw':
        return [('PREROUTING', ['-i', 's-worker'], 'SE_ORIGIN'), ('OUTPUT', [], 'SE_EXIT')]
    return [('INPUT', ['-i', 's-worker'], 'SE_INPUT'), ('FORWARD', ['-i', 's-worker'], 'SE_FORWARD'), ('OUTPUT', [], 'SE_EXIT')]

def emergency():
    state.mkdir(exist_ok=True)
    (state / 'failed').touch()
    for version in families():
        for parent, match in [('PREROUTING', ['-i', 's-worker']), ('OUTPUT', [])]:
            args = [tool(version), '-w', '2', '-t', 'raw']
            rule = match + ['-m', 'comment', '--comment', 'sentinel-egress-failure', '-j', 'DROP']
            if run(args + ['-C', parent] + rule, False).returncode:
                run(args + ['-I', parent, '1'] + rule)

def install(cfg, records):
    snapshots = {}
    for version in families():
        for table in ('raw', 'filter'):
            prefix = [tool(version), '-w', '2', '-t', table]
            chains = expected(cfg, version, table, records)
            lines = ['*' + table] + [':' + name + ' - [0:0]' for name in names]
            for name, rules in chains.items():
                lines.append('-F ' + name)
                lines += ['-A ' + name + ' ' + ' '.join(rule) for rule in rules]
            lines.append('COMMIT')
            reply = subprocess.run([tool(version) + '-restore', '-w', '2', '--noflush'], input='\n'.join(lines) + '\n', capture_output=True, text=True, timeout=15)
            if reply.returncode:
                raise RuntimeError('egress restore failed: ' + reply.stderr[:500])
            for parent, match, target in hooks(table):
                if run(prefix + ['-C', parent] + match + ['-j', target], False).returncode:
                    run(prefix + ['-I', parent, '1'] + match + ['-j', target])
            snapshots[str(version) + table] = {name: run(prefix + ['-S', name]).stdout for name in names}
        prefix = [tool(version), '-w', '2', '-t', 'nat']
        for protocol in ('tcp', 'udp'):
            rule = ['-i', 's-worker', '-d', '10.254.254.1/32' if version == 4 else 'fdfe:5e17::1/128', '-p', protocol, '--dport', '53', '-j', 'REDIRECT', '--to-ports', '1053']
            if run(prefix + ['-C', 'PREROUTING'] + rule, False).returncode:
                run(prefix + ['-I', 'PREROUTING', '1'] + rule)
        rule = ['-s', '10.254.254.2/32' if version == 4 else 'fdfe:5e17::2/128', '!', '-o', 's-worker', '-j', 'MASQUERADE']
        if run(prefix + ['-C', 'POSTROUTING'] + rule, False).returncode:
            run(prefix + ['-A', 'POSTROUTING'] + rule)
        # Return packets stay usable even when Docker's FORWARD policy is DROP.
        rule = ['-o', 's-worker', '-m', 'conntrack', '--ctdir', 'REPLY', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT']
        prefix = [tool(version), '-w', '2']
        if run(prefix + ['-C', 'FORWARD'] + rule, False).returncode:
            run(prefix + ['-I', 'FORWARD', '1'] + rule)
    (state / 'snapshots.json').write_text(json.dumps(snapshots))
    (state / 'policy').write_text(digest(cfg))

def check():
    cfg = load()
    if len(sys.argv) > 2 and any(cfg.get(k) != json.loads(sys.argv[2]).get(k) for k in ('enabled', 'allow', 'mode', 'allowPrivate', 'agentAdditions')):
        raise RuntimeError('egress policy is stale')
    if (state / 'failed').exists() or (state / 'policy').read_text() != digest(cfg):
        raise RuntimeError('egress policy not applied')
    snapshots = json.loads((state / 'snapshots.json').read_text())
    for version in families():
        for table in ('raw', 'filter'):
            prefix = [tool(version), '-w', '2', '-t', table]
            for parent, match, target in hooks(table):
                run(prefix + ['-C', parent] + match + ['-j', target])
                if table == 'raw':
                    installed = [line for line in run(prefix + ['-S', parent]).stdout.splitlines() if line.startswith('-A ')]
                    if not installed or installed[0] != ' '.join(['-A', parent] + match + ['-j', target]):
                        raise RuntimeError('egress hook is bypassed')
            for name, installed in snapshots[str(version) + table].items():
                if installed != run(prefix + ['-S', name]).stdout:
                    raise RuntimeError('egress rules changed')
    service_pid('dns.pid', b'dns')
    if (state / 'dns.source').read_text() != source_hash():
        raise RuntimeError('egress DNS is stale')

def apply():
    cfg = load()
    emergency()
    # A legacy watcher must not reapply the old private-network policy.
    legacy = pathlib.Path('/run/sentinel-security/watch.pid')
    if legacy.exists():
        try:
            pid = int(legacy.read_text())
            args = (pathlib.Path('/proc') / str(pid) / 'cmdline').read_bytes().split(bytes([0]))
            if b'/etc/sentinel-gateway/security.py' in args:
                os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, FileNotFoundError):
            pass
        legacy.unlink(missing_ok=True)
    for version in families():
        for table in ('raw', 'filter'):
            prefix = [tool(version), '-w', '2', '-t', table]
            while run(prefix + ['-C', 'OUTPUT', '-j', 'SENTINEL_SECURITY'], False).returncode == 0:
                run(prefix + ['-D', 'OUTPUT', '-j', 'SENTINEL_SECURITY'])
        prefix = [tool(version), '-w', '2']
        rule = ['-m', 'comment', '--comment', 'sentinel-security-failure', '-j', 'DROP']
        while run(prefix + ['-C', 'OUTPUT'] + rule, False).returncode == 0:
            run(prefix + ['-D', 'OUTPUT'] + rule)
    if run(['ip', 'link', 'show', 's-worker'], False).returncode == 0:
        run(['ip', 'route', 'replace', '10.254.254.0/30', 'dev', 's-worker'])
        if 6 in families():
            run(['ip', '-6', 'route', 'replace', 'fdfe:5e17::/126', 'dev', 's-worker'])
    install(cfg, cache(cfg))
    pidfile = state / 'dns.pid'
    if pidfile.exists():
        try:
            pid = int(pidfile.read_text())
            args = (pathlib.Path('/proc') / str(pid) / 'cmdline').read_bytes().split(bytes([0]))
            if b'/etc/sentinel-gateway/egress.py' in args and b'dns' in args:
                os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, FileNotFoundError):
            pass
        pidfile.unlink(missing_ok=True)
    subprocess.Popen([sys.executable, str(root / 'egress.py'), 'dns'], start_new_session=True)
    for _ in range(50):
        if pidfile.exists() and (state / 'dns.source').read_text() == source_hash():
            service_pid('dns.pid', b'dns')
            break
        time.sleep(0.1)
    else:
        raise RuntimeError('egress DNS did not start')
    for version in families():
        for parent, match in [('PREROUTING', ['-i', 's-worker']), ('OUTPUT', [])]:
            prefix = [tool(version), '-w', '2', '-t', 'raw']
            rule = match + ['-m', 'comment', '--comment', 'sentinel-egress-failure', '-j', 'DROP']
            while run(prefix + ['-C', parent] + rule, False).returncode == 0:
                run(prefix + ['-D', parent] + rule)
    (state / 'failed').unlink(missing_ok=True)

def dns_reply(data):
    query = dns.message.from_wire(data)
    answer = dns.message.make_response(query)
    answer.set_rcode(dns.rcode.REFUSED)
    if len(query.question) != 1 or query.question[0].rdclass != 1:
        return answer.to_wire()
    name = str(query.question[0].name).lower().rstrip('.')
    cfg = load()
    matched = [i for i, rule in enumerate(cfg['allow']) if not network(rule['cidr']) and matches(rule['cidr'], name)]
    if cfg['enabled'] and not matched:
        return answer.to_wire()
    resolver = dns.resolver.Resolver()
    for upstream in resolver.nameservers:
        try:
            reply = dns.query.udp(query, upstream, timeout=4)
            if reply.flags & 512:
                reply = dns.query.tcp(query, upstream, timeout=4)
            break
        except Exception:
            reply = None
    if reply is None:
        answer.set_rcode(dns.rcode.SERVFAIL)
        return answer.to_wire()
    for rrset in reply.answer:
        rrset.ttl = min(rrset.ttl, 86400)
    # Accept only A/AAAA reachable through the queried name's CNAME chain.
    reachable, ttl = {query.question[0].name}, 86400
    for _ in range(16):
        old = set(reachable)
        for rrset in reply.answer:
            if rrset.name in reachable and rrset.rdtype == dns.rdatatype.CNAME:
                reachable.update(r.target for r in rrset)
                ttl = min(ttl, rrset.ttl)
        if old == reachable:
            break
    grants = []
    for rrset in reply.answer:
        if rrset.name in reachable and rrset.rdtype in (dns.rdatatype.A, dns.rdatatype.AAAA):
            for record in rrset:
                grants.append((str(ipaddress.ip_address(record.address)), max(1, min(ttl, rrset.ttl))))
    with lock():
        # A rule removed while DNS was in flight cannot be granted afterwards.
        if digest(load()) != digest(cfg):
            return answer.to_wire()
        records = [r for r in cache(cfg) if r['until'] > time.time()]
        for index in matched:
            for address, ttl in grants:
                records = [r for r in records if (r['rule'], r['ip']) != (index, address)]
                records.append({'rule': index, 'ip': address, 'until': int(time.time()) + ttl})
        if len(records) > 4096:
            return answer.to_wire()
        try:
            install(cfg, records)
            (state / 'dns.json').write_text(json.dumps({'policy': digest(cfg), 'records': records}))
        except Exception:
            emergency()
            raise
    return reply.to_wire()

def serve_dns():
    class UDP(socketserver.BaseRequestHandler):
        def handle(self):
            try:
                self.request[1].sendto(dns_reply(self.request[0]), self.client_address)
            except Exception:
                pass
    class TCP(socketserver.BaseRequestHandler):
        def handle(self):
            self.request.settimeout(5)
            def read(size):
                data = b''
                while len(data) < size:
                    part = self.request.recv(size - len(data))
                    if not part:
                        raise EOFError()
                    data += part
                return data
            try:
                size = struct.unpack('!H', read(2))[0]
                reply = dns_reply(read(size))
                self.request.sendall(struct.pack('!H', len(reply)) + reply)
            except Exception:
                pass
    class UDPServer(socketserver.ThreadingUDPServer):
        allow_reuse_address = True
        daemon_threads = True
    class TCPServer(socketserver.ThreadingTCPServer):
        allow_reuse_address = True
        daemon_threads = True
    servers = [UDPServer(('0.0.0.0', 1053), UDP), TCPServer(('0.0.0.0', 1053), TCP)]
    if 6 in families():
        class UDP6(UDPServer):
            address_family = socket.AF_INET6
            def server_bind(self):
                self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                super().server_bind()
        class TCP6(TCPServer):
            address_family = socket.AF_INET6
            def server_bind(self):
                self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                super().server_bind()
        servers += [UDP6(('::', 1053), UDP), TCP6(('::', 1053), TCP)]
    for server in servers:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    (state / 'dns.source').write_text(source_hash())
    (state / 'dns.pid').write_text(str(os.getpid()))
    while True:
        time.sleep(1)

try:
    state.mkdir(exist_ok=True)
    if sys.argv[1] == 'cleanup':
        with lock():
            cleanup()
    elif sys.argv[1] == 'dns':
        serve_dns()
    elif sys.argv[1] == 'watch':
        guard = (state / 'watch.lock').open('a')
        try:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(0)
        (state / 'watch.pid').write_text(str(os.getpid()))
        loaded_source = source_hash()
        while True:
            if source_hash() != loaded_source:
                os.execv(sys.executable, [sys.executable, str(root / 'egress.py'), 'watch'])
            if not pathlib.Path('/run/sentinel-gateway/switching').exists():
                with lock():
                    try:
                        check()
                    except Exception:
                        emergency()
            time.sleep(2)
    else:
        if sys.argv[1] == 'status':
            for _ in range(30):
                if (state / 'dns.pid').exists() and (state / 'watch.pid').exists():
                    break
                time.sleep(0.1)
        with lock():
            if sys.argv[1] == 'apply':
                apply()
            elif sys.argv[1] in ('check', 'status'):
                check()
                if sys.argv[1] == 'status':
                    service_pid('watch.pid', b'watch')
            else:
                raise RuntimeError('invalid egress command')
except Exception as error:
    with lock():
        emergency()
    print(str(error), file=sys.stderr)
    sys.exit(1)
`;
