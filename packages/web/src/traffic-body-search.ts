/** Registered only for traffic body queries; scan one saved message at a time. */
export const HOST_TRAFFIC_SEARCH = `
const fs = require('node:fs');
const pathModule = require('node:path');
const zlib = require('node:zlib');
function trafficBodyContains(sha, needle) {
  if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha)) return 0;
  const file = pathModule.join(pathModule.dirname(path), 'blobs', sha.slice(0,2), sha.slice(2,4), sha);
  let raw;
  try { if (fs.statSync(file).size > 32 * 1024 * 1024) return 0; raw = fs.readFileSync(file); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  const end = raw.indexOf('\\r\\n\\r\\n');
  if (end < 0) return 0;
  const headers = raw.subarray(0,end).toString('latin1');
  let body = raw.subarray(end+4);
  const encoding = /^content-encoding:\\s*([^\\r\\n]+)/im.exec(headers)?.[1].trim().toLowerCase();
  try {
    const options = { maxOutputLength: 32 * 1024 * 1024 };
    if (encoding === 'gzip') body = zlib.gunzipSync(body, options);
    else if (encoding === 'deflate') body = zlib.inflateSync(body, options);
    else if (encoding === 'br') body = zlib.brotliDecompressSync(body, options);
  } catch { return 0; }
  return body.toString('utf8').toLowerCase().includes(String(needle).toLowerCase()) ? 1 : 0;
}
if (typeof db.function === 'function') db.function('sentinel_body_contains', trafficBodyContains);
else {
  // Bun's SQLite has no function registration. A connection-local temp table
  // gives the same predicate without modifying the read-only capture database.
  const first = queries.find(q => q.sql.includes('sentinel_body_contains'));
  const position = (first.sql.slice(0, first.sql.indexOf('sentinel_body_contains')).match(/\\?/g) || []).length;
  const needle = first.params[position];
  db.exec('CREATE TEMP TABLE traffic_body_matches(id TEXT PRIMARY KEY)');
  let after = 0;
  while (true) {
    const rows = db.prepare("SELECT rowid AS cursor, id, req_raw_sha, resp_raw_sha FROM flows WHERE source='proxy' AND rowid>? ORDER BY rowid LIMIT 64").all(after);
    if (!rows.length) break;
    for (const row of rows) {
      if (trafficBodyContains(row.req_raw_sha, needle) || trafficBodyContains(row.resp_raw_sha, needle)) db.prepare('INSERT INTO traffic_body_matches VALUES (?)').run(row.id);
      after = row.cursor;
    }
  }
  queries = queries.map(q => {
    if (!q.sql.includes('sentinel_body_contains')) return q;
    const position = (q.sql.slice(0,q.sql.indexOf('sentinel_body_contains')).match(/\\?/g) || []).length;
    const params = q.params.slice(); params.splice(position,2);
    return { sql: q.sql.replace(/sentinel_body_contains\\(req_raw_sha, \\?\\) = 1 OR sentinel_body_contains\\(resp_raw_sha, \\?\\) = 1/g, 'id IN (SELECT id FROM traffic_body_matches)'), params };
  });
}
`;

export const PYTHON_TRAFFIC_SEARCH = `
import pathlib, re, gzip, zlib, io
def traffic_body_contains(sha, needle):
    if not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha):
        return 0
    file = pathlib.Path("/traffic/data/blobs") / sha[:2] / sha[2:4] / sha
    try:
        if file.stat().st_size > 32 * 1024 * 1024:
            return 0
        raw = file.read_bytes()
    except FileNotFoundError:
        return 0
    headers, separator, body = raw.partition(b"\\r\\n\\r\\n")
    if not separator:
        return 0
    encoding = re.search(br"(?im)^content-encoding:\\s*([^\\r\\n]+)", headers)
    encoding = encoding[1].strip().lower() if encoding else b""
    try:
        if encoding == b"gzip":
            with gzip.GzipFile(fileobj=io.BytesIO(body)) as stream:
                body = stream.read(32 * 1024 * 1024 + 1)
        elif encoding == b"deflate":
            body = zlib.decompressobj().decompress(body, 32 * 1024 * 1024 + 1)
        elif encoding == b"br":
            import ctypes, ctypes.util
            library = ctypes.CDLL(ctypes.util.find_library("brotlidec"))
            decode = library.BrotliDecoderDecompress
            decode.argtypes = [ctypes.c_size_t, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p]
            decode.restype = ctypes.c_int
            output = ctypes.create_string_buffer(32 * 1024 * 1024)
            size = ctypes.c_size_t(len(output))
            if decode(len(body), body, ctypes.byref(size), output) != 1:
                return 0
            body = output.raw[:size.value]
    except (OSError, EOFError, ValueError, AttributeError, zlib.error):
        return 0
    return int(len(body) <= 32 * 1024 * 1024 and str(needle).lower() in body.decode("utf8", errors="replace").lower())
connection.create_function("sentinel_body_contains", 2, traffic_body_contains)
`;
