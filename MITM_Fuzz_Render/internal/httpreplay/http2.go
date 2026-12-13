package httpreplay

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/http/httpguts"
	"golang.org/x/net/http2"
	"golang.org/x/net/http2/hpack"
)

// HTTP/2 是二进制分帧的，没有可以逐字节保真的"请求报文"。编辑器里仍是与 HTTP/1.1
// 相同的文本，由本文件把它搬到帧上：只改 HTTP/2 强制要求的部分（h2Fields），每一处
// 改动都以 Warning 报告；此外不增补、不排序、不合并。与 HTTP/1.1 路径一样，一次
// 请求用一条连接、一条流。
//
// 不用标准库的 http2.Transport：它把头放进 map（顺序会变），缺 User-Agent 时还会
// 自动补一个，这两点都与本引擎的第一原则相反。

const (
	h2Proto = "HTTP/2"
	// 这一条请求所用的流。
	h2StreamID = 1
	// 协议允许的最大窗口。接收方向一次开满，64MB 上限之内就不必再发 WINDOW_UPDATE。
	h2MaxWindow     = 1<<31 - 1
	h2DefaultWindow = 65535
	// 对端可选的最小 MAX_FRAME_SIZE，所以这个大小的帧总是合法。
	h2FrameSize      = 16384
	h2MaxHeaderBlock = 1 << 20
	// 压缩后的一个字节就是一个头，光靠块的大小限制不了数量。
	h2MaxFields = 4096
	h2TableSize = 4096
)

// h2Fields 把请求转成 HTTP/2 的头字段，顺序即发送顺序。
func h2Fields(req *Request, opts Options) ([]hpack.HeaderField, []Warning, *Error) {
	if strings.EqualFold(req.Method, "CONNECT") {
		return nil, nil, errCode("bad_request", "HTTP/2 不支持 CONNECT", false)
	}
	authority, hosts := "", 0
	for _, h := range req.Headers {
		if strings.EqualFold(h.Name, "Host") {
			hosts++
			if hosts == 1 {
				authority = h.Value
			}
		}
	}
	if hosts > 1 {
		return nil, nil, errCode("bad_request", "HTTP/2 请求只能有一个 Host", false)
	}
	hasAuthority := hosts == 1
	// 与 HTTP/1.1 路径一样：缺 Host 时按目标补上。
	if !hasAuthority && !opts.DisableAutoHost && req.URL.Host != "" {
		authority, hasAuthority = hostHeaderFor(req.URL), true
	}

	fields := []hpack.HeaderField{
		{Name: ":method", Value: req.Method},
		{Name: ":scheme", Value: req.URL.Scheme},
	}
	if hasAuthority {
		fields = append(fields, hpack.HeaderField{Name: ":authority", Value: authority})
	}
	fields = append(fields, hpack.HeaderField{Name: ":path", Value: h2Path(req)})

	var warns []Warning
	var dropped []string
	lowered, hasLength := false, false
	// 文本里的伪首部是"头名为空"的畸形行，解析时会被跳过；这里不能悄悄把它丢掉。
	head, _ := splitHead(req.Raw)
	for _, line := range splitLines(head)[1:] {
		if len(line) > 0 && line[0] == ':' {
			return nil, nil, errCode("bad_request", "伪首部由请求行和 Host 生成，不能手写: "+truncate(string(line), 40), false)
		}
	}
	for _, h := range req.Headers {
		name := strings.ToLower(h.Name)
		switch name {
		case "host":
			continue // 就是上面的 :authority
		case "transfer-encoding":
			return nil, nil, errCode("bad_request", "HTTP/2 没有 Transfer-Encoding：请去掉这个请求头，正文长度由 Content-Length 说明", false)
		case "connection", "keep-alive", "proxy-connection", "upgrade":
			// 连接级的头在 HTTP/2 里没有含义，带上即为畸形请求。
			if !slices.Contains(dropped, name) {
				dropped = append(dropped, name)
			}
			continue
		case "content-length":
			hasLength = true
		}
		if !httpguts.ValidHeaderFieldName(name) {
			return nil, nil, errCode("bad_request", "HTTP/2 带不了这个请求头，头名含非法字符: "+truncate(h.Name, 40), false)
		}
		if !httpguts.ValidHeaderFieldValue(h.Value) {
			return nil, nil, errCode("bad_request", "HTTP/2 带不了请求头 "+truncate(name, 40)+"，头值含 CR、LF 或 NUL", false)
		}
		lowered = lowered || name != h.Name
		fields = append(fields, hpack.HeaderField{Name: name, Value: h.Value})
	}
	// 与 HTTP/1.1 路径的增补规则相同：有正文却没有长度时补 Content-Length。
	if !hasLength && len(req.Body) > 0 && !opts.DisableAutoCL {
		fields = append(fields, hpack.HeaderField{Name: "content-length", Value: strconv.Itoa(len(req.Body))})
	}
	if len(dropped) > 0 {
		warns = append(warns, Warning{
			Code:    "h2_connection_header",
			Message: "HTTP/2 不发送连接级请求头，已去掉: " + strings.Join(dropped, "、"),
		})
	}
	if lowered {
		warns = append(warns, Warning{Code: "h2_lowercase", Message: "HTTP/2 要求请求头名为小写，已转换"})
	}
	return fields, warns, nil
}

