//go:build linux

package traffic

import (
	"encoding/binary"
	"net/netip"

	"golang.org/x/sys/unix"
)

// inet_diag_req_v2 performs an exact TCP socket lookup. Raw SYN scans have a
// raw socket but no TCP socket; redirecting them changes their scan results.
func hasTCPSocket(source, destination string) bool {
	src, err := netip.ParseAddrPort(source)
	if err != nil {
		return false
	}
	dst, err := netip.ParseAddrPort(destination)
	if err != nil || src.Addr().Is4() != dst.Addr().Is4() {
		return false
	}
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.NETLINK_SOCK_DIAG)
	if err != nil {
		return false
	}
	defer unix.Close(fd)
	_ = unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &unix.Timeval{Usec: 100000})
	request := make([]byte, 72)
	binary.NativeEndian.PutUint32(request, uint32(len(request)))
	binary.NativeEndian.PutUint16(request[4:], unix.SOCK_DIAG_BY_FAMILY)
	binary.NativeEndian.PutUint16(request[6:], unix.NLM_F_REQUEST)
	request[16], request[17] = unix.AF_INET6, unix.IPPROTO_TCP
	if src.Addr().Is4() {
		request[16] = unix.AF_INET
	}
	binary.NativeEndian.PutUint32(request[20:], ^uint32(0))
	binary.BigEndian.PutUint16(request[24:], src.Port())
	binary.BigEndian.PutUint16(request[26:], dst.Port())
	copy(request[28:44], src.Addr().AsSlice())
	copy(request[44:60], dst.Addr().AsSlice())
	binary.NativeEndian.PutUint32(request[64:], ^uint32(0))
	binary.NativeEndian.PutUint32(request[68:], ^uint32(0))
	if unix.Sendto(fd, request, 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK}) != nil {
		return false
	}
	response := make([]byte, 4096)
	n, _, err := unix.Recvfrom(fd, response, 0)
	return err == nil && n >= 88 && binary.NativeEndian.Uint16(response[4:]) == unix.SOCK_DIAG_BY_FAMILY && response[17] != 6
}
