package traffic

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/http/httputil"
	"path"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"

	"github.com/chinaran404/replayd/internal/store"
)

type prefixCapture struct {
	bytes.Buffer
	limit int
	total int64
}

func (c *prefixCapture) Write(p []byte) (int, error) {
	c.total += int64(len(p))
	if left := c.limit - c.Len(); left > 0 {
		if left > len(p) {
			left = len(p)
		}
		_, _ = c.Buffer.Write(p[:left])
	}
	return len(p), nil
}

func (c *prefixCapture) WriteString(value string) (int, error) { return c.Write([]byte(value)) }

type captureBody struct {
	io.ReadCloser
	capture *prefixCapture
}

func (b *captureBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	_, _ = b.capture.Write(p[:n])
	return n, err
}

type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

type bufferedTLSConn struct {
	*tls.Conn
	reader *bufio.Reader
}

func (c *bufferedTLSConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

// One accepted connection is served by net/http, including h2c prior knowledge.
// Close waits for the server to finish so its deferred shutdown cannot cut a body.
type singleListener struct {
	conn      net.Conn
	once      sync.Once
	done      chan struct{}
	closeOnce sync.Once
}

func (l *singleListener) Accept() (net.Conn, error) {
	var c net.Conn
	l.once.Do(func() { c = l.conn })
	if c != nil {
		return c, nil
	}
	<-l.done
	return nil, net.ErrClosed
}
func (l *singleListener) Close() error {
	l.closeOnce.Do(func() { close(l.done) })
	return nil
}
func (l *singleListener) Addr() net.Addr { return l.conn.LocalAddr() }

type closingConn struct {
	net.Conn
	closed func()
}

func (c *closingConn) Close() error { defer c.closed(); return c.Conn.Close() }

func excludedResource(req *http.Request, res *http.Response) bool {
	// A response type wins over a misleading filename, including JSON at *.png.
	media, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	media = strings.ToLower(media)
	if media != "" && media != "application/octet-stream" {
		return media == "text/css" || strings.HasPrefix(media, "image/") || strings.HasPrefix(media, "video/") || strings.HasPrefix(media, "audio/") || strings.HasPrefix(media, "font/") || media == "application/font-woff" || media == "application/vnd.ms-fontobject"
	}
	switch strings.ToLower(path.Ext(req.URL.Path)) {
	case ".css", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".avif", ".mp4", ".webm", ".mov", ".mp3", ".wav", ".ogg", ".woff", ".woff2", ".ttf", ".otf":
		return true
	}
	return false
}

func headerCapture(first string, header http.Header, limit int) *prefixCapture {
	c := &prefixCapture{limit: limit}
	_, _ = fmt.Fprintf(c, "%s\r\n", first)
	_ = header.Write(c)
	_, _ = io.WriteString(c, "\r\n")
	return c
}

func headers(h http.Header) []store.Header {
	var result []store.Header
	for name, values := range h {
		for _, value := range values {
			result = append(result, store.Header{N: name, V: value})
		}
	}
	return result
}

func (s *Server) serveHTTP(conn net.Conn, destination string, secure bool, serverName string) {
	s.serveHTTPWithUpstream(conn, destination, secure, serverName, nil)
}

func (s *Server) serveHTTPWithUpstream(conn net.Conn, destination string, secure bool, serverName string, upstream net.Conn) {
	var upstreamMu sync.Mutex
	scheme := "http"
	if secure {
		scheme = "https"
	}
	transport := &http.Transport{
		Proxy: nil, ForceAttemptHTTP2: true, DisableCompression: true,
		MaxIdleConns: 64, IdleConnTimeout: 60 * time.Second, TLSHandshakeTimeout: 10 * time.Second,
		ResponseHeaderTimeout: 120 * time.Second,
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12, ServerName: serverName},
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			upstreamMu.Lock()
			if upstream != nil {
				c := upstream
				upstream = nil
				upstreamMu.Unlock()
				return c, nil
			}
			upstreamMu.Unlock()
			return (&net.Dialer{Timeout: 10 * time.Second}).DialContext(ctx, network, destination)
		},
	}
	if _, ok := upstream.(*tls.Conn); ok {
		transport.DialTLSContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
			upstreamMu.Lock()
			if upstream != nil {
				c := upstream
				upstream = nil
				upstreamMu.Unlock()
				return c, nil
			}
			upstreamMu.Unlock()
			return (&tls.Dialer{NetDialer: &net.Dialer{Timeout: 10 * time.Second}, Config: transport.TLSClientConfig}).DialContext(ctx, network, destination)
		}
	}
	defer transport.CloseIdleConnections()
	handler := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		started := time.Now()
		cfg := s.config()
		limit := cfg.MaxCaptureMB << 20
		if !cfg.Enabled {
			limit = 0
		}
		reserved := int64(limit) * 2
		if s.capturing.Add(reserved) > 128<<20 {
			s.capturing.Add(-reserved)
			reserved = 0
			limit = 0
		}
		defer s.capturing.Add(-reserved)
		host := req.Host
		if host == "" {
			host = destination
		}
		port := 80
		if secure {
			port = 443
		}
		name, p, err := net.SplitHostPort(destination)
		if err == nil {
			_, _ = fmt.Sscanf(p, "%d", &port)
		} else {
			name = destination
		}
		if n, _, e := net.SplitHostPort(host); e == nil {
			name = n
		} else if host != "" {
			name = host
		}
		requestHeader := req.Header.Clone()
		requestHeader.Set("Host", host)
		request := headerCapture(req.Method+" "+req.URL.RequestURI()+" "+req.Proto, requestHeader, limit)
		if req.Body != nil {
			req.Body = &captureBody{ReadCloser: req.Body, capture: request}
		}
		var response *prefixCapture
		var responseHeaders http.Header
		var status int
		var failure error
		filtered := false
		upgrade := false
		proxy := &httputil.ReverseProxy{
			Rewrite: func(p *httputil.ProxyRequest) {
				p.Out.URL.Scheme = scheme
				p.Out.URL.Host = host
				p.Out.Host = host
				// Do not leak forwarding metadata or reuse an operator's proxy setting.
				p.Out.Header.Del("Proxy-Authorization")
			},
			Transport: transport, FlushInterval: -1,
			ModifyResponse: func(res *http.Response) error {
				status = res.StatusCode
				responseHeaders = res.Header.Clone()
				filtered = excludedResource(req, res)
				upgrade = status == http.StatusSwitchingProtocols
				response = headerCapture(res.Proto+" "+res.Status, res.Header, limit)
				if upgrade && cfg.Enabled {
					duration := time.Since(started).Milliseconds()
					s.save(&store.Flow{Source: "proxy", TS: started.UnixMilli(), DurationMS: &duration, Method: req.Method, Scheme: scheme, Host: name, Port: port, Path: req.URL.Path, Query: req.URL.RawQuery, HTTPVersion: req.Proto, ReqHeaders: headers(requestHeader), ReqRaw: request.Bytes(), ReqSize: request.total, RespHeaders: headers(res.Header), RespRaw: response.Bytes(), RespSize: response.total, Status: &status, Note: noteJSON(Note{Kind: "websocket", HTTPVersion: req.Proto, State: "upgraded"})})
				}
				if !upgrade && res.Body != nil {
					res.Body = &captureBody{ReadCloser: res.Body, capture: response}
				}
				return nil
			},
			ErrorHandler: func(out http.ResponseWriter, _ *http.Request, err error) {
				failure = err
				http.Error(out, "Upstream connection failed", http.StatusBadGateway)
			},
		}
		proxy.ServeHTTP(w, req)
		if !cfg.Enabled || filtered || upgrade {
			return
		}
		duration := time.Since(started).Milliseconds()
		note := Note{Kind: "http", HTTPVersion: req.Proto, State: "completed", ReqTruncated: request.total > int64(request.Len())}
		if reserved == 0 {
			note.Reason = "capture-capacity-bypass"
		}
		if upgrade {
			note.Kind = "websocket"
		}
		f := &store.Flow{Source: "proxy", TS: started.UnixMilli(), DurationMS: &duration, Method: req.Method, Scheme: scheme, Host: name, Port: port, Path: req.URL.Path, Query: req.URL.RawQuery, HTTPVersion: req.Proto, ReqHeaders: headers(requestHeader), ReqRaw: request.Bytes(), ReqSize: request.total}
		if response != nil {
			f.RespRaw = response.Bytes()
			f.RespSize = response.total
			f.RespHeaders = headers(responseHeaders)
			f.Status = &status
			note.RespTruncated = response.total > int64(response.Len())
		}
		if failure != nil {
			f.Error, _ = json.Marshal(map[string]string{"message": failure.Error()})
			note.State = "failed"
		}
		f.Note = noteJSON(note)
		s.save(f)
	})
	if tlsConn, ok := conn.(*tls.Conn); ok && tlsConn.ConnectionState().NegotiatedProtocol == "h2" {
		(&http2.Server{MaxConcurrentStreams: 128}).ServeConn(conn, &http2.ServeConnOpts{Handler: handler})
		return
	}
	if tlsConn, ok := conn.(*bufferedTLSConn); ok && tlsConn.ConnectionState().NegotiatedProtocol == "h2" {
		(&http2.Server{MaxConcurrentStreams: 128}).ServeConn(conn, &http2.ServeConnOpts{Handler: handler})
		return
	}
	l := &singleListener{conn: conn, done: make(chan struct{})}
	l.conn = &closingConn{Conn: conn, closed: func() { _ = l.Close() }}
	server := &http.Server{Handler: h2c.NewHandler(handler, &http2.Server{MaxConcurrentStreams: 128}), ReadHeaderTimeout: 15 * time.Second, IdleTimeout: 120 * time.Second,
		ConnState: func(_ net.Conn, state http.ConnState) {
			if state == http.StateClosed {
				_ = l.Close()
			}
		},
	}
	_ = server.Serve(l)
}

func parseHost(destination string) string {
	host, _, err := net.SplitHostPort(destination)
	if err != nil {
		return destination
	}
	return host
}
