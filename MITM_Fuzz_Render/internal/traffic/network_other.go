//go:build !linux

package traffic

import (
	"context"
	"errors"
	"net"
)

func originalDestination(net.Conn) (string, error) {
	return "", errors.New("transparent traffic capture requires Linux")
}
func (s *Server) rules(bool) error           { return errors.New("transparent traffic capture requires Linux") }
func (s *Server) packetLoop(context.Context) {}
func (s *Server) queueLoop(context.Context)  {}
