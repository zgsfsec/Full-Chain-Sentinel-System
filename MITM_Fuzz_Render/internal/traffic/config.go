// Package traffic captures project traffic in the gateway's network namespace.
// Its database, CA, and Unix control socket are separate from the manual proxy.
package traffic

import (
	"encoding/json"
	"errors"
	"os"
)

const CaptureGroup = 65529
const GatewayGroup = 65530
const LogGroup = 54321

type Config struct {
	Enabled              bool `json:"enabled"`
	RecordOtherProtocols bool `json:"recordOtherProtocols"`
	MaxCaptureMB         int  `json:"maxCaptureMb"`
	RetentionDays        int  `json:"retentionDays"`
	MaxStorageGB         int  `json:"maxStorageGb"`
}

func ReadConfig(path string) (Config, error) {
	c := Config{MaxCaptureMB: 2, RetentionDays: 30, MaxStorageGB: 10}
	data, err := os.ReadFile(path)
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(data, &c); err != nil {
		return c, err
	}
	if c.MaxCaptureMB < 1 || c.MaxCaptureMB > 32 || c.RetentionDays < 1 || c.RetentionDays > 3650 || c.MaxStorageGB < 1 || c.MaxStorageGB > 10240 {
		return c, errors.New("invalid traffic retention or capture limit")
	}
	return c, nil
}

type Note struct {
	Kind          string `json:"kind"`
	Source        string `json:"source,omitempty"`
	HTTPVersion   string `json:"httpVersion,omitempty"`
	State         string `json:"state,omitempty"`
	Reason        string `json:"reason,omitempty"`
	ReqTruncated  bool   `json:"reqTruncated,omitempty"`
	RespTruncated bool   `json:"respTruncated,omitempty"`
}

func noteJSON(n Note) string {
	data, _ := json.Marshal(n)
	return string(data)
}
