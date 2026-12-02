package traffic

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chinaran404/replayd/internal/cert"
	"github.com/chinaran404/replayd/internal/store"
	"github.com/gorilla/websocket"
	"golang.org/x/net/http2"
)

func TestProtocolDetectionPreservesExtendedMethodsAndProxyTunnels(t *testing.T) {
	for _, item := range []struct {
		line string
		http bool
	}{
		{"PROPFIND /dav HTTP/1.1\r\n", true},
		{"GET / HTTP/1.0\r\n", true},
		{"PRI * HTTP/2.0\r\n", true},
		{"CONNECT example.test:443 HTTP/1.1\r\n", false},
		{"SSH-2.0-OpenSSH\r\n", false},
	} {
		client, server := net.Pipe()
		go func() { _, _ = client.Write([]byte(item.line)); _ = client.Close() }()
		reader := bufio.NewReader(server)
		if httpPrefix(reader, server) != item.http {
			t.Errorf("incorrect protocol classification for %q", item.line)
		}
		line, err := reader.ReadString('\n')
		if err != nil || line != item.line {
			t.Error("classification consumed tunnel bytes", line, err)
		}
		_ = server.Close()
	}
}

func fixture(t *testing.T) *Server {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ca, err := cert.Load(dir + "/ca")
	if err != nil {
		t.Fatal(err)
	}
	return &Server{store: st, ca: ca, cfg: Config{Enabled: true, MaxCaptureMB: 1}, bypass: make(map[string]time.Time), packets: make(map[string]*packetFlow)}
}

func proxyListener(t *testing.T, s *Server, destination string, secure bool) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				if secure {
					cfg, err := s.ca.TLSConfig("localhost")
					if err != nil {
						return
					}
					cfg.NextProtos = []string{"h2", "http/1.1"}
					tc := tls.Server(c, cfg)
					if tc.Handshake() != nil {
						return
					}
					c = tc
				}
				s.serveHTTP(c, destination, false, "")
			}()
		}
	}()
	scheme := "http://"
	if secure {
		scheme = "https://"
	}
	return scheme + ln.Addr().String()
}

func waitFlows(t *testing.T, s *Server, count int) []*store.Flow {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		flows, _, err := s.store.ListFlows(context.Background(), store.Filter{Source: "proxy", Limit: 100})
		if err != nil {
			t.Fatal(err)
		}
		if len(flows) >= count {
			return flows
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("capture did not persist")
	return nil
}

func TestHTTP2ConcurrentStreamsAndCaptureLimit(t *testing.T) {
	s := fixture(t)
	payload := bytes.Repeat([]byte("javascript-data"), 100000)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !bytes.Equal(body, payload) {
			t.Error("upload was truncated in transit")
		}
		w.Header().Set("Content-Type", "application/javascript")
		_, _ = w.Write(payload)
	}))
	defer upstream.Close()
	address := proxyListener(t, s, strings.TrimPrefix(upstream.URL, "http://"), true)
	client := &http.Client{Transport: &http2.Transport{TLSClientConfig: &tls.Config{RootCAs: s.ca.Pool(), ServerName: "localhost"}}}
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := client.Post(address+"/bundle.js", "application/javascript", bytes.NewReader(payload))
			if err != nil {
				t.Error(err)
				return
			}
			defer res.Body.Close()
			body, err := io.ReadAll(res.Body)
			if err != nil || !bytes.Equal(body, payload) {
				t.Error("response was truncated in transit", err)
			}
			if res.ProtoMajor != 2 {
				t.Error("HTTP/2 not negotiated")
			}
		}()
	}
	wg.Wait()
	for _, row := range waitFlows(t, s, 4) {
		flow, err := s.store.GetFlow(context.Background(), row.ID, true)
		if err != nil {
			t.Fatal(err)
		}
		if flow.HTTPVersion != "HTTP/2.0" || len(flow.ReqRaw) != 1<<20 || len(flow.RespRaw) != 1<<20 || flow.ReqSize <= 1<<20 || flow.RespSize <= 1<<20 {
			t.Fatalf("incorrect capture metadata: %+v", row)
		}
	}
}

