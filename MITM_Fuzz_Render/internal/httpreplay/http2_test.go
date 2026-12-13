package httpreplay

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/hpack"
)

// =============================================================== HTTP/2

// h2Seen 是读帧器记下的一个请求：头字段按线上顺序，正文是各 DATA 帧的内容。
type h2Seen struct {
	fields   []hpack.HeaderField
	body     []byte
	settings []http2.Setting
	ended    bool
}

// h2Accept 起一个用读帧器说话的 HTTP/2 服务端：每个连接读完前言后交给 serve。
func h2Accept(t *testing.T, serve func(conn net.Conn, fr *http2.Framer)) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = conn.Close() }()
				// 前言和后面的帧要用同一个读入器：它会多读，换一个就把读到的帧丢了。
				br := bufio.NewReader(conn)
				if _, err := io.ReadFull(br, make([]byte, len(http2.ClientPreface))); err != nil {
					return
				}
				serve(conn, http2.NewFramer(conn, br))
			}()
		}
	}()
	return ln.Addr().String()
}

// h2Read 读帧，应答 SETTINGS 与 PING，把请求记进 seen，直到 stop 为真。
func h2Read(fr *http2.Framer, seen *h2Seen, stop func(*h2Seen, http2.Frame) bool) error {
	dec := hpack.NewDecoder(4096, func(f hpack.HeaderField) { seen.fields = append(seen.fields, f) })
	var block bytes.Buffer
	for !stop(seen, nil) {
		frame, err := fr.ReadFrame()
		if err != nil {
			return err
		}
		switch f := frame.(type) {
		case *http2.SettingsFrame:
			if f.IsAck() {
				continue
			}
			_ = f.ForeachSetting(func(s http2.Setting) error {
				seen.settings = append(seen.settings, s)
				return nil
			})
			_ = fr.WriteSettingsAck()
		case *http2.PingFrame:
			if !f.IsAck() {
				_ = fr.WritePing(true, f.Data)
			}
		case *http2.HeadersFrame:
			block.Write(f.HeaderBlockFragment())
			seen.ended = seen.ended || f.StreamEnded()
			if f.HeadersEnded() {
				_, _ = dec.Write(block.Bytes())
				block.Reset()
			}
		case *http2.ContinuationFrame:
			block.Write(f.HeaderBlockFragment())
			if f.HeadersEnded() {
				_, _ = dec.Write(block.Bytes())
				block.Reset()
			}
		case *http2.DataFrame:
			seen.body = append(seen.body, f.Data()...)
			seen.ended = seen.ended || f.StreamEnded()
		}
		if stop(seen, frame) {
			return nil
		}
	}
	return nil
}

func h2UntilRequestEnd(seen *h2Seen, _ http2.Frame) bool { return seen.ended }

// h2WriteHeaders 在流 1 上写一个不结束流的头块，超过一帧时接 CONTINUATION。
func h2WriteHeaders(fr *http2.Framer, fields ...hpack.HeaderField) {
	var block bytes.Buffer
	enc := hpack.NewEncoder(&block)
	for _, f := range fields {
		_ = enc.WriteField(f)
	}
	fragment := block.Bytes()
	first := fragment[:min(h2FrameSize, len(fragment))]
	rest := fragment[len(first):]
	_ = fr.WriteHeaders(http2.HeadersFrameParam{StreamID: h2StreamID, BlockFragment: first, EndHeaders: len(rest) == 0})
	for len(rest) > 0 {
		chunk := rest[:min(h2FrameSize, len(rest))]
		rest = rest[len(chunk):]
		_ = fr.WriteContinuation(h2StreamID, len(rest) == 0, chunk)
	}
}

