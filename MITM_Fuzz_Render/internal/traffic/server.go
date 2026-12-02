package traffic

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/chinaran404/replayd/internal/cert"
	"github.com/chinaran404/replayd/internal/store"
)

type Server struct {
	store      *store.Store
	ca         *cert.Manager
	configPath string
	mu         sync.RWMutex
	cfg        Config
	bypass     map[string]time.Time
	active     atomic.Int64
	capturing  atomic.Int64
	lastError  atomic.Pointer[string]
	listen     string
	packetMu   sync.Mutex
	flushMu    sync.Mutex
	packets    map[string]*packetFlow
	queueReady atomic.Bool
	rulesReady atomic.Bool
	preflights map[string]*preflight
}

func (s *Server) config() Config { s.mu.RLock(); defer s.mu.RUnlock(); return s.cfg }
func (s *Server) report(err error) {
	if err != nil {
		message := err.Error()
		s.lastError.Store(&message)
		slog.Warn("traffic capture degraded", "error", err)
	}
}
func (s *Server) save(f *store.Flow) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s.report(s.store.InsertFlow(ctx, f))
}

// Run owns the automatic capture database and exposes management only through a
// Unix socket mounted into this container, never through the shared loopback.
func Run(ctx context.Context, directory, configPath, listen string) error {
	cfg, err := ReadConfig(configPath)
	if err != nil {
		return err
	}
	st, err := store.Open(ctx, directory)
	if err != nil {
		return err
	}
	defer st.Close()
	ca, err := cert.Load(filepath.Join(directory, "ca"))
	if err != nil {
		return err
	}
	s := &Server{store: st, ca: ca, cfg: cfg, configPath: configPath, bypass: make(map[string]time.Time), listen: listen, packets: make(map[string]*packetFlow), preflights: make(map[string]*preflight)}
	ln, err := net.Listen("tcp", listen)
	if err != nil {
		return err
	}
	defer ln.Close()
	defer s.rules(false)
	controlPath := filepath.Join(directory, "control.sock")
	_ = os.Remove(controlPath)
	control, err := net.Listen("unix", controlPath)
	if err != nil {
		return err
	}
	defer control.Close()
	if err := os.Chmod(controlPath, 0600); err != nil {
		return err
	}
	api := &http.Server{Handler: s.control(), ReadHeaderTimeout: 5 * time.Second}
	go func() { s.report(api.Serve(control)) }()
	defer api.Close()
	health := &http.Server{Addr: "127.0.0.1:18081", ReadHeaderTimeout: time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.queueReady.Load() {
			http.Error(w, "unavailable", 503)
			return
		}
		w.WriteHeader(204)
	})}
	go func() {
		if err := health.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.report(err)
		}
	}()
	defer health.Close()
	s.report(s.rules(false))
	go s.packetLoop(ctx)
	go s.queueLoop(ctx)
	go func() { <-ctx.Done(); _ = ln.Close() }()
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		cleanup := time.NewTicker(time.Minute)
		defer cleanup.Stop()
		for {
			select {
			case <-ctx.Done():
				_ = s.rules(false)
				return
			case <-ticker.C:
				next, e := ReadConfig(configPath)
				if e != nil {
					s.report(e)
					continue
				}
				s.mu.Lock()
				changedProtocols := s.cfg.RecordOtherProtocols != next.RecordOtherProtocols
				s.cfg = next
				s.mu.Unlock()
				if changedProtocols {
					s.report(s.rules(false))
				}
				// Reinstall only our chains. Gateway route switches restore their own baseline.
				_, switching := os.Stat(filepath.Join(filepath.Dir(configPath), "switching"))
				err := s.rules(next.Enabled && s.queueReady.Load() && os.IsNotExist(switching))
				s.rulesReady.Store(err == nil && s.queueReady.Load())
				s.report(err)
				s.flushPackets()
				s.expirePreflights()
			case <-cleanup.C:
				c := s.config()
				s.report(st.PruneTraffic(ctx, c.RetentionDays, int64(c.MaxStorageGB)<<30))
			}
		}
	}()
	s.report(s.rules(cfg.Enabled && s.queueReady.Load()))
	for {
		conn, e := ln.Accept()
		if e != nil {
			if ctx.Err() != nil {
				return nil
			}
			return e
		}
		if s.active.Add(1) > 128 {
			s.active.Add(-1)
			go func() {
				destination, err := originalDestination(conn)
				if err != nil {
					conn.Close()
					return
				}
				upstream := s.takePreflight(conn.RemoteAddr().String() + ">" + destination)
				if upstream == nil {
					conn.Close()
					return
				}
				s.tunnelWithUpstream(conn, bufio.NewReader(conn), destination, "capacity-bypass", upstream)
			}()
			continue
		}
		go func() { defer s.active.Add(-1); s.handle(conn) }()
	}
}

