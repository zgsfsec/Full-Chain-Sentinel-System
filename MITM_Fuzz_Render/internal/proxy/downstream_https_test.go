package proxy

import (
	"context"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDownstreamHTTPSProxy(t *testing.T) {
	// A separate process loads an isolated trust store before Go caches system roots.
	// The proxy TLS certificate stays verified, even when the target uses test TLS.
	if proxyURL := os.Getenv("REPLAYD_TEST_HTTPS_PROXY"); proxyURL != "" {
		roots := x509.NewCertPool()
		pem, err := os.ReadFile(os.Getenv("SSL_CERT_FILE"))
		if err != nil || !roots.AppendCertsFromPEM(pem) {
			t.Fatal("invalid test trust store")
		}
		x509.SetFallbackRoots(roots)
		e := newProxyEnv(t)
		e.srv.SetInsecureUpstream(true)
		configureDownstream(t, e, proxyURL, "alice", "secret")
		for _, target := range []string{"http://remote.invalid/", "https://remote.invalid/"} {
			resp, err := e.proxiedClient(t).Get(target)
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != 200 || string(body) != "tls-proxy-ok" {
				t.Fatalf("status=%d body=%s", resp.StatusCode, body)
			}
		}
		e.waitCaptured(t, 2)
		return
	}
	var calls atomic.Int32
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Proxy-Authorization") != "" {
			t.Error("proxy credentials reached target")
		}
		_, _ = io.WriteString(w, "tls-proxy-ok")
	}))
	defer target.Close()
	proxy := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.TLS == nil {
			t.Error("HTTPS proxy received unencrypted request")
		}
		if r.Header.Get("Proxy-Authorization") != "Basic "+base64.StdEncoding.EncodeToString([]byte("alice:secret")) {
			w.WriteHeader(407)
			return
		}
		if r.Method != "CONNECT" {
			_, _ = io.WriteString(w, "tls-proxy-ok")
			return
		}
		up, err := net.DialTimeout("tcp", strings.TrimPrefix(target.URL, "https://"), time.Second)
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
	defer proxy.Close()
	certPath := filepath.Join(t.TempDir(), "root.pem")
	if err := os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: proxy.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, executable, "-test.run=^TestDownstreamHTTPSProxy$")
	cmd.Env = append(os.Environ(), "REPLAYD_TEST_HTTPS_PROXY="+proxy.URL, "SSL_CERT_FILE="+certPath, "SSL_CERT_DIR="+t.TempDir(), "GODEBUG="+os.Getenv("GODEBUG")+",x509usefallbackroots=1")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("HTTPS proxy child: %v\n%s", err, output)
	}
	if calls.Load() != 2 {
		t.Fatalf("TLS downstream calls=%d", calls.Load())
	}
}

func TestDownstreamHTTPSRejectsUntrustedProxyCertificate(t *testing.T) {
	e := newProxyEnv(t)
	e.srv.SetInsecureUpstream(true) // Target relaxation must never disable proxy TLS verification.
	var calls atomic.Int32
	proxy := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1) }))
	defer proxy.Close()
	configureDownstream(t, e, proxy.URL, "", "")
	resp, err := e.proxiedClient(t).Get("http://remote.invalid/")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 502 || calls.Load() != 0 {
		t.Fatalf("status=%d unverified calls=%d", resp.StatusCode, calls.Load())
	}
}