// h2WriteResponse 在流 1 上写一个完整的响应，正文按一帧的大小切分。
func h2WriteResponse(fr *http2.Framer, status int, fields []hpack.HeaderField, body []byte) {
	h2WriteHeaders(fr, append([]hpack.HeaderField{{Name: ":status", Value: strconv.Itoa(status)}}, fields...)...)
	for offset := 0; ; offset += h2FrameSize {
		end := offset+h2FrameSize >= len(body)
		_ = fr.WriteData(h2StreamID, end, body[offset:min(offset+h2FrameSize, len(body))])
		if end {
			return
		}
	}
}

// startH2Server 用标准库的 HTTP/2 服务端起一个明文（h2c）服务。
func startH2Server(t *testing.T, handler http.HandlerFunc) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go (&http2.Server{}).ServeConn(conn, &http2.ServeConnOpts{Handler: handler})
		}
	}()
	return ln.Addr().String()
}

// sendH2 按 HTTP/2 发出一个请求，目标由 fallback 给出。
func sendH2(t *testing.T, raw, url string, mutate func(*Options)) Result {
	t.Helper()
	return send(t, raw, func(o *Options) {
		o.HTTP2 = true
		o.FallbackURL = url
		if mutate != nil {
			mutate(o)
		}
	})
}

func h2HeaderNamed(headers []Header, name string) string {
	for _, h := range headers {
		if h.Name == name {
			return h.Value
		}
	}
	return ""
}

func TestH2FieldsDerivePseudoHeaders(t *testing.T) {
	https := Target{Scheme: "https", Host: "h.test", Port: 443}
	for _, tc := range []struct{ raw, scheme, authority, path string }{
		{"GET /a?b=1 HTTP/2\r\nHost: h.test:8443\r\n\r\n", "https", "h.test:8443", "/a?b=1"},
		{"GET https://other.test/x%2Fy?z=1 HTTP/2\r\nHost: written.test\r\n\r\n", "https", "written.test", "/x%2Fy?z=1"},
		{"GET https://other.test HTTP/2\r\n\r\n", "https", "other.test", "/"},
		{"OPTIONS * HTTP/2\r\nHost: h.test\r\n\r\n", "https", "h.test", "*"},
	} {
		req := mustParse(t, tc.raw, https)
		fields, warns, err := h2Fields(req, Options{})
		if err != nil {
			t.Fatalf("%q: %v", tc.raw, err)
		}
		want := []hpack.HeaderField{
			{Name: ":method", Value: req.Method},
			{Name: ":scheme", Value: tc.scheme},
			{Name: ":authority", Value: tc.authority},
			{Name: ":path", Value: tc.path},
		}
		if !slices.Equal(fields, want) {
			t.Errorf("%q: 头字段 = %+v, want %+v", tc.raw, fields, want)
		}
		if len(warns) != 0 {
			t.Errorf("%q: 没有任何改动的请求不应有警告: %+v", tc.raw, warns)
		}
	}

	// 缺 Host 时按目标补 :authority，与 HTTP/1.1 路径补 Host 的规则相同；可以关掉。
	fields, _, _ := h2Fields(mustParse(t, "GET / HTTP/2\r\n\r\n", https), Options{})
	if fields[2] != (hpack.HeaderField{Name: ":authority", Value: "h.test"}) {
		t.Errorf("应按目标补 :authority: %+v", fields)
	}
	fields, _, _ = h2Fields(mustParse(t, "GET / HTTP/2\r\n\r\n", https), Options{DisableAutoHost: true})
	if slices.ContainsFunc(fields, func(f hpack.HeaderField) bool { return f.Name == ":authority" }) {
		t.Errorf("关闭增补后不应有 :authority: %+v", fields)
	}

	// 有正文却没有 Content-Length 时补上；写了的值不动。
	last := func(fields []hpack.HeaderField) hpack.HeaderField { return fields[len(fields)-1] }
	fields, _, _ = h2Fields(mustParse(t, "POST / HTTP/2\r\nHost: h.test\r\n\r\nabc", https), Options{})
	if last(fields) != (hpack.HeaderField{Name: "content-length", Value: "3"}) {
		t.Errorf("应补 content-length: %+v", fields)
	}
	fields, _, _ = h2Fields(mustParse(t, "POST / HTTP/2\r\nHost: h.test\r\n\r\nabc", https), Options{DisableAutoCL: true})
	if last(fields).Name == "content-length" {
		t.Errorf("关闭增补后不应补 content-length: %+v", fields)
	}
	fields, _, _ = h2Fields(mustParse(t, "POST / HTTP/2\r\nHost: h.test\r\nContent-Length: 999\r\n\r\nabc", https), Options{})
	if last(fields) != (hpack.HeaderField{Name: "content-length", Value: "999"}) {
		t.Errorf("写了的 content-length 应原样发出: %+v", fields)
	}
}

