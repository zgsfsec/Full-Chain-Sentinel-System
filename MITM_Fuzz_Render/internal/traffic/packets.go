package traffic

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"time"

	"github.com/chinaran404/replayd/internal/id"
	"github.com/chinaran404/replayd/internal/store"
)

type packetFlow struct {
	flow    store.Flow
	updated time.Time
	dirty   bool
}

// Packet lengths count IP bytes, not the truncated NFLOG payload. IPv6 extension
// headers and fragments without transport ports retain a protocol-only record.
func packetAddress(packet []byte) (source, target, protocol string, size int64, ok bool) {
	if len(packet) < 20 {
		return
	}
	var src, dst net.IP
	var offset int
	var number byte
	switch packet[0] >> 4 {
	case 4:
		offset = int(packet[0]&15) * 4
		if offset < 20 || len(packet) < offset {
			return
		}
		size = int64(binary.BigEndian.Uint16(packet[2:4]))
		src = net.IP(packet[12:16])
		dst = net.IP(packet[16:20])
		number = packet[9]
	case 6:
		if len(packet) < 40 {
			return
		}
		offset = 40
		size = int64(binary.BigEndian.Uint16(packet[4:6])) + 40
		src = net.IP(packet[8:24])
		dst = net.IP(packet[24:40])
		number = packet[6]
	default:
		return
	}
	protocol = fmt.Sprintf("ip-%d", number)
	sourcePort, targetPort := 0, 0
	if number == 17 || number == 6 {
		if len(packet) < offset+4 {
			return
		}
		sourcePort = int(binary.BigEndian.Uint16(packet[offset:]))
		targetPort = int(binary.BigEndian.Uint16(packet[offset+2:]))
		protocol = "udp"
		if number == 6 {
			protocol = "tcp"
		}
	}
	if number == 1 || number == 58 {
		protocol = "icmp"
	}
	source = net.JoinHostPort(src.String(), fmt.Sprint(sourcePort))
	target = net.JoinHostPort(dst.String(), fmt.Sprint(targetPort))
	ok = true
	return
}

func (s *Server) observePacket(packet []byte, out bool) {
	cfg := s.config()
	if !cfg.Enabled || !cfg.RecordOtherProtocols {
		return
	}
	src, dst, protocol, size, ok := packetAddress(packet)
	if !ok {
		return
	}
	if !out {
		src, dst = dst, src
	}
	key := protocol + ":" + src + ">" + dst
	s.packetMu.Lock()
	defer s.packetMu.Unlock()
	f := s.packets[key]
	if f == nil {
		if !out || len(s.packets) >= 8192 {
			return
		}
		host, p, _ := net.SplitHostPort(dst)
		port := 0
		_, _ = fmt.Sscanf(p, "%d", &port)
		f = &packetFlow{flow: store.Flow{ID: id.New("con"), Source: "proxy", TS: time.Now().UnixMilli(), Method: "CONNECTION", Scheme: protocol, Host: host, Port: port, Note: noteJSON(Note{Kind: "connection", Source: src, State: "observed"})}}
		s.packets[key] = f
	}
	if out {
		f.flow.ReqSize += size
	} else {
		f.flow.RespSize += size
	}
	f.updated = time.Now()
	f.dirty = true
}

func (s *Server) flushPackets() {
	s.flushMu.Lock()
	defer s.flushMu.Unlock()
	s.packetMu.Lock()
	var pending []store.Flow
	cfg := s.config()
	if !cfg.Enabled || !cfg.RecordOtherProtocols {
		clear(s.packets)
	}
	for key, f := range s.packets {
		if f.dirty {
			duration := f.updated.UnixMilli() - f.flow.TS
			f.flow.DurationMS = &duration
			pending = append(pending, f.flow)
			f.dirty = false
		}
		if time.Since(f.updated) > time.Minute {
			delete(s.packets, key)
		}
	}
	s.packetMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, f := range pending {
		s.report(s.store.UpsertConnection(ctx, &f))
	}
}
