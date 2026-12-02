package traffic

import (
	"net"
	"time"
)

type preflight struct {
	conn net.Conn
	at   time.Time
	done chan struct{}
}

func (s *Server) takePreflight(key string) net.Conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry := s.preflights[key]
	delete(s.preflights, key)
	if entry == nil {
		return nil
	}
	return entry.conn
}

func (s *Server) expirePreflights() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, entry := range s.preflights {
		if time.Since(entry.at) > 20*time.Second {
			if entry.conn != nil {
				entry.conn.Close()
			}
			delete(s.preflights, key)
		}
	}
}