func TestH2RequestIsWhatWasWritten(t *testing.T) {
	const payload = `{"a":1,"b":2}`
	raw := "POST /a%2Fb?x=1 HTTP/2\r\nHost: virtual.test:8443\r\nConnection: keep-alive\r\nProxy-Connection: keep-alive\r\nUpgrade: websocket\r\nKeep-Alive: timeout=5\r\nX-Upper: One\r\nCookie: a=1\r\ncookie: b=2\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n" + payload
	seenCh := make(chan *h2Seen, 1)
	addr := h2Accept(t, func(_ net.Conn, fr *http2.Framer) {
		_ = fr.WriteSettings()
		seen := &h2Seen{}
		_ = h2Read(fr, seen, h2UntilRequestEnd)
		h2WriteResponse(fr, 200, []hpack.HeaderField{
			{Name: "content-type", Value: "text/plain"},
			{Name: "x-a", Value: "1"},
			{Name: "x-a", Value: "2"},
		}, []byte("hello"))
		seenCh <- seen
	})

	res := sendH2(t, raw, "http://"+addr, nil)
	if res.Err != nil {
		t.Fatalf("Err = %+v", res.Err)
	}
	seen := <-seenCh
	want := []hpack.HeaderField{
		{Name: ":method", Value: "POST"},
		{Name: ":scheme", Value: "http"},
		{Name: ":authority", Value: "virtual.test:8443"},
		{Name: ":path", Value: "/a%2Fb?x=1"},
		{Name: "x-upper", Value: "One"},
		{Name: "cookie", Value: "a=1"},
		{Name: "cookie", Value: "b=2"},
		{Name: "content-type", Value: "application/json"},
		{Name: "content-length", Value: "13"},
	}
	if !slices.Equal(seen.fields, want) {
		t.Errorf("线上头字段:\n got %+v\nwant %+v", seen.fields, want)
	}
	if string(seen.body) != payload {
		t.Errorf("线上正文 = %q", seen.body)
	}
	// 不要服务端推送，头表保持默认大小，接收窗口开到最大。
	var push, table, window bool
	for _, s := range seen.settings {
		switch s.ID {
		case http2.SettingEnablePush:
			push = s.Val == 0
		case http2.SettingHeaderTableSize:
			table = s.Val == h2TableSize
		case http2.SettingInitialWindowSize:
			window = s.Val == h2MaxWindow
		}
	}
	if !push || !table || !window {
		t.Errorf("SETTINGS: %+v", seen.settings)
	}

	resp := res.Response
	wantHeaders := []Header{{"content-type", "text/plain"}, {"x-a", "1"}, {"x-a", "2"}}
	wantRaw := "HTTP/2 200 OK\r\ncontent-type: text/plain\r\nx-a: 1\r\nx-a: 2\r\n\r\nhello"
	switch {
	case resp == nil:
		t.Fatal("没有响应")
	case resp.Proto != "HTTP/2" || resp.Status != 200 || resp.Reason != "OK":
		t.Errorf("状态行 = %s %d %s", resp.Proto, resp.Status, resp.Reason)
	case !slices.Equal(resp.Headers, wantHeaders):
		t.Errorf("Headers = %+v, want %+v", resp.Headers, wantHeaders)
	case string(resp.Body) != "hello":
		t.Errorf("Body = %q", resp.Body)
	case string(resp.Raw) != wantRaw || resp.RawSize != int64(len(wantRaw)):
		t.Errorf("Raw = %q", resp.Raw)
	case resp.Truncated:
		t.Error("完整的响应不应标记为截断")
	}
	// 改了什么就报告什么，别的没有。
	var codes []string
	for _, w := range res.Request.Warnings {
		codes = append(codes, w.Code)
	}
	if !slices.Equal(codes, []string{"h2_connection_header", "h2_lowercase"}) {
		t.Errorf("Warnings = %+v", res.Request.Warnings)
	}
	if res.Timings.TTFBMS < 0 || res.Timings.TotalMS < res.Timings.TTFBMS || res.ResponseBytes == 0 {
		t.Errorf("Timings = %+v, 收到 %d 字节", res.Timings, res.ResponseBytes)
	}
}

