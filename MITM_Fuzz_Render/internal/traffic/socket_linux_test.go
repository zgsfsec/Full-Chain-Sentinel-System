//go:build linux

package traffic

import (
	"net"
	"testing"
)

func TestSocketLookupAndUnverifiedListenerRejection(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	client, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	accepted, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	if !hasTCPSocket(client.LocalAddr().String(), client.RemoteAddr().String()) {
		t.Fatal("real TCP socket not found")
	}
	if hasTCPSocket("127.0.0.1:1", client.RemoteAddr().String()) {
		t.Fatal("nonexistent TCP socket found")
	}
	s := fixture(t)
	s.handle(accepted)
	buffer := make([]byte, 1)
	if _, err := client.Read(buffer); err == nil {
		t.Fatal("unverified connection was not closed")
	}
}
