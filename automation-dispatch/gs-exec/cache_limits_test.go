package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"fmt"
	"strings"
	"testing"
)

func cacheArchiveForLimits(t *testing.T, bodies []string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for i, body := range bodies {
		if err := tw.WriteHeader(&tar.Header{Name: fmt.Sprintf("rel/%d", i), Mode: 0o600, Size: int64(len(body))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestCacheArchiveExtractionLimits(t *testing.T) {
	archive := cacheArchiveForLimits(t, []string{"1234", "5678"})
	for _, tc := range []struct {
		name  string
		files int
		bytes int64
		want  string
	}{
		{name: "within limits", files: 2, bytes: 8},
		{name: "too many entries", files: 1, bytes: 8, want: "exceeds 1 entries"},
		{name: "too many expanded bytes", files: 2, bytes: 7, want: "exceeds 7 bytes uncompressed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := extractCacheArchiveWithLimits(bytes.NewReader(archive), t.TempDir(), []string{"."}, nil, tc.files, tc.bytes)
			if tc.want == "" && err != nil {
				t.Fatal(err)
			}
			if tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)) {
				t.Fatalf("got %v, want %q", err, tc.want)
			}
		})
	}
}
