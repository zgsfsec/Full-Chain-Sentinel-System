package proxy

import (
	"bufio"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chinaran404/replayd/internal/store"
)

func configureDownstream(t *testing.T, e *proxyEnv, address, username, password string) {
	t.Helper()
	if err := e.srv.Stop(); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(map[string]interface{}{"downstream": map[string]interface{}{"enabled": true, "url": address, "username": username, "password": password}})
	path := filepath.Join(t.TempDir(), "proxy.json")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := e.srv.LoadDownstream(path); err != nil {
		t.Fatal(err)
	}
	if err := e.srv.Start("127.0.0.1:0"); err != nil {
		t.Fatal(err)
	}
	e.addr = e.srv.Status().Listen
}

// The target has an unresolvable name. Only this downstream knows its address.
func downstreamHTTP(t *testing.T, dialTo string) (string, *atomic.Int32) {
	t.Helper()
	calls := new(atomic.Int32)
	auth := "Basic " + base64.StdEncoding.EncodeToString([]byte("alice:secret"))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Proxy-Authorization") != auth {
			w.WriteHeader(407)
			return
		}
		if r.Method != "CONNECT" {
			if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
				client, br, err := w.(http.Hijacker).Hijack()
				if err != nil {
					return
				}
				defer client.Close()
				_, _ = io.WriteString(client, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
				line, _ := br.ReadString('\n')
				_, _ = io.WriteString(client, "echo:"+line)
				return
			}
			if !r.URL.IsAbs() || r.URL.Host != "remote.invalid" {
				t.Errorf("expected absolute-form remote target: %s", r.RequestURI)
			}
			w.Header().Set("Content-Length", "13")
			_, _ = io.WriteString(w, "downstream-ok")
			return
		}
		up, err := net.DialTimeout("tcp", dialTo, time.Second)
		if err != nil {
			w.WriteHeader(502)
			return
		}
		defer up.Close()
		client, br, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		_, _ = io.WriteString(client, "HTTP/1.1 200 Connection established\r\n\r\n")
		go func() { _, _ = io.Copy(up, br) }()
		_, _ = io.Copy(client, up)
	}))
	t.Cleanup(srv.Close)
	return srv.URL, calls
}

func TestDownstreamHTTPAndHTTPSCapture(t *testing.T) {
	e := newProxyEnv(t)
	e.srv.SetInsecureUpstream(true)
	up := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Proxy-Authorization") != "" {
			t.Error("downstream credentials reached target")
		}
		_, _ = io.WriteString(w, "secure-ok")
	}))
	defer up.Close()
	address, calls := downstreamHTTP(t, strings.TrimPrefix(up.URL, "https://"))
	configureDownstream(t, e, address, "alice", "secret")
	client := e.proxiedClient(t)
	for _, target := range []string{"http://remote.invalid/path?q=1", "https://remote.invalid/secure"} {
		resp, err := client.Get(target)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != 200 || (string(body) != "downstream-ok" && string(body) != "secure-ok") {
			t.Fatalf("response %d: %s", resp.StatusCode, body)
		}
	}
	if calls.Load() != 2 {
		t.Fatalf("downstream calls = %d", calls.Load())
	}
	e.waitCaptured(t, 2)
	flows, _, err := e.st.ListFlows(t.Context(), store.Filter{Source: "proxy"})
	if err != nil || len(flows) != 2 {
		t.Fatalf("flows: %v %v", flows, err)
	}
	for _, flow := range flows {
		full, err := e.st.GetFlow(t.Context(), flow.ID, true)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(strings.ToLower(string(full.ReqRaw)), "proxy-authorization") || strings.Contains(string(full.ReqRaw), "secret") {
			t.Fatal("credentials were captured")
		}
	}
}

func TestDownstreamUnavailableNeverConnectsDirectly(t *testing.T) {
	for _, scheme := range []string{"http", "https", "socks5"} {
		t.Run(scheme, func(t *testing.T) {
			e := newProxyEnv(t)
			var targetCalls atomic.Int32
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { targetCalls.Add(1) }))
			defer target.Close()
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			address := ln.Addr().String()
			_ = ln.Close()
			configureDownstream(t, e, scheme+"://"+address, "", "")
			resp, err := e.proxiedClient(t).Get(target.URL)
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != 502 || targetCalls.Load() != 0 {
				t.Fatalf("status=%d direct calls=%d", resp.StatusCode, targetCalls.Load())
			}
		})
	}
}

func TestDownstreamBadAuthenticationDoesNotLeakOrFallback(t *testing.T) {
	e := newProxyEnv(t)
	address, _ := downstreamHTTP(t, "127.0.0.1:1")
	configureDownstream(t, e, address, "alice", "wrong-secret")
	for _, target := range []string{"http://remote.invalid/", "https://remote.invalid/"} {
		resp, err := e.proxiedClient(t).Get(target)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if (resp.StatusCode != 407 && resp.StatusCode != 502) || strings.Contains(string(body), "wrong-secret") {
			t.Fatalf("status=%d body=%s", resp.StatusCode, body)
		}
	}
}