func (s *Server) control() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /status", func(w http.ResponseWriter, r *http.Request) {
		if !s.queueReady.Load() || (s.config().Enabled && !s.rulesReady.Load()) {
			http.Error(w, "traffic connection verifier unavailable", 503)
			return
		}
		usage, err := s.store.TrafficStorage(r.Context())
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		var message string
		if p := s.lastError.Load(); p != nil {
			message = *p
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"running": true, "error": message, "storage": usage, "activeConnections": s.active.Load()})
	})
	mux.HandleFunc("POST /delete", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			IDs     []string `json:"ids"`
			Confirm bool     `json:"confirm"`
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384)).Decode(&body) != nil || !body.Confirm || len(body.IDs) > 100 {
			http.Error(w, "invalid deletion", 400)
			return
		}
		s.flushMu.Lock()
		defer s.flushMu.Unlock()
		s.packetMu.Lock()
		for key, flow := range s.packets {
			if body.IDs == nil {
				delete(s.packets, key)
				continue
			}
			for _, id := range body.IDs {
				if flow.flow.ID == id {
					delete(s.packets, key)
				}
			}
		}
		s.packetMu.Unlock()
		deleted, err := s.store.DeleteProxyFlows(r.Context(), body.IDs)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]int64{"deleted": deleted})
	})
	return mux
}

type helloConn struct {
	net.Conn
	captured bytes.Buffer
}

func (c *helloConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	_, _ = c.captured.Write(p[:n])
	return n, err
}
func (c *helloConn) Write(p []byte) (int, error) { return len(p), nil }

func (s *Server) handle(conn net.Conn) {
	defer conn.Close()
	destination, err := originalDestination(conn)
	if err != nil {
		s.report(err)
		return
	}
	upstream := s.takePreflight(conn.RemoteAddr().String() + ">" + destination)
	// Only verified redirects have an upstream. A direct connection to the
	// listener must never be forwarded back into this listener recursively.
	if upstream == nil {
		return
	}
	defer upstream.Close()
	reader := bufio.NewReader(conn)
	_ = conn.SetReadDeadline(time.Now().Add(750 * time.Millisecond))
	first, err := reader.Peek(1)
	_ = conn.SetReadDeadline(time.Time{})
	if err != nil {
		s.tunnelWithUpstream(conn, reader, destination, "server-first-or-no-payload", upstream)
		return
	}
	if first[0] == 22 {
		peek := &helloConn{Conn: &bufferedConn{Conn: conn, reader: reader}}
		var name string
		peekErr := errors.New("client hello inspected")
		inspector := tls.Server(peek, &tls.Config{GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) { name = h.ServerName; return nil, peekErr }})
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		_ = inspector.Handshake()
		_ = conn.SetReadDeadline(time.Time{})
		// The inspector emits an alert on failure. Prevent it from writing to the
		// client by inspecting the ClientHello before constructing a live server.
		replay := &bufferedConn{Conn: conn, reader: bufio.NewReader(io.MultiReader(bytes.NewReader(peek.captured.Bytes()), reader))}
		if name == "" {
			name = parseHost(destination)
		}
		key := destination + "|" + name
		s.mu.RLock()
		until := s.bypass[key]
		s.mu.RUnlock()
		if time.Now().Before(until) {
			s.tunnelWithUpstream(conn, bufio.NewReader(replay), destination, "tls-retry-bypass", upstream)
			return
		}
		probe := upstream
		if probe == nil {
			probe, err = net.DialTimeout("tcp", destination, 10*time.Second)
		}
		if err == nil {
			upTLS := tls.Client(probe, &tls.Config{MinVersion: tls.VersionTLS12, ServerName: name, NextProtos: []string{"h2", "http/1.1"}})
			probeCtx, stop := context.WithTimeout(context.Background(), 10*time.Second)
			err = upTLS.HandshakeContext(probeCtx)
			stop()
			if err == nil {
				upstream = upTLS
			} else {
				probe.Close()
				upstream = nil
			}
		}
		if err != nil {
			s.tunnelWithUpstream(conn, bufio.NewReader(replay), destination, "upstream-tls-bypass", nil)
			return
		}
		cfg := &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"h2", "http/1.1"}, GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return s.ca.LeafFor(name) }}
		secure := tls.Server(replay, cfg)
		hsCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err = secure.HandshakeContext(hsCtx)
		cancel()
		if err != nil {
			s.mu.Lock()
			if len(s.bypass) >= 4096 {
				clear(s.bypass)
			}
			s.bypass[key] = time.Now().Add(10 * time.Minute)
			s.mu.Unlock()
			s.connection(destination, "tcp", time.Now(), 0, 0, "failed", "client-rejected-certificate; retry-will-bypass")
			return
		}
		plain := bufio.NewReader(secure)
		if !httpPrefix(plain, secure) {
			s.tunnelWithUpstream(secure, plain, destination, "non-http-tls", upstream)
			return
		}
		s.serveHTTPWithUpstream(&bufferedTLSConn{Conn: secure, reader: plain}, destination, true, name, upstream)
		return
	}
	if httpPrefix(reader, conn) {
		s.serveHTTPWithUpstream(&bufferedConn{Conn: conn, reader: reader}, destination, false, "", upstream)
		return
	}
	s.tunnelWithUpstream(conn, reader, destination, "non-http", upstream)
}