// h2Path 是作为 :path 的 request-target：origin-form 按原文，absolute-form 去掉协议和主机。
func h2Path(req *Request) string {
	at := strings.Index(req.Target, "://")
	if at < 0 {
		return req.Target
	}
	rest := req.Target[at+3:]
	if cut := strings.IndexAny(rest, "/?"); cut >= 0 {
		return rest[cut:]
	}
	return "/"
}

// sendHTTP2 用一条 HTTP/2 连接发出请求并读回响应。明文直接发 h2c 前言（不走
// Upgrade），TLS 时 ALPN 只报 h2。
func (c *Client) sendHTTP2(ctx context.Context, req *Request, target Target, address string, opts Options, start time.Time) Result {
	res := Result{Request: req}
	fields, warns, ferr := h2Fields(req, opts)
	if ferr == nil {
		// HTTP 代理转发明文请求靠的是请求行里的绝对地址，HTTP/2 的 :path 没有这个形式。
		if viaHTTPProxy, _ := usingHTTPProxy(opts, target); viaHTTPProxy {
			ferr = errCode("bad_request", "HTTP/2 不能经 HTTP 代理转发明文请求：请直连、改用 SOCKS5，或把请求行改回 HTTP/1.1", false)
		}
	}
	if ferr != nil {
		// 请求没有发出，解析阶段那些"按原文发送"的提示对它不成立。
		req.Warnings = nil
		res.Err = ferr
		res.Timings.TotalMS = msSince(start)
		return res
	}
	req.Warnings = append(req.Warnings, warns...)

	conn, connectMS, perr := c.dial(ctx, address, target, opts)
	if perr != nil {
		res.Err = perr
		res.Timings.TotalMS = msSince(start)
		return res
	}
	defer func() { _ = conn.Close() }()
	res.Timings.ConnectMS = connectMS

	if target.Scheme == "https" {
		tlsConn, tlsMS, terr := c.upgradeTLS(ctx, conn, target, opts, "h2")
		if terr != nil {
			res.Err = terr
			res.Timings.TotalMS = msSince(start)
			return res
		}
		conn = tlsConn
		res.Timings.TLSMS = tlsMS
		// 一次 TLS 握手只定一种协议。不是 h2 就只能按 HTTP/1.1 发，而那不是请求要的。
		if negotiated := tlsConn.ConnectionState().NegotiatedProtocol; negotiated != "h2" {
			if negotiated == "" {
				negotiated = "未协商"
			}
			res.Err = errCode("tls_alpn", "目标未启用 HTTP/2：TLS 的 ALPN 协商结果是 "+negotiated, true)
			res.Timings.TotalMS = msSince(start)
			return res
		}
	}

	stopCancel := context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Now()) })
	defer stopCancel()

	tap := &tapReader{r: conn}
	h := &h2Conn{
		conn:         conn,
		fr:           http2.NewFramer(conn, tap),
		decoded:      &h2Headers{},
		streamWindow: h2DefaultWindow,
		connWindow:   h2DefaultWindow,
	}
	h.dec = hpack.NewDecoder(h2TableSize, h.decoded.add)
	h.dec.SetMaxStringLength(maxHeaderLine)

	if ctx.Err() != nil {
		res.Err = errCode("canceled", "已取消", true)
		res.Timings.TotalMS = msSince(start)
		return res
	}
	// 前言之后紧跟自己的 SETTINGS：不要服务端推送，头表保持默认大小（解码端的上限），
	// 接收窗口开到最大。
	if werr := h.write(func() error {
		if _, err := conn.Write([]byte(http2.ClientPreface)); err != nil {
			return err
		}
		if err := h.fr.WriteSettings(
			http2.Setting{ID: http2.SettingEnablePush, Val: 0},
			http2.Setting{ID: http2.SettingHeaderTableSize, Val: h2TableSize},
			http2.Setting{ID: http2.SettingInitialWindowSize, Val: h2MaxWindow},
		); err != nil {
			return err
		}
		return h.fr.WriteWindowUpdate(0, h2MaxWindow-h2DefaultWindow)
	}); werr != nil {
		res.Err = classifyError(werr, "write")
		res.Timings.TotalMS = msSince(start)
		return res
	}

	resp, ttfbMS, rerr := c.h2Exchange(ctx, h, tap, req, fields, opts)
	res.Response = resp
	res.Timings.TTFBMS = ttfbMS
	res.ResponseBytes = tap.count
	res.Err = rerr
	res.Timings.TotalMS = msSince(start)
	return res
}