func TestResourceFilteringKeepsJavaScriptAndJSON(t *testing.T) {
	s := fixture(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		media := map[string]string{"/bundle.js": "application/javascript", "/api/image.png": "application/json", "/style": "text/css", "/picture": "image/png", "/movie": "video/mp4"}[r.URL.Path]
		w.Header().Set("Content-Type", media)
		_, _ = w.Write([]byte("content"))
	}))
	defer upstream.Close()
	address := proxyListener(t, s, strings.TrimPrefix(upstream.URL, "http://"), false)
	for _, path := range []string{"/bundle.js", "/api/image.png", "/style", "/picture", "/movie"} {
		res, err := http.Get(address + path)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		res.Body.Close()
	}
	flows := waitFlows(t, s, 2)
	if len(flows) != 2 {
		t.Fatalf("expected JS and JSON only, got %d", len(flows))
	}
}

func TestWebSocketHandshakeAndTunnel(t *testing.T) {
	s := fixture(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		kind, payload, err := c.ReadMessage()
		if err == nil {
			_ = c.WriteMessage(kind, payload)
		}
	}))
	defer upstream.Close()
	address := proxyListener(t, s, strings.TrimPrefix(upstream.URL, "http://"), false)
	c, _, err := websocket.DefaultDialer.Dial(strings.Replace(address, "http://", "ws://", 1)+"/socket", nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = c.WriteMessage(websocket.TextMessage, []byte("echo"))
	_, payload, err := c.ReadMessage()
	if err != nil || string(payload) != "echo" {
		t.Fatal("WebSocket tunnel failed", err)
	}
	c.Close()
	flow := waitFlows(t, s, 1)[0]
	if flow.Status == nil || *flow.Status != 101 || !strings.Contains(flow.Note, "websocket") {
		t.Fatalf("missing handshake response: %+v", flow)
	}
}

func TestCaptureMemoryLimitPreservesForwarding(t *testing.T) {
	s := fixture(t)
	s.capturing.Store(128 << 20)
	payload := bytes.Repeat([]byte("response"), 100000)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(payload)
	}))
	defer upstream.Close()
	address := proxyListener(t, s, strings.TrimPrefix(upstream.URL, "http://"), false)
	res, err := http.Get(address)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil || !bytes.Equal(body, payload) {
		t.Fatal("capacity fallback truncated forwarding", err)
	}
	row := waitFlows(t, s, 1)[0]
	flow, err := s.store.GetFlow(context.Background(), row.ID, true)
	if err != nil || len(flow.ReqRaw) != 0 || len(flow.RespRaw) != 0 || !strings.Contains(flow.Note, "capture-capacity-bypass") {
		t.Fatalf("capacity fallback must retain metadata only: %+v %v", flow, err)
	}
}

func TestDisablingCaptureStopsNewRequestsOnExistingConnection(t *testing.T) {
	s := fixture(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{}"))
	}))
	defer upstream.Close()
	address := proxyListener(t, s, strings.TrimPrefix(upstream.URL, "http://"), false)
	client := &http.Client{Transport: &http.Transport{}}
	for i := 0; i < 2; i++ {
		res, err := client.Get(address)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		res.Body.Close()
		if i == 0 {
			waitFlows(t, s, 1)
			s.mu.Lock()
			s.cfg.Enabled = false
			s.mu.Unlock()
		}
	}
	client.CloseIdleConnections()
	time.Sleep(30 * time.Millisecond)
	rows, _, err := s.store.ListFlows(context.Background(), store.Filter{Source: "proxy"})
	if err != nil || len(rows) != 1 {
		t.Fatal("disabled capture retained a new request", len(rows), err)
	}
}