func TestH2RejectsWhatItCannotCarry(t *testing.T) {
	// 端口 1 上没有服务：被拦下的请求连连接都不会发起。
	const nowhere = "http://127.0.0.1:1"
	for _, raw := range []string{
		"POST / HTTP/2\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
		"POST / HTTP/2\r\nHost: a\r\nTransfer-Encoding: identity\r\nContent-Length: 3\r\n\r\nabc",
		"GET / HTTP/2\r\nHost: a\r\n:path: /other\r\n\r\n",
		"GET / HTTP/2\r\nHost: a\r\nX-Bad: one\r innocent\r\n\r\n",
		"GET / HTTP/2\r\nHost: a\r\nX Bad: 1\r\n\r\n",
		"GET / HTTP/2\r\nHost: a\r\nHost: b\r\n\r\n",
		"CONNECT a.test:443 HTTP/2\r\nHost: a.test\r\n\r\n",
	} {
		res := sendH2(t, raw, nowhere, nil)
		if res.Err == nil || res.Err.Code != "bad_request" {
			t.Errorf("%q: Err = %+v, want bad_request", raw, res.Err)
		}
		if res.Timings.ConnectMS != 0 {
			t.Errorf("%q: 不应发起连接", raw)
		}
		// 解析阶段会把畸形的一行说成"仍按原文发送"；请求没有发出，这句话不成立。
		if len(res.Request.Warnings) != 0 {
			t.Errorf("%q: 被拒绝的请求不应带请求提示: %+v", raw, res.Request.Warnings)
		}
	}
	res := sendH2(t, "GET / HTTP/2\r\nHost: a\r\n\r\n", nowhere, func(o *Options) { o.UpstreamProxy = "http://127.0.0.1:1" })
	if res.Err == nil || res.Err.Code != "bad_request" {
		t.Errorf("经 HTTP 代理转发的明文请求: Err = %+v, want bad_request", res.Err)
	}
	if len(res.Request.Warnings) != 0 {
		t.Errorf("被拒绝的请求不应带请求提示: %+v", res.Request.Warnings)
	}
}

