package proxy

import (
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"strconv"
	"strings"
)

// LoadDownstream must run before Start. Invalid files never fall back to direct.
func (s *Server) LoadDownstream(path string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running {
		return errors.New("stop the proxy before changing downstream")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return errors.New("cannot read downstream proxy file")
	}
	var cfg struct {
		Downstream *struct {
			Enabled  *bool  `json:"enabled"`
			URL      string `json:"url"`
			Username string `json:"username"`
			Password string `json:"password"`
		} `json:"downstream"`
	}
	if json.Unmarshal(data, &cfg) != nil || cfg.Downstream == nil || cfg.Downstream.Enabled == nil {
		return errors.New("invalid downstream proxy file")
	}
	d := cfg.Downstream
	if !*d.Enabled {
		s.downstream = ""
		return nil
	}
	u, err := url.Parse(d.URL)
	if err != nil || u.Hostname() == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("invalid downstream proxy address")
	}
	if u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "socks5" {
		return errors.New("downstream proxy supports HTTP, HTTPS and SOCKS5")
	}
	if u.Port() != "" {
		port, err := strconv.Atoi(u.Port())
		if err != nil || port < 1 || port > 65535 {
			return errors.New("invalid downstream proxy port")
		}
	}
	if len(d.Username) > 255 || len(d.Password) > 255 || strings.Contains(d.Username, ":") || (d.Username == "" && d.Password != "") {
		return errors.New("invalid downstream proxy credentials")
	}
	for _, ch := range d.Username + d.Password {
		if ch < 0x20 || ch == 0x7f {
			return errors.New("invalid downstream proxy credentials")
		}
	}
	if d.Username != "" {
		u.User = url.UserPassword(d.Username, d.Password)
	}
	s.downstream = u.String()
	return nil
}
