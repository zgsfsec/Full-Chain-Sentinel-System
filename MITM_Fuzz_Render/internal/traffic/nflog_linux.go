//go:build linux

package traffic

import (
	"context"
	"encoding/binary"
	"errors"
	"time"

	"golang.org/x/sys/unix"
)

func netlinkAttribute(kind uint16, payload []byte) []byte {
	size := len(payload) + 4
	result := make([]byte, (size+3)&^3)
	binary.NativeEndian.PutUint16(result, uint16(size))
	binary.NativeEndian.PutUint16(result[2:], kind)
	copy(result[4:], payload)
	return result
}

func (s *Server) packetLoop(ctx context.Context) {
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
	configure := func(attr []byte) error {
		body := []byte{unix.AF_UNSPEC, 0, byte(LogGroup >> 8), byte(LogGroup & 255)}
		body = append(body, attr...)
		message := make([]byte, 16+len(body))
		binary.NativeEndian.PutUint32(message, uint32(len(message)))
		binary.NativeEndian.PutUint16(message[4:], 0x401)
		binary.NativeEndian.PutUint16(message[6:], unix.NLM_F_REQUEST|unix.NLM_F_ACK)
		copy(message[16:], body)
		return unix.Sendto(fd, message, 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK})
	}
	if err := configure(netlinkAttribute(1, []byte{1})); err != nil {
		s.report(err)
		return
	}
	mode := make([]byte, 6)
	binary.BigEndian.PutUint32(mode, 128)
	mode[4] = 2
	if err := configure(netlinkAttribute(2, mode)); err != nil {
		s.report(err)
		return
	}
	buffer := make([]byte, 1<<20)
	for ctx.Err() == nil {
		n, _, err := unix.Recvfrom(fd, buffer, 0)
		if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			s.report(err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		for offset := 0; offset+16 <= n; {
			length := int(binary.NativeEndian.Uint32(buffer[offset:]))
			if length < 16 || offset+length > n {
				break
			}
			kind := binary.NativeEndian.Uint16(buffer[offset+4:])
			message := buffer[offset+16 : offset+length]
			if kind == unix.NLMSG_ERROR && len(message) >= 4 {
				code := int32(binary.NativeEndian.Uint32(message))
				if code != 0 {
					s.report(unix.Errno(-code))
				}
			}
			if kind == 0x400 && len(message) >= 4 {
				var packet []byte
				out := false
				for pos := 4; pos+4 <= len(message); {
					size := int(binary.NativeEndian.Uint16(message[pos:]))
					attribute := binary.NativeEndian.Uint16(message[pos+2:]) & 0x3fff
					if size < 4 || pos+size > len(message) {
						break
					}
					payload := message[pos+4 : pos+size]
					if attribute == 9 {
						packet = payload
					}
					if attribute == 10 && len(payload) >= 3 {
						out = string(payload[:3]) == "OUT"
					}
					pos += (size + 3) &^ 3
				}
				if packet != nil {
					s.observePacket(packet, out)
				}
			}
			offset += (length + 3) &^ 3
		}
	}
}