func TestH2BodyWaitsForTheSendWindow(t *testing.T) {
	body := bytes.Repeat([]byte("x"), 200_000)
	type report struct{ before, early, total int }
	reports := make(chan report, 1)
	addr := h2Accept(t, func(conn net.Conn, fr *http2.Framer) {
		_ = fr.WriteSettings() // 不调窗口：发送方只有默认的 65535 字节
		seen := &h2Seen{}
		_ = h2Read(fr, seen, func(s *h2Seen, _ http2.Frame) bool { return s.ended || len(s.body) >= h2DefaultWindow })
		before, early := len(seen.body), 0
		// 窗口用完之后、放行之前，不应再收到任何正文。
		_ = conn.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
		for {
			frame, err := fr.ReadFrame()
			if err != nil {
				break
			}
			if data, ok := frame.(*http2.DataFrame); ok {
				early += len(data.Data())
			}
		}
		_ = conn.SetReadDeadline(time.Time{})
		_ = fr.WriteWindowUpdate(0, 400_000)
		_ = fr.WriteWindowUpdate(h2StreamID, 400_000)
		_ = h2Read(fr, seen, h2UntilRequestEnd)
		h2WriteResponse(fr, 200, nil, []byte("ok"))
		reports <- report{before: before, early: early, total: len(seen.body)}
	})

	res := sendH2(t, fmt.Sprintf("POST /upload HTTP/2\r\nHost: x\r\nContent-Length: %d\r\n\r\n%s", len(body), body), "http://"+addr, nil)
	if res.Err != nil {
		t.Fatalf("Err = %+v", res.Err)
	}
	got := <-reports
	if got.before > h2DefaultWindow || got.early != 0 {
		t.Errorf("发送没有守住窗口: 到达窗口上限时已收 %d 字节，放行之前又收到 %d 字节（窗口 %d）", got.before, got.early, h2DefaultWindow)
	}
	if got.total != len(body) || string(res.Response.Body) != "ok" {
		t.Errorf("服务端共收到 %d 字节（应为 %d），响应 %q", got.total, len(body), res.Response.Body)
	}
}

func TestH2LargeResponseAndTheCap(t *testing.T) {
	chunk := bytes.Repeat([]byte("0123456789abcdef"), 1024)
	addr := startH2Server(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("X-Proto", r.Proto)
		for i := 0; i < 200; i++ {
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	})
	raw := "GET /big HTTP/2\r\nHost: x\r\n\r\n"

	// 接收窗口一次开满：3MB 以上的正文不必等这边放行。
	res := sendH2(t, raw, "http://"+addr, nil)
	if res.Err != nil {
		t.Fatalf("Err = %+v", res.Err)
	}
	if len(res.Response.Body) != 200*len(chunk) || res.Response.Truncated {
		t.Errorf("Body %d 字节, truncated=%v", len(res.Response.Body), res.Response.Truncated)
	}
	if got := h2HeaderNamed(res.Response.Headers, "x-proto"); got != "HTTP/2.0" {
		t.Errorf("服务端看到的协议 = %q, want HTTP/2.0", got)
	}

	capped := sendH2(t, raw, "http://"+addr, func(o *Options) { o.MaxResponseBytes = 4096 })
	if capped.Err != nil || capped.Response.Truncated != true || len(capped.Response.Body) != 4096 {
		t.Errorf("超过上限: Err=%+v truncated=%v body=%d 字节", capped.Err, capped.Response.Truncated, len(capped.Response.Body))
	}
}