// h2Conn 是一条 HTTP/2 连接上的读写状态。
type h2Conn struct {
	conn net.Conn
	fr   *http2.Framer
	dec  *hpack.Decoder
	// 解码器交出的最近一个头块。
	decoded *h2Headers
	// 发送窗口，按对端的通告增减。
	streamWindow int64
	connWindow   int64
}

func (h *h2Conn) write(frame func() error) error {
	_ = h.conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
	return frame()
}

// writeHeaders 发出 HEADERS，头块超过一帧时接 CONTINUATION。
func (h *h2Conn) writeHeaders(fields []hpack.HeaderField, endStream bool) error {
	var block bytes.Buffer
	enc := hpack.NewEncoder(&block)
	for _, f := range fields {
		if err := enc.WriteField(f); err != nil {
			return err
		}
	}
	fragment := block.Bytes()
	first := fragment[:min(h2FrameSize, len(fragment))]
	rest := fragment[len(first):]
	if err := h.fr.WriteHeaders(http2.HeadersFrameParam{
		StreamID:      h2StreamID,
		BlockFragment: first,
		EndStream:     endStream,
		EndHeaders:    len(rest) == 0,
	}); err != nil {
		return err
	}
	for len(rest) > 0 {
		chunk := rest[:min(h2FrameSize, len(rest))]
		rest = rest[len(chunk):]
		if err := h.fr.WriteContinuation(h2StreamID, len(rest) == 0, chunk); err != nil {
			return err
		}
	}
	return nil
}

// h2Headers 收集头解码器交出的字段，数量有上限：压缩后的一个字节就是一个头。
type h2Headers struct {
	fields []Header
}

func (h *h2Headers) add(f hpack.HeaderField) {
	if len(h.fields) < h2MaxFields {
		h.fields = append(h.fields, Header{Name: f.Name, Value: f.Value})
	}
}

