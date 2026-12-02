package store

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/chinaran404/replayd/internal/id"
)

// UpsertConnection persists bounded packet counters without retaining payloads.
// Only connection rows can be updated; HTTP records and blob references are immutable.
func (s *Store) UpsertConnection(ctx context.Context, f *Flow) error {
	if f.ID == "" {
		f.ID = id.New("con")
	}
	if f.TS == 0 {
		f.TS = s.now().UnixMilli()
	}
	project, err := s.DefaultProjectID(ctx)
	if err != nil {
		return err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err = s.db.ExecContext(ctx, `INSERT INTO flows(id, project_id, source, ts, method, scheme, host, port, path, req_headers, req_size, resp_size, duration_ms, note, created_at,resp_headers)
	 VALUES(?, ?, 'proxy', ?, 'CONNECTION', ?, ?, ?, '', '[]', ?, ?, ?, ?, ?, '[]')
	 ON CONFLICT(id) DO UPDATE SET req_size=excluded.req_size, resp_size=excluded.resp_size, duration_ms=excluded.duration_ms, note=excluded.note
	 WHERE flows.method='CONNECTION'`, f.ID, project, f.TS, f.Scheme, f.Host, f.Port, f.ReqSize, f.RespSize, f.DurationMS, f.Note, f.TS)
	return err
}

type TrafficStorage struct {
	UsedBytes int64 `json:"usedBytes"`
	Flows     int64 `json:"flows"`
}

func (s *Store) TrafficStorage(ctx context.Context) (TrafficStorage, error) {
	var usage TrafficStorage
	if err := s.db.QueryRowContext(ctx, "SELECT COALESCE(SUM(size),0) FROM blobs").Scan(&usage.UsedBytes); err != nil {
		return usage, err
	}
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM flows WHERE source='proxy'").Scan(&usage.Flows); err != nil {
		return usage, err
	}
	for _, name := range []string{"replayd.db", "replayd.db-wal"} {
		if info, err := os.Stat(filepath.Join(s.dataDir, name)); err == nil {
			usage.UsedBytes += info.Size()
		}
	}
	return usage, nil
}

// PruneTraffic removes the oldest records in batches and reclaims their blobs.
// Compaction is needed as SQLite otherwise retains freed pages indefinitely.
func (s *Store) PruneTraffic(ctx context.Context, days int, maxBytes int64) error {
	cutoff := s.now().Add(-time.Duration(days) * 24 * time.Hour).UnixMilli()
	changed := false
	for {
		usage, err := s.TrafficStorage(ctx)
		if err != nil {
			return err
		}
		query := "SELECT id FROM flows WHERE source='proxy' AND ts < ? ORDER BY ts,id LIMIT 256"
		args := []any{cutoff}
		var liveBytes int64
		if err := s.db.QueryRowContext(ctx, "SELECT COALESCE((SELECT SUM(size) FROM blobs),0) + (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) - (SELECT freelist_count FROM pragma_freelist_count) * (SELECT page_size FROM pragma_page_size)").Scan(&liveBytes); err != nil {
			return err
		}
		if liveBytes > maxBytes {
			batch := int64(1)
			if usage.Flows > 0 {
				average := liveBytes / usage.Flows
				if average > 0 {
					batch = (liveBytes - maxBytes) / average
				}
				if batch < 1 {
					batch = 1
				}
				if batch > 256 {
					batch = 256
				}
			}
			query = "SELECT id FROM flows WHERE source='proxy' ORDER BY ts,id LIMIT ?"
			args = []any{batch}
		}
		rows, err := s.db.QueryContext(ctx, query, args...)
		if err != nil {
			return err
		}
		var ids []string
		for rows.Next() {
			var value string
			if err := rows.Scan(&value); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, value)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		if len(ids) == 0 {
			if changed || usage.UsedBytes > maxBytes {
				s.writeMu.Lock()
				_, err = s.db.ExecContext(ctx, "VACUUM")
				if err == nil {
					_, err = s.db.ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)")
				}
				s.writeMu.Unlock()
				if err != nil {
					return fmt.Errorf("compact traffic database: %w", err)
				}
			}
			return nil
		}
		if _, err := s.DeleteProxyFlows(ctx, ids); err != nil {
			return err
		}
		changed = true
	}
}
