-- Protocol and method filters keep cursor ordering without temporary sorting.
CREATE INDEX idx_flows_source_scheme_order ON flows(source, scheme, ts DESC, id DESC);
CREATE INDEX idx_flows_source_method_order ON flows(source, method, ts DESC, id DESC);
CREATE INDEX idx_flows_source_status_order ON flows(source, status, ts DESC, id DESC);