func TestH2OverTLS(t *testing.T) {
	h2srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, r.Proto+"|"+r.URL.RequestURI()+"|"+r.Host)
	}))
	h2srv.EnableHTTP2 = true
	h2srv.StartTLS()
	defer h2srv.Close()
	trust := func(o *Options) { o.InsecureTLS = true }

	res := sendH2(t, "GET /p?q=1 HTTP/2\r\nHost: 127.0.0.1\r\n\r\n", h2srv.URL, trust)
	if res.Err != nil {
		t.Fatalf("Err = %+v", res.Err)
	}
	if string(res.Response.Body) != "HTTP/2.0|/p?q=1|127.0.0.1" || res.Response.Proto != "HTTP/2" {
		t.Errorf("Body = %q, Proto = %q", res.Response.Body, res.Response.Proto)
	}
	if res.Timings.TLSMS < 0 {
		t.Error("TLS 耗时应被记录")
	}

	// 同一个服务端仍可按 HTTP/1.1 访问：ALPN 是按连接选的。
	res = send(t, "GET /p HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", func(o *Options) {
		o.FallbackURL = h2srv.URL
		trust(o)
	})
	if res.Err != nil || res.Response.Proto != "HTTP/1.1" {
		t.Errorf("HTTP/1.1 路径: Err=%+v Proto=%q", res.Err, res.Response.Proto)
	}

	h1srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer h1srv.Close()

	// 只说 HTTP/1.1 的服务端：握手时谈不拢 ALPN，直接中止。
	res = sendH2(t, "GET / HTTP/2\r\nHost: 127.0.0.1\r\n\r\n", h1srv.URL, trust)
	if res.Err == nil || res.Err.Code != "tls_alpn" {
		t.Errorf("Err = %+v, want tls_alpn", res.Err)
	}

	// 不理 ALPN 的服务端：握手成功，但没有协商出协议。
	h1srv.TLS.NextProtos = nil
	res = sendH2(t, "GET / HTTP/2\r\nHost: 127.0.0.1\r\n\r\n", h1srv.URL, trust)
	if res.Err == nil || res.Err.Code != "tls_alpn" || !strings.Contains(res.Err.Message, "未协商") {
		t.Errorf("Err = %+v, want tls_alpn（未协商）", res.Err)
	}
	if res.Response != nil {
		t.Error("谈不成协议时不应发出请求")
	}
}

func TestH2ReplyThatIsNotHTTP2(t *testing.T) {
	addr, _ := startRawServer(t, func([]byte) []byte {
		return []byte("HTTP/1.1 400 Bad Request\r\nContent-Type: text/html\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
	})
	res := sendH2(t, "GET / HTTP/2\r\nHost: x\r\n\r\n", "http://"+addr, nil)
	if res.Err == nil || res.Err.Code != "protocol" {
		t.Fatalf("Err = %+v, want protocol", res.Err)
	}
	if res.Err.Message != "目标没有按 HTTP/2 应答" || res.Err.Detail != "HTTP/1.1 400 Bad Request" {
		t.Errorf("错误应带上对端的状态行: %+v", res.Err)
	}
	if res.Response != nil {
		t.Error("HTTP/1.x 的应答不是 HTTP/2 响应")
	}
}

func TestH2StreamFailures(t *testing.T) {
	status := func(code, length string) func(*http2.Framer) {
		return func(fr *http2.Framer) {
			h2WriteHeaders(fr,
				hpack.HeaderField{Name: ":status", Value: code},
				hpack.HeaderField{Name: "content-length", Value: length})
			_ = fr.WriteData(h2StreamID, false, []byte("partial"))
		}
	}
	// 读完请求后应答，然后关连接。
	after := func(respond func(*http2.Framer)) func(net.Conn, *http2.Framer) {
		return func(_ net.Conn, fr *http2.Framer) {
			_ = fr.WriteSettings()
			_ = h2Read(fr, &h2Seen{}, h2UntilRequestEnd)
			respond(fr)
		}
	}
	cases := []struct {
		name   string
		serve  func(net.Conn, *http2.Framer)
		code   string
		has    []string
		status int    // 0 表示没有响应
		body   string // 收到的部分正文
	}{
		{
			name: "RST_STREAM",
			serve: func(_ net.Conn, fr *http2.Framer) {
				_ = fr.WriteSettings()
				_ = h2Read(fr, &h2Seen{}, func(s *h2Seen, _ http2.Frame) bool { return len(s.fields) > 0 })
				_ = fr.WriteRSTStream(h2StreamID, http2.ErrCodeRefusedStream)
			},
			code: "protocol",
			has:  []string{"RST_STREAM REFUSED_STREAM"},
		},
		{
			name: "GOAWAY before the request is processed",
			serve: func(_ net.Conn, fr *http2.Framer) {
				_ = fr.WriteGoAway(0, http2.ErrCodeEnhanceYourCalm, []byte("slow down"))
			},
			code: "protocol",
			has:  []string{"GOAWAY ENHANCE_YOUR_CALM", "slow down"},
		},
		{
			name:  "closed without an answer",
			serve: after(func(*http2.Framer) {}),
			code:  "protocol",
			has:   []string{"连接被对端关闭"},
		},
		{
			name:  "GOAWAY then closed",
			serve: after(func(fr *http2.Framer) { _ = fr.WriteGoAway(h2StreamID, http2.ErrCodeNo, nil) }),
			code:  "protocol",
			has:   []string{"GOAWAY NO_ERROR"},
		},
		{
			name:   "closed in the middle of the body",
			serve:  after(status("200", "100")),
			code:   "body_incomplete",
			has:    []string{"响应未完整接收"},
			status: 200,
			body:   "partial",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			addr := h2Accept(t, tc.serve)
			res := sendH2(t, "GET / HTTP/2\r\nHost: x\r\n\r\n", "http://"+addr, nil)
			if res.Err == nil || res.Err.Code != tc.code {
				t.Fatalf("Err = %+v, want %s", res.Err, tc.code)
			}
			for _, fragment := range tc.has {
				if !strings.Contains(res.Err.Error(), fragment) {
					t.Errorf("错误 %q 里没有 %q", res.Err.Error(), fragment)
				}
			}
			if tc.status == 0 {
				if res.Response != nil {
					t.Errorf("不应有响应: %+v", res.Response)
				}
				return
			}
			resp := res.Response
			if resp == nil || resp.Status != tc.status || string(resp.Body) != tc.body || !resp.Truncated {
				t.Errorf("收到的部分 = %+v", resp)
			}
		})
	}
}