func TestDownstreamWebSocketAndBypassUseCONNECT(t *testing.T) {
	for _, bypass := range []bool{false, true} {
		t.Run(map[bool]string{false: "websocket", true: "bypass"}[bypass], func(t *testing.T) {
			e := newProxyEnv(t)
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				client, br, err := w.(http.Hijacker).Hijack()
				if err != nil {
					return
				}
				defer client.Close()
				_, _ = io.WriteString(client, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
				line, _ := br.ReadString('\n')
				_, _ = io.WriteString(client, "echo:"+line)
			}))
			defer up.Close()
			address, calls := downstreamHTTP(t, strings.TrimPrefix(up.URL, "http://"))
			configureDownstream(t, e, address, "alice", "secret")
			e.srv.SetBypass("remote.invalid", bypass)
			conn, err := net.Dial("tcp", e.addr)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
			br := bufio.NewReader(conn)
			if bypass {
				_, _ = io.WriteString(conn, "CONNECT remote.invalid:80 HTTP/1.1\r\nHost: remote.invalid\r\n\r\n")
				line, _ := br.ReadString('\n')
				if !strings.Contains(line, "200") {
					t.Fatal(line)
				}
				drainConn(br)
			}
			uri := "http://remote.invalid/ws"
			if bypass {
				uri = "/ws"
			}
			_, _ = io.WriteString(conn, "GET "+uri+" HTTP/1.1\r\nHost: remote.invalid\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
			line, err := br.ReadString('\n')
			if err != nil || !strings.Contains(line, "101") {
				t.Fatalf("upgrade: %s %v", line, err)
			}
			drainConn(br)
			_, _ = io.WriteString(conn, "message\n")
			echo, err := br.ReadString('\n')
			if err != nil || echo != "echo:message\n" {
				t.Fatalf("echo: %s %v", echo, err)
			}
			if calls.Load() != 1 {
				t.Fatalf("downstream calls = %d", calls.Load())
			}
		})
	}
}

func TestDownstreamSOCKS5RemoteDNSAndAuthentication(t *testing.T) {
	e := newProxyEnv(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	got := make(chan string, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
		br := bufio.NewReader(conn)
		head := make([]byte, 2)
		if _, err = io.ReadFull(br, head); err != nil {
			return
		}
		methods := make([]byte, int(head[1]))
		if _, err = io.ReadFull(br, methods); err != nil {
			return
		}
		_, _ = conn.Write([]byte{5, 2})
		if _, err = io.ReadFull(br, head); err != nil {
			return
		}
		username := make([]byte, int(head[1]))
		if _, err = io.ReadFull(br, username); err != nil {
			return
		}
		size, err := br.ReadByte()
		if err != nil {
			return
		}
		password := make([]byte, int(size))
		if _, err = io.ReadFull(br, password); err != nil {
			return
		}
		if string(username) != "alice" || string(password) != "secret" {
			_, _ = conn.Write([]byte{1, 1})
			return
		}
		_, _ = conn.Write([]byte{1, 0})
		req := make([]byte, 4)
		if _, err = io.ReadFull(br, req); err != nil || req[3] != 3 {
			return
		}
		size, err = br.ReadByte()
		if err != nil {
			return
		}
		host := make([]byte, int(size))
		if _, err = io.ReadFull(br, host); err != nil {
			return
		}
		port := make([]byte, 2)
		if _, err = io.ReadFull(br, port); err != nil {
			return
		}
		if binary.BigEndian.Uint16(port) != 80 {
			return
		}
		got <- string(host)
		_, _ = conn.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 80})
		r, err := http.ReadRequest(br)
		if err != nil {
			return
		}
		if r.Header.Get("Proxy-Authorization") != "" {
			return
		}
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nsocks-ok")
	}()
	configureDownstream(t, e, "socks5://"+ln.Addr().String(), "alice", "secret")
	resp, err := e.proxiedClient(t).Get("http://remote.invalid/path")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(body) != "socks-ok" {
		t.Fatalf("status=%d body=%s", resp.StatusCode, body)
	}
	select {
	case host := <-got:
		if host != "remote.invalid" {
			t.Fatal(host)
		}
	case <-time.After(time.Second):
		t.Fatal("missing SOCKS remote hostname")
	}
	e.waitCaptured(t, 1)
}

func TestDownstreamInvalidFileFailsClosed(t *testing.T) {
	e := newProxyEnv(t)
	if err := e.srv.LoadDownstream("missing"); err == nil {
		t.Fatal("must stop before loading")
	}
	_ = e.srv.Stop()
	for _, data := range []string{`{}`, `{"downstream":{"enabled":true,"url":"http://secret:password@proxy.test"}}`, `{"downstream":{"enabled":true,"url":"ftp://proxy.test"}}`, `{"downstream":{"enabled":true,"url":"http://proxy.test:0"}}`} {
		path := filepath.Join(t.TempDir(), "config.json")
		_ = os.WriteFile(path, []byte(data), 0600)
		if err := e.srv.LoadDownstream(path); err == nil {
			t.Fatalf("accepted %s", data)
		}
	}
}
