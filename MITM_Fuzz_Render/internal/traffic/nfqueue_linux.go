//go:build linux

package traffic

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"time"

	"golang.org/x/sys/unix"
)

const verifyQueue = 54322
const bypassMark = 0x5e171e
const captureMark = 0x5e171f

// Hold the original SYN until the target accepts a real connection. Redirecting
// first would falsely report every destination port as open to connect scanners.
// On failure/capacity overflow accept the original packet with a bypass mark;
// its genuine RST/timeout still arrives through the operator's selected egress.
func (s *Server) queueLoop(ctx context.Context) {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW, unix.NETLINK_NETFILTER)
	if err != nil {
		s.report(err)
		return
	}
	defer unix.Close(fd)
	if err := unix.Bind(fd, &unix.SockaddrNetlink{Family: unix.AF_NETLINK}); err != nil {
		s.report(err)
		return
	}
	_ = unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &unix.Timeval{Sec: 1})
	send := func(kind uint16, flags uint16, attrs []byte) error {
		message := make([]byte, 20+len(attrs))
		binary.NativeEndian.PutUint32(message, uint32(len(message)))
		binary.NativeEndian.PutUint16(message[4:], kind)
		binary.NativeEndian.PutUint16(message[6:], flags)
		message[16] = unix.AF_UNSPEC
		binary.BigEndian.PutUint16(message[18:], verifyQueue)
		copy(message[20:], attrs)
		return unix.Sendto(fd, message, 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK})
	}
	buffer := make([]byte, 1<<20)
	mode := make([]byte, 5)
	binary.BigEndian.PutUint32(mode, 128)
	mode[4] = 2
	flags := make([]byte, 4)
	binary.BigEndian.PutUint32(flags, 1)
	failOpen := append(netlinkAttribute(4, flags), netlinkAttribute(5, flags)...)
	for _, attrs := range [][]byte{netlinkAttribute(1, []byte{1, 0, 0, 0}), netlinkAttribute(2, mode), failOpen} {
		if err := send(0x302, unix.NLM_F_REQUEST|unix.NLM_F_ACK, attrs); err != nil {
			s.report(err)
			return
		}
		n, _, err := unix.Recvfrom(fd, buffer, 0)
		if err != nil {
			s.report(err)
			return
		}
		if n < 20 || binary.NativeEndian.Uint16(buffer[4:]) != unix.NLMSG_ERROR {
			s.report(errors.New("invalid queue configuration reply"))
			return
		}
		if code := int32(binary.NativeEndian.Uint32(buffer[16:])); code != 0 {
			s.report(unix.Errno(-code))
			return
		}
	}
	s.queueReady.Store(true)
	defer s.queueReady.Store(false)
	verdict := func(id uint32, bypass bool) {
		v := make([]byte, 8)
		binary.BigEndian.PutUint32(v, 1)
		binary.BigEndian.PutUint32(v[4:], id)
		attrs := netlinkAttribute(2, v)
		mark := make([]byte, 4)
		value := uint32(captureMark)
		if bypass {
			value = bypassMark
		}
		binary.BigEndian.PutUint32(mark, value)
		attrs = append(attrs, netlinkAttribute(3, mark)...)
		s.report(send(0x301, unix.NLM_F_REQUEST, attrs))
	}
	slots := make(chan struct{}, 128)
	for ctx.Err() == nil {
		n, _, err := unix.Recvfrom(fd, buffer, 0)
		if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			s.report(err)
			return
		}
		for offset := 0; offset+20 <= n; {
			length := int(binary.NativeEndian.Uint32(buffer[offset:]))
			if length < 20 || offset+length > n {
				break
			}
			message := buffer[offset+20 : offset+length]
			var packet []byte
			var packetID uint32
			for pos := 0; pos+4 <= len(message); {
				size := int(binary.NativeEndian.Uint16(message[pos:]))
				kind := binary.NativeEndian.Uint16(message[pos+2:]) & 0x3fff
				if size < 4 || pos+size > len(message) {
					break
				}
				payload := message[pos+4 : pos+size]
				if kind == 1 && len(payload) >= 4 {
					packetID = binary.BigEndian.Uint32(payload)
				}
				if kind == 10 {
					packet = payload
				}
				pos += (size + 3) &^ 3
			}
			src, dst, protocol, _, ok := packetAddress(packet)
			if !ok || protocol != "tcp" {
				verdict(packetID, true)
				offset += (length + 3) &^ 3
				continue
			}
			select {
			case slots <- struct{}{}:
				go func(id uint32, source, destination string, raw []byte) {
					defer func() { <-slots }()
					if !hasTCPSocket(source, destination) {
						s.observePacket(raw, true)
						verdict(id, true)
						return
					}
					key := source + ">" + destination
					s.mu.Lock()
					entry := s.preflights[key]
					if entry == nil && len(s.preflights) >= 4096 {
						s.mu.Unlock()
						verdict(id, true)
						return
					}
					if entry != nil {
						s.mu.Unlock()
						select {
						case <-entry.done:
						case <-ctx.Done():
						}
						verdict(id, entry.conn == nil)
						return
					}
					entry = &preflight{at: time.Now(), done: make(chan struct{})}
					s.preflights[key] = entry
					s.mu.Unlock()
					up, e := (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "tcp", destination)
					s.mu.Lock()
					entry.conn = up
					close(entry.done)
					s.mu.Unlock()
					verdict(id, e != nil)
					if e != nil {
						s.connection(destination, "tcp", entry.at, 0, 0, "bypassed", "upstream-connect-failed; original-connection-preserved")
					}
				}(packetID, src, dst, append([]byte(nil), packet...))
			default:
				verdict(packetID, true)
			}
			offset += (length + 3) &^ 3
		}
	}
}
