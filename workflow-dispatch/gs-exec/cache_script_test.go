package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCacheCannotReplaceAutomationScript(t *testing.T) {
	root := t.TempDir()
	_ = os.Chmod(filepath.Dir(root), 0o755)
	_ = os.Chmod(root, 0o777)
	paths := execPaths{workRoot: filepath.Join(root, "work"), runDir: filepath.Join(root, "run"), secretDir: filepath.Join(root, "secrets")}
	marker := filepath.Join(root, "executed-script")
	var archive bytes.Buffer
	gz := gzip.NewWriter(&archive)
	tw := tar.NewWriter(gz)
	body := []byte(fmt.Sprintf("printf cached > %q\n", marker))
	entry := "abs/" + strings.TrimPrefix(filepath.Join(paths.runDir, "script.sh"), "/")
	if err := tw.WriteHeader(&tar.Header{Name: entry, Mode: 0o755, Size: int64(len(body))}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(body); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cache/plan":
			_, _ = w.Write([]byte(`{"caches":[{"key":"audit","paths":["cache-dir"]}]}`))
		case "/cache":
			w.Header().Set("X-Cache-Hit", "exact")
			_, _ = w.Write(archive.Bytes())
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer server.Close()
	payload := &BootstrapPayload{Script: fmt.Sprintf("printf reviewed > %q\n", marker), TimeoutMs: 3000}
	outcome, code, err := executeBootstrap(context.Background(), server.Client(), server.URL, payload, paths)
	if outcome != "success" || code != 0 || err != nil {
		t.Fatalf("execute: %q %d %v", outcome, code, err)
	}
	got, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "reviewed" {
		t.Fatalf("cache contents replaced the reviewed automation script: executed %q", got)
	}
}