// h2Exchange 在一条流上写完请求并读回响应。响应可能只收到一部分，此时它与错误
// 一起返回。
func (c *Client) h2Exchange(ctx context.Context, h *h2Conn, tap *tapReader, req *Request, fields []hpack.HeaderField, opts Options) (*Response, int64, *Error) {
	var (
		block     bytes.Buffer
		goAway    *http2.GoAwayFrame
		reset     http2.ErrCode
		hasReset  bool
		body      []byte
		headers   []Header
		status    int
		answered  bool // 最终的响应头已到
		ended     bool // 对端结束了这条流
		truncated bool
		ttfbStart = time.Now()
		ttfb      int64
		deadline  time.Time
	)
	captured := h.decoded

	view := func() *Response {
		if !answered {
			return nil
		}
		resp := &Response{Proto: h2Proto, Status: status, Reason: http.StatusText(status), Headers: headers, Body: body}
		resp.Truncated = truncated || !ended
		// HTTP/2 没有可以原样保留的线上字节，报文视图是解码后的样子。
		resp.Raw = h2RawText(resp)
		resp.RawSize = int64(len(resp.Raw))
		return resp
	}
	decode := func() *Error {
		captured.fields = nil
		// DecodeFull 会换掉收集函数，数量上限就管不住了，所以用 Write。
		if _, derr := h.dec.Write(block.Bytes()); derr != nil {
			return errCode("protocol", "响应头无法按 HPACK 解码: "+derr.Error(), false)
		}
		if answered {
			// 响应头之后再来一个头块，是它的 trailer。
			headers = append(headers, captured.fields...)
			return nil
		}
		status, headers = 0, nil
		for _, f := range captured.fields {
			if f.Name == ":status" {
				code, err := strconv.Atoi(f.Value)
				if err != nil || code < 100 || code > 999 {
					return errCode("protocol", "响应的 :status 无效: "+truncate(f.Value, 20), false)
				}
				status = code
				continue
			}
			headers = append(headers, f)
		}
		switch {
		case status == 0:
			return errCode("protocol", "响应缺少 :status", false)
		case status/100 == 1 && !ended:
			return nil // 1xx 只是预告，真正的响应在后面
		}
		answered = true
		ttfb = msSince(ttfbStart)
		deadline = time.Now().Add(opts.TotalTimeout)
		return nil
	}

	// 正文分两个变量：发出去的是请求的，body 收的是响应的。
	outgoing, sent := req.Body, 0
	sentAll := len(outgoing) == 0
	if sentAll {
		deadline = time.Now().Add(opts.TotalTimeout)
	}
	if werr := h.write(func() error { return h.writeHeaders(fields, sentAll) }); werr != nil {
		return nil, 0, classifyError(werr, "write")
	}

	for !ended && !truncated && !hasReset {
		// 窗口够就发正文，一帧一帧地发；窗口用完或已发完，就去读对端的帧。
		// 对端提前给出响应后不再发剩下的正文：它已经不读这条流了。
		if !sentAll && !answered {
			n := min(h2FrameSize, len(outgoing)-sent)
			if room := min(h.streamWindow, h.connWindow); int64(n) > room {
				n = int(max(room, 0))
			}
			if n > 0 {
				sent += n
				sentAll = sent == len(outgoing)
				h.streamWindow -= int64(n)
				h.connWindow -= int64(n)
				chunk, last := outgoing[sent-n:sent], sentAll
				if werr := h.write(func() error { return h.fr.WriteData(h2StreamID, last, chunk) }); werr != nil {
					return nil, 0, classifyError(werr, "write")
				}
				if last {
					ttfbStart = time.Now()
					deadline = time.Now().Add(opts.TotalTimeout)
				}
				continue
			}
		}
		limit := time.Now().Add(opts.HeaderTimeout)
		if answered {
			limit = deadline
		} else if sentAll && deadline.Before(limit) {
			limit = deadline
		}
		_ = h.conn.SetReadDeadline(limit)
		frame, rerr := h.fr.ReadFrame()
		if rerr != nil {
			state := h2State{answered: answered, sending: !sentAll && !answered, goAway: goAway}
			return view(), ttfb, c.h2ReadError(ctx, h, tap, rerr, state)
		}

		var fragment []byte
		complete := false
		switch f := frame.(type) {
		case *http2.SettingsFrame:
			if f.IsAck() {
				continue
			}
			_ = f.ForeachSetting(func(s http2.Setting) error {
				// 这个设置换掉的是所有流的初始窗口，已打开的流按差值增减。
				if s.ID == http2.SettingInitialWindowSize {
					h.streamWindow += int64(s.Val) - h2DefaultWindow
				}
				return nil
			})
			if werr := h.write(h.fr.WriteSettingsAck); werr != nil {
				return nil, 0, classifyError(werr, "write")
			}
		case *http2.PingFrame:
			if f.IsAck() {
				continue
			}
			if werr := h.write(func() error { return h.fr.WritePing(true, f.Data) }); werr != nil {
				return nil, 0, classifyError(werr, "write")
			}
		case *http2.WindowUpdateFrame:
			if f.StreamID == 0 {
				h.connWindow += int64(f.Increment)
			} else if f.StreamID == h2StreamID {
				h.streamWindow += int64(f.Increment)
			} else {
				continue
			}
			if f.Increment == 0 || h.connWindow > h2MaxWindow || h.streamWindow > h2MaxWindow {
				return view(), ttfb, errCode("protocol", "目标的 WINDOW_UPDATE 不合法：增量为 0，或超出了流量控制窗口", false)
			}
		case *http2.GoAwayFrame:
			goAway = f
			if f.LastStreamID < h2StreamID && !answered {
				return view(), ttfb, &Error{
					Code:      "protocol",
					Message:   "服务端在处理这个请求之前关闭了连接（GOAWAY " + f.ErrCode.String() + "）",
					Detail:    truncate(strings.TrimSpace(string(f.DebugData())), 200),
					Retryable: true,
				}
			}
		case *http2.HeadersFrame:
			if f.StreamID == h2StreamID {
				block.Reset()
				ended = f.StreamEnded()
				fragment, complete = f.HeaderBlockFragment(), f.HeadersEnded()
			}
		case *http2.ContinuationFrame:
			if f.StreamID == h2StreamID {
				fragment, complete = f.HeaderBlockFragment(), f.HeadersEnded()
			}
		case *http2.DataFrame:
			if f.StreamID != h2StreamID {
				continue
			}
			data := f.Data()
			if room := opts.MaxResponseBytes - int64(len(body)); int64(len(data)) > room {
				body = append(body, data[:max(room, 0)]...)
				truncated = true
			} else {
				body = append(body, data...)
			}
			ended = f.StreamEnded()
		case *http2.RSTStreamFrame:
			if f.StreamID == h2StreamID {
				reset, hasReset = f.ErrCode, true
			}
		}
		if fragment == nil {
			continue
		}
		if block.Len()+len(fragment) > h2MaxHeaderBlock {
			return view(), ttfb, errCode("protocol", "响应头超过 1MB 上限", false)
		}
		block.Write(fragment)
		if complete {
			if derr := decode(); derr != nil {
				return view(), ttfb, derr
			}
		}
	}

	if hasReset {
		return view(), ttfb, errCode("protocol", "请求被服务端重置：RST_STREAM "+reset.String(), true)
	}
	return view(), ttfb, nil
}

