package store

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"
)

func TestTrafficFiltersUseCompositeIndexes(t *testing.T) {
	s, err := Open(context.Background(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, item := range []struct{ where, index string }{
		{"scheme='https'", "idx_flows_source_scheme_order"},
		{"method='GET'", "idx_flows_source_method_order"},
		{"status=200", "idx_flows_source_status_order"},
	} {
		rows, err := s.db.Query("EXPLAIN QUERY PLAN SELECT id FROM flows WHERE source='proxy' AND " + item.where + " AND ts<1000 ORDER BY ts DESC,id DESC LIMIT 50")
		if err != nil {
			t.Fatal(err)
		}
		var plan string
		for rows.Next() {
			var id, parent, unused int
			var detail string
			if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
				t.Fatal(err)
			}
			plan += detail
		}
		rows.Close()
		if !strings.Contains(plan, item.index) || strings.Contains(plan, "TEMP B-TREE") {
			t.Fatal("filter did not use ordered index", plan)
		}
	}
}

func TestTrafficRetentionReclaimsBlobsAndPreservesFreshRecords(t *testing.T) {
	ctx := context.Background()
	s, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, f := range []*Flow{
		{Source: "proxy", TS: time.Now().Add(-31 * 24 * time.Hour).UnixMilli(), Method: "GET", Host: "old.test", ReqRaw: []byte("old request")},
		{Source: "proxy", Method: "GET", Host: "fresh.test", ReqRaw: []byte("fresh request")},
	} {
		if err := s.InsertFlow(ctx, f); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.PruneTraffic(ctx, 30, 1<<30); err != nil {
		t.Fatal(err)
	}
	rows, _, err := s.ListFlows(ctx, Filter{Source: "proxy"})
	if err != nil || len(rows) != 1 || rows[0].Host != "fresh.test" {
		t.Fatalf("wrong retained flows: %v %v", rows, err)
	}
	var blobs int
	if err := s.db.QueryRow("SELECT COUNT(*) FROM blobs").Scan(&blobs); err != nil || blobs != 1 {
		t.Fatalf("blobs not reclaimed: %d %v", blobs, err)
	}
}

func TestTrafficStorageLimitKeepsNewestAndReclaimsWAL(t *testing.T) {
	ctx := context.Background()
	s, err := Open(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for i := 0; i < 12; i++ {
		if err := s.InsertFlow(ctx, &Flow{Source: "proxy", TS: time.Now().UnixMilli() + int64(i), Method: "GET", Host: "size.test", ReqRaw: bytes.Repeat([]byte{byte(i)}, 100000)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.PruneTraffic(ctx, 30, 500000); err != nil {
		t.Fatal(err)
	}
	usage, err := s.TrafficStorage(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if usage.UsedBytes > 500000 {
		t.Fatalf("disk usage not reclaimed: %+v", usage)
	}
	rows, _, err := s.ListFlows(ctx, Filter{Source: "proxy"})
	if err != nil || len(rows) == 0 {
		t.Fatalf("newest records were not retained: %v %v", rows, err)
	}
	latest, err := s.GetFlow(ctx, rows[0].ID, true)
	if err != nil || !bytes.Equal(latest.ReqRaw, bytes.Repeat([]byte{11}, 100000)) {
		t.Fatalf("newest payload was lost: %v", err)
	}
}
