//go:build linux

package traffic

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/unix"
)

func originalDestination(conn net.Conn) (string, error) {
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		return "", errors.New("traffic listener requires TCP")
	}
	raw, err := tcp.SyscallConn()
	if err != nil {
		return "", err
	}
	var address string
	var result error
	err = raw.Control(func(fd uintptr) {
		var buffer [128]byte
		length := uint32(len(buffer))
		level := uintptr(unix.SOL_IP)
		if local, ok := tcp.LocalAddr().(*net.TCPAddr); ok && local.IP.To4() == nil {
			level = unix.SOL_IPV6
		}
		_, _, errno := unix.Syscall6(unix.SYS_GETSOCKOPT, fd, level, 80, uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(&length)), 0)
		if errno != 0 {
			result = errno
			return
		}
		port := binary.BigEndian.Uint16(buffer[2:4])
		family := binary.NativeEndian.Uint16(buffer[:2])
		ip := net.IP(buffer[4:8])
		if family == unix.AF_INET6 {
			ip = net.IP(buffer[8:24])
		}
		address = net.JoinHostPort(ip.String(), strconv.Itoa(int(port)))
	})
	if err != nil {
		return "", err
	}
	return address, result
}

func firewall(program string, args ...string) error {
	output, err := exec.Command(program, append([]string{"-w", "2"}, args...)...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("traffic firewall %s: %w: %s", program, err, strings.TrimSpace(string(output)))
	}
	return nil
}

func (s *Server) rules(enabled bool) error {
	_, port, err := net.SplitHostPort(s.listen)
	if err != nil {
		return err
	}
	for _, program := range []string{"iptables", "ip6tables"} {
		if program == "ip6tables" {
			settings, _ := filepath.Glob("/proc/sys/net/ipv6/conf/*/disable_ipv6")
			disabled := len(settings) > 0
			for _, setting := range settings {
				value, err := os.ReadFile(setting)
				if err != nil || strings.TrimSpace(string(value)) != "1" {
					disabled = false
				}
			}
			if _, err := os.Stat("/proc/sys/net/ipv6"); os.IsNotExist(err) || disabled {
				continue
			}
		}
		if !enabled {
			_ = firewall(program, "-t", "nat", "-D", "OUTPUT", "-j", "SENTINEL_TRAFFIC")
			_ = firewall(program, "-t", "nat", "-F", "SENTINEL_TRAFFIC")
			_ = firewall(program, "-t", "mangle", "-D", "OUTPUT", "-j", "SENTINEL_FLOW_OUT")
			_ = firewall(program, "-t", "mangle", "-D", "INPUT", "-j", "SENTINEL_FLOW_IN")
			_ = firewall(program, "-t", "mangle", "-D", "OUTPUT", "-j", "SENTINEL_CONNECT")
			continue
		}
		// A completed chain is installed before being attached. Never flush a
		// live chain on the one-second watchdog path.
		if firewall(program, "-t", "nat", "-C", "OUTPUT", "-j", "SENTINEL_TRAFFIC") == nil {
			continue
		}
		_ = firewall(program, "-t", "nat", "-N", "SENTINEL_TRAFFIC")
		if err := firewall(program, "-t", "nat", "-F", "SENTINEL_TRAFFIC"); err != nil {
			return err
		}
		if err := firewall(program, "-t", "nat", "-A", "SENTINEL_TRAFFIC", "-m", "mark", "--mark", strconv.Itoa(bypassMark), "-j", "RETURN"); err != nil {
			return err
		}
		for _, group := range []int{CaptureGroup, GatewayGroup} {
			if err := firewall(program, "-t", "nat", "-A", "SENTINEL_TRAFFIC", "-m", "owner", "--gid-owner", strconv.Itoa(group), "-j", "RETURN"); err != nil {
				return err
			}
		}
		if err := firewall(program, "-t", "nat", "-A", "SENTINEL_TRAFFIC", "-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"); err != nil {
			return err
		}
		if err := firewall(program, "-t", "nat", "-A", "SENTINEL_TRAFFIC", "-p", "tcp", "-m", "mark", "--mark", strconv.Itoa(captureMark), "-j", "REDIRECT", "--to-ports", port); err != nil {
			return err
		}
		_ = firewall(program, "-t", "mangle", "-N", "SENTINEL_CONNECT")
		_ = firewall(program, "-t", "mangle", "-F", "SENTINEL_CONNECT")
		for _, group := range []int{CaptureGroup, GatewayGroup} {
			if err := firewall(program, "-t", "mangle", "-A", "SENTINEL_CONNECT", "-m", "owner", "--gid-owner", strconv.Itoa(group), "-j", "RETURN"); err != nil {
				return err
			}
		}
		if err := firewall(program, "-t", "mangle", "-A", "SENTINEL_CONNECT", "-m", "addrtype", "--dst-type", "LOCAL", "-j", "RETURN"); err != nil {
			return err
		}
		if err := firewall(program, "-t", "mangle", "-A", "SENTINEL_CONNECT", "-p", "tcp", "--syn", "-m", "owner", "--socket-exists", "-j", "NFQUEUE", "--queue-num", strconv.Itoa(verifyQueue), "--queue-bypass"); err != nil {
			return err
		}
		if firewall(program, "-t", "mangle", "-C", "OUTPUT", "-j", "SENTINEL_CONNECT") != nil {
			if err := firewall(program, "-t", "mangle", "-I", "OUTPUT", "1", "-j", "SENTINEL_CONNECT"); err != nil {
				return err
			}
		}
		for _, direction := range []string{"OUT", "IN"} {
			if !s.config().RecordOtherProtocols {
				break
			}
			chain := "SENTINEL_FLOW_" + direction
			_ = firewall(program, "-t", "mangle", "-N", chain)
			_ = firewall(program, "-t", "mangle", "-F", chain)
			if direction == "OUT" {
				for _, group := range []int{CaptureGroup, GatewayGroup} {
					if err := firewall(program, "-t", "mangle", "-A", chain, "-m", "owner", "--gid-owner", strconv.Itoa(group), "-j", "RETURN"); err != nil {
						return err
					}
				}
			}
			if direction == "OUT" {
				if err := firewall(program, "-t", "mangle", "-A", chain, "-o", "lo", "-j", "RETURN"); err != nil {
					return err
				}
			}
			if direction == "OUT" {
				if err := firewall(program, "-t", "mangle", "-A", chain, "-p", "tcp", "-m", "owner", "--socket-exists", "-j", "RETURN"); err != nil {
					return err
				}
			}
			if err := firewall(program, "-t", "mangle", "-A", chain, "-j", "NFLOG", "--nflog-group", strconv.Itoa(LogGroup), "--nflog-size", "128", "--nflog-prefix", direction); err != nil {
				return err
			}
			parent := "OUTPUT"
			if direction == "IN" {
				parent = "INPUT"
			}
			if firewall(program, "-t", "mangle", "-C", parent, "-j", chain) != nil {
				if err := firewall(program, "-t", "mangle", "-I", parent, "1", "-j", chain); err != nil {
					return err
				}
			}
		}
		if err := firewall(program, "-t", "nat", "-I", "OUTPUT", "1", "-j", "SENTINEL_TRAFFIC"); err != nil {
			return err
		}
	}
	return nil
}
