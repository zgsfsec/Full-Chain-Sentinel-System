package traffic

import (
	"context"
	"encoding/binary"
	"net"
	"testing"
	"time"

	"github.com/chinaran404/replayd/internal/store"
)

func TestPacketCountersAggregateResponsesWithoutPayloads(t *testing.T) {
	s := fixture(t)
	s.cfg.RecordOtherProtocols = true
	packet := make([]byte, 28)
	packet[0] = 0x45
	packet[9] = 17
	binary.BigEndian.PutUint16(packet[2:], 500)
	copy(packet[12:], net.ParseIP("10.0.0.2").To4())
	copy(packet[16:], net.ParseIP("10.0.0.3").To4())
	binary.BigEndian.PutUint16(packet[20:], 12345)
	binary.BigEndian.PutUint16(packet[22:], 53)
	s.observePacket(packet, true)
	copy(packet[12:16], net.ParseIP("10.0.0.3").To4())
	copy(packet[16:20], net.ParseIP("10.0.0.2").To4())
	binary.BigEndian.PutUint16(packet[20:], 53)
	binary.BigEndian.PutUint16(packet[22:], 12345)
	binary.BigEndian.PutUint16(packet[2:], 800)
	s.observePacket(packet, false)
	s.flushPackets()
	flows, _, err := s.store.ListFlows(context.Background(), store.Filter{Source: "proxy"})
	if err != nil || len(flows) != 1 {
		t.Fatal(flows, err)
	}
	f, err := s.store.GetFlow(context.Background(), flows[0].ID, true)
	if err != nil {
		t.Fatal(err)
	}
	if f.ReqSize != 500 || f.RespSize != 800 || f.Host != "10.0.0.3" || f.Port != 53 || len(f.ReqRaw) != 0 {
		t.Fatalf("incorrect counters: %+v", f)
	}
}

func TestOtherProtocolsAreOptInAndPendingCountersAreDiscarded(t *testing.T) {
	s := fixture(t)
	packet := make([]byte, 28)
	packet[0], packet[9] = 0x45, 17
	binary.BigEndian.PutUint16(packet[2:], 28)
	copy(packet[12:], net.ParseIP("10.0.0.2").To4())
	copy(packet[16:], net.ParseIP("10.0.0.3").To4())
	s.observePacket(packet, true)
	s.connection("10.0.0.3:22", "tcp", time.Now(), 1, 1, "closed", "non-http")
	s.flushPackets()
	rows, _, err := s.store.ListFlows(context.Background(), store.Filter{Source: "proxy"})
	if err != nil || len(rows) != 0 {
		t.Fatal("non-HTTP history recorded by default", rows, err)
	}
	s.cfg.RecordOtherProtocols = true
	s.observePacket(packet, true)
	if len(s.packets) != 1 {
		t.Fatal("opt-in failed")
	}
	s.cfg.RecordOtherProtocols = false
	s.flushPackets()
	if len(s.packets) != 0 {
		t.Fatal("pending counters retained after opt-out")
	}
}

func TestIPv6PacketLengthsAndMalformedPayloads(t *testing.T) {
	packet := make([]byte, 48)
	packet[0] = 0x60
	packet[6] = 17
	binary.BigEndian.PutUint16(packet[4:], 1200)
	copy(packet[8:], net.ParseIP("2001:db8::1").To16())
	copy(packet[24:], net.ParseIP("2001:db8::2").To16())
	binary.BigEndian.PutUint16(packet[40:], 123)
	binary.BigEndian.PutUint16(packet[42:], 443)
	_, target, protocol, size, ok := packetAddress(packet)
	if !ok || target != "[2001:db8::2]:443" || protocol != "udp" || size != 1240 {
		t.Fatal(target, protocol, size, ok)
	}
	for _, data := range [][]byte{nil, {1, 2, 3}, make([]byte, 20)} {
		if _, _, _, _, ok := packetAddress(data); ok {
			t.Fatal("invalid packet accepted")
		}
	}
}