func httpPrefix(reader *bufio.Reader, conn net.Conn) bool {
	_ = conn.SetReadDeadline(time.Now().Add(750 * time.Millisecond))
	defer conn.SetReadDeadline(time.Time{})
	for size := 1; size <= reader.Size(); size++ {
		prefix, err := reader.Peek(size)
		if err != nil {
			return false
		}
		if prefix[size-1] == '\n' {
			parts := strings.Fields(string(prefix))
			// An explicit proxy tunnel must remain opaque: ReverseProxy does
			// not implement CONNECT's bidirectional tunnel semantics.
			return len(parts) == 3 && parts[0] != "CONNECT" &&
				(parts[2] == "HTTP/1.0" || parts[2] == "HTTP/1.1" || (parts[0] == "PRI" && parts[1] == "*" && parts[2] == "HTTP/2.0"))
		}
	}
	return false
}

func (s *Server) connection(destination, protocol string, started time.Time, sent, received int64, state, reason string) {
	cfg := s.config()
	if !cfg.Enabled || !cfg.RecordOtherProtocols {
		return
	}
	host, portText, _ := net.SplitHostPort(destination)
	port := 0
	for _, c := range portText {
		port = port*10 + int(c-'0')
	}
	duration := time.Since(started).Milliseconds()
	s.save(&store.Flow{Source: "proxy", TS: started.UnixMilli(), Method: "CONNECTION", Scheme: protocol, Host: host, Port: port, ReqSize: sent, RespSize: received, DurationMS: &duration, Note: noteJSON(Note{Kind: "connection", State: state, Reason: reason})})
}

func (s *Server) tunnel(conn net.Conn, reader *bufio.Reader, destination, reason string) {
	s.tunnelWithUpstream(conn, reader, destination, reason, nil)
}

func (s *Server) tunnelWithUpstream(conn net.Conn, reader *bufio.Reader, destination, reason string, up net.Conn) {
	defer conn.Close()
	if destination == "" {
		var err error
		destination, err = originalDestination(conn)
		if err != nil {
			s.report(err)
			return
		}
	}
	started := time.Now()
	var err error
	if up == nil {
		up, err = net.DialTimeout("tcp", destination, 10*time.Second)
	}
	if err != nil {
		s.connection(destination, "tcp", started, 0, 0, "failed", reason+": "+err.Error())
		return
	}
	defer up.Close()
	var sent, received int64
	done := make(chan struct{})
	go func() {
		sent, _ = io.Copy(up, reader)
		if tcp, ok := up.(*net.TCPConn); ok {
			_ = tcp.CloseWrite()
		}
		close(done)
	}()
	received, _ = io.Copy(conn, up)
	_ = conn.SetReadDeadline(time.Now())
	<-done
	s.connection(destination, "tcp", started, sent, received, "closed", reason)
}
