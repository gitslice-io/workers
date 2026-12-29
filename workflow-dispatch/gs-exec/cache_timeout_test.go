package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCacheRestoreRespectsAutomationTimeout(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/cache/plan" {
			close(started)
			select {
			case <-r.Context().Done():
			case <-release:
			}
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	defer close(release)
	root := t.TempDir()
	marker := filepath.Join(root, "script-ran")
	paths := execPaths{workRoot: filepath.Join(root, "work"), runDir: filepath.Join(root, "run"), secretDir: filepath.Join(root, "secrets")}
	payload := &BootstrapPayload{Script: "touch " + marker, TimeoutMs: 200}
	type result struct {
		outcome string
		code    int
		err     error
	}
	completed := make(chan result, 1)
	go func() {
		outcome, code, err := executeBootstrap(context.Background(), server.Client(), server.URL, payload, paths)
		completed <- result{outcome, code, err}
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("cache plan request did not start")
	}
	select {
	case got := <-completed:
		if got.outcome != "timed_out" || got.code != 124 || got.err == nil {
			t.Fatalf("got (%q, %d, %v), want timed_out", got.outcome, got.code, got.err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cache restore did not stop at the automation timeout")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("script should not run after timeout; stat error: %v", err)
	}
}