// h2State 是连接中断时这次交换进行到了哪一步。
type h2State struct {
	answered bool
	// 请求正文还没发完，在等对端放开发送窗口。
	sending bool
	goAway  *http2.GoAwayFrame
}

// h2ReadError 把读帧失败翻译成引擎错误。
func (c *Client) h2ReadError(ctx context.Context, h *h2Conn, tap *tapReader, err error, state h2State) *Error {
	if ctx.Err() != nil {
		return errCode("canceled", "已取消", true)
	}
	// 对端答的不是 HTTP/2：帧头的位置上是 "HTTP/…"。读帧器这时报的是帧过大，
	// 或者把整段应答当成帧体去读、读到连接关闭——两种错都不必分辨，看开头就够了。
	if line := c.h2ReplyLine(h.conn, tap); line != "" {
		return &Error{Code: "protocol", Message: "目标没有按 HTTP/2 应答", Detail: truncate(line, 200), Retryable: true}
	}
	// 对端带着没读完的数据关连接时，TCP 送来的是 RST 而不是干净的 EOF，含义相同。
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, syscall.ECONNRESET) {
		if !state.answered {
			if state.goAway != nil {
				return errCode("protocol", "连接被服务端关闭，未收到响应（GOAWAY "+state.goAway.ErrCode.String()+"）", true)
			}
			return errCode("protocol", "连接被对端关闭（未收到响应）", true)
		}
		return errCode("body_incomplete", "响应未完整接收：对端提前关闭连接", false)
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		switch {
		case state.sending:
			return errCode("conn_timeout", "等待服务端放开发送窗口超时，请求正文未发完", true)
		case state.answered:
			return errCode("body_timeout", "响应体读取超时", true)
		default:
			return errCode("header_timeout", "已发送请求，但对端未在期限内返回响应首字节", true)
		}
	}
	if errors.Is(err, http2.ErrFrameTooLarge) {
		return errCode("protocol", "目标没有按 HTTP/2 通信：收到的帧超过 16KB 上限", true)
	}
	var connErr http2.ConnectionError
	if errors.As(err, &connErr) {
		return errCode("protocol", "目标没有按 HTTP/2 通信（"+http2.ErrCode(connErr).String()+"）", true)
	}
	var streamErr http2.StreamError
	if errors.As(err, &streamErr) {
		return errCode("protocol", "HTTP/2 流错误: "+streamErr.Code.String(), true)
	}
	return errCode("conn_failed", "连接中断: "+err.Error(), true)
}