func TestH2SkipsInformationalAndKeepsTrailers(t *testing.T) {
	addr := startH2Server(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Trailer", "X-Checksum")
		w.Header().Set(http.TrailerPrefix+"X-Checksum", "sum")
		w.WriteHeader(http.StatusEarlyHints)
		w.Header().Set("X-Answer", "yes")
		fmt.Fprint(w, "payload")
	})
	res := sendH2(t, "GET / HTTP/2\r\nHost: x\r\n\r\n", "http://"+addr, nil)
	if res.Err != nil {
		t.Fatalf("Err = %+v", res.Err)
	}
	resp := res.Response
	if resp.Status != 200 || string(resp.Body) != "payload" {
		t.Errorf("状态 %d, 正文 %q", resp.Status, resp.Body)
	}
	// 103 的头不进结果；trailer 排在响应头之后。服务端自己补的头照常保留。
	if got := h2HeaderNamed(resp.Headers, "x-answer"); got != "yes" {
		t.Errorf("响应头里没有 x-answer: yes: %+v", resp.Headers)
	}
	if last := resp.Headers[len(resp.Headers)-1]; last != (Header{"x-checksum", "sum"}) {
		t.Errorf("trailer 应排在响应头末尾: %+v", resp.Headers)
	}
	if !strings.HasSuffix(string(resp.Raw), "x-checksum: sum\r\n\r\npayload") {
		t.Errorf("Raw = %q", resp.Raw)
	}
}

func TestH2HeaderBlocksSpanFrames(t *testing.T) {
	const size = 40000 // 压缩后仍超过一帧
	value := strings.Repeat("v", size)

	// 响应的头块超过一帧：HEADERS 之后跟 CONTINUATION。
	addr := h2Accept(t, func(_ net.Conn, fr *http2.Framer) {
		_ = fr.WriteSettings()
		_ = h2Read(fr, &h2Seen{}, h2UntilRequestEnd)
		h2WriteResponse(fr, 200, []hpack.HeaderField{{Name: "x-big", Value: value}}, []byte("ok"))
	})
	res := sendH2(t, "GET / HTTP/2\r\nHost: x\r\n\r\n", "http://"+addr, nil)
	if res.Err != nil {
		t.Fatalf("Err = %+v", res.Err)
	}
	want := []Header{{"x-big", value}}
	if !slices.Equal(res.Response.Headers, want) || string(res.Response.Body) != "ok" {
		t.Errorf("Headers = %+v, Body = %q", res.Response.Headers, res.Response.Body)
	}

	// 请求的头块超过一帧：服务端按一帧的上限读，读得到就说明被切开了。
	addr = startH2Server(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, len(r.Header.Get("X-Big")))
	})
	res = sendH2(t, "GET / HTTP/2\r\nHost: x\r\nX-Big: "+value+"\r\n\r\n", "http://"+addr, nil)
	if res.Err != nil || string(res.Response.Body) != strconv.Itoa(size) {
		t.Errorf("Err = %+v, Body = %q, want %d", res.Err, res.Response.Body, size)
	}
}