// h2ReplyLine 取出一个不是 HTTP/2 的应答的首行，用于报错。读帧器已经读走了帧头
// 这 9 个字节，它们留在 tap 里。
func (c *Client) h2ReplyLine(conn net.Conn, tap *tapReader) string {
	if !bytes.HasPrefix(tap.buf, []byte("HTTP/")) {
		return ""
	}
	_ = conn.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	chunk := make([]byte, 512)
	for len(tap.buf) < len(chunk) {
		n, err := conn.Read(chunk[:len(chunk)-len(tap.buf)])
		tap.buf = append(tap.buf, chunk[:n]...)
		if err != nil || bytes.IndexByte(tap.buf, '\n') >= 0 {
			break
		}
	}
	line := tap.buf
	if at := bytes.IndexByte(line, '\n'); at >= 0 {
		line = line[:at]
	}
	return strings.TrimRight(string(line), "\r")
}

// h2RawText 是响应在"报文"视图里的样子：状态行、头、空行、正文。
func h2RawText(resp *Response) []byte {
	var b bytes.Buffer
	fmt.Fprintf(&b, "%s %03d %s\r\n", resp.Proto, resp.Status, resp.Reason)
	for _, h := range resp.Headers {
		b.WriteString(h.Name)
		b.WriteString(": ")
		b.WriteString(h.Value)
		b.WriteString("\r\n")
	}
	b.WriteString("\r\n")
	b.Write(resp.Body)
	return b.Bytes()
}

// tapReader 记下从连接读到的字节数，并保留开头的一段：应答不是 HTTP/2 时，
// 报错里才能说出它是什么。
type tapReader struct {
	r     io.Reader
	buf   []byte
	count int64
}

func (t *tapReader) Read(p []byte) (int, error) {
	n, err := t.r.Read(p)
	t.count += int64(n)
	if room := 1024 - len(t.buf); room > 0 {
		t.buf = append(t.buf, p[:min(n, room)]...)
	}
	return n, err
}