func TestH2IsOffUnlessAsked(t *testing.T) {
	// 没打开选项时，请求行写着 HTTP/2 的请求仍按原文发出：代理等调用方依赖这一点。
	addr, got := startRawServer(t, func([]byte) []byte {
		return []byte("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
	})
	raw := "GET / HTTP/2\r\nHost: x\r\nConnection: close\r\n\r\n"
	res := send(t, raw, func(o *Options) { o.FallbackURL = "http://" + addr })
	if res.Err != nil || res.Response.Proto != "HTTP/1.1" {
		t.Fatalf("Err = %+v, Proto = %q", res.Err, res.Response.Proto)
	}
	select {
	case received := <-got:
		if string(received) != raw {
			t.Errorf("线上字节与原文不一致:\n got %q\nwant %q", received, raw)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("未收到服务端数据")
	}
}

func TestH2TimeoutsAndCancel(t *testing.T) {
	raw := "GET / HTTP/2\r\nHost: x\r\n\r\n"
	// 读完请求后一声不吭，直到对端关连接。
	silent := func(_ net.Conn, fr *http2.Framer) {
		_ = fr.WriteSettings()
		_ = h2Read(fr, &h2Seen{}, h2UntilRequestEnd)
		for {
			if _, err := fr.ReadFrame(); err != nil {
				return
			}
		}
	}
	addr := h2Accept(t, silent)

	res := sendH2(t, raw, "http://"+addr, func(o *Options) { o.HeaderTimeout = 300 * time.Millisecond })
	if res.Err == nil || res.Err.Code != "header_timeout" {
		t.Errorf("Err = %+v, want header_timeout", res.Err)
	}

	var opts Options
	opts.defaults()
	opts.HTTP2, opts.FallbackURL = true, "http://"+addr
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	res = (&Client{}).Send(ctx, []byte(raw), opts)
	if res.Err == nil || res.Err.Code != "canceled" {
		t.Errorf("Err = %+v, want canceled", res.Err)
	}

	// 响应头到了，正文声明了 100 字节却只来 7 个，然后没有下文。
	stalled := h2Accept(t, func(_ net.Conn, fr *http2.Framer) {
		_ = fr.WriteSettings()
		_ = h2Read(fr, &h2Seen{}, h2UntilRequestEnd)
		h2WriteHeaders(fr,
			hpack.HeaderField{Name: ":status", Value: "200"},
			hpack.HeaderField{Name: "content-length", Value: "100"})
		_ = fr.WriteData(h2StreamID, false, []byte("partial"))
		for {
			if _, err := fr.ReadFrame(); err != nil {
				return
			}
		}
	})
	res = sendH2(t, raw, "http://"+stalled, func(o *Options) { o.TotalTimeout = 400 * time.Millisecond })
	if res.Err == nil || res.Err.Code != "body_timeout" {
		t.Errorf("Err = %+v, want body_timeout", res.Err)
	}
	if res.Response == nil || res.Response.Status != 200 || string(res.Response.Body) != "partial" || !res.Response.Truncated {
		t.Errorf("超时前收到的部分 = %+v", res.Response)
	}
}
