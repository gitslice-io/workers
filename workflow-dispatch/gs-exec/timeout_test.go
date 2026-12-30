package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestArtifactClientTimeout(t *testing.T) {
	t.Run("default", func(t *testing.T) {
		t.Setenv("GS_RUN_ARTIFACT_TIMEOUT", "")
		if got := artifactClientTimeout(); got != 10*time.Minute {
			t.Fatalf("artifactClientTimeout() = %v, want %v", got, 10*time.Minute)
		}
	})

	t.Run("valid override", func(t *testing.T) {
		t.Setenv("GS_RUN_ARTIFACT_TIMEOUT", "3m30s")
		if got := artifactClientTimeout(); got != 3*time.Minute+30*time.Second {
			t.Fatalf("artifactClientTimeout() = %v, want 3m30s", got)
		}
	})

	for _, raw := range []string{"invalid", "0s", "-5s"} {
		t.Run("invalid_"+raw, func(t *testing.T) {
			t.Setenv("GS_RUN_ARTIFACT_TIMEOUT", raw)
			if got := artifactClientTimeout(); got != 10*time.Minute {
				t.Fatalf("artifactClientTimeout(%q) = %v, want %v", raw, got, 10*time.Minute)
			}
		})
	}
}

func TestRunHelperCLIArtifactTimeout(t *testing.T) {
	origBackoffs := retryBackoffs
	retryBackoffs = nil
	defer func() { retryBackoffs = origBackoffs }()

	var mu sync.Mutex
	var stored []byte

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(150 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		switch r.Method {
		case http.MethodPut:
			data, _ := io.ReadAll(r.Body)
			mu.Lock()
			stored = data
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"name":"index.scip.gz"}`))
		case http.MethodGet:
			mu.Lock()
			data := append([]byte(nil), stored...)
			mu.Unlock()
			_, _ = w.Write(data)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	src := filepath.Join(dir, "index.scip.gz")
	payload := []byte("scip-index-bytes")
	if err := os.WriteFile(src, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	t.Setenv("GITSLICE_BRIDGE_URL", srv.URL)

	// Tight timeout should trigger a client timeout error.
	t.Setenv("GS_RUN_ARTIFACT_TIMEOUT", "40ms")
	var out, errBuf bytes.Buffer
	err := runHelperCLI([]string{"artifact", "upload", "index.scip.gz", src}, &out, &errBuf)
	if err == nil {
		t.Fatal("expected artifact upload timeout error, got nil")
	}
	if !errors.Is(err, context.DeadlineExceeded) && !os.IsTimeout(err) {
		t.Fatalf("expected timeout error, got: %v", err)
	}

	// Generous timeout should allow both upload and download to complete.
	t.Setenv("GS_RUN_ARTIFACT_TIMEOUT", "2s")
	out.Reset()
	errBuf.Reset()
	if err := runHelperCLI([]string{"artifact", "upload", "index.scip.gz", src}, &out, &errBuf); err != nil {
		t.Fatalf("artifact upload with 2s timeout failed: %v", err)
	}

	dst := filepath.Join(dir, "downloaded.scip.gz")
	out.Reset()
	errBuf.Reset()
	if err := runHelperCLI([]string{"artifact", "download", "index.scip.gz", dst}, &out, &errBuf); err != nil {
		t.Fatalf("artifact download with 2s timeout failed: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("downloaded = (%q, %v), want %q", got, err, payload)
	}
}

func TestExecuteBootstrapUsesTransferClientForArchiveAndCaches(t *testing.T) {
	origBackoffs := retryBackoffs
	retryBackoffs = nil
	defer func() { retryBackoffs = origBackoffs }()

	archiveBytes := makeTarGz(t, map[string]string{"hello.txt": "ok"})
	var mu sync.Mutex
	var savedCache []byte

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/archive":
			time.Sleep(100 * time.Millisecond)
			w.Header().Set("Content-Type", "application/gzip")
			_, _ = w.Write(archiveBytes)
		case r.Method == http.MethodGet && r.URL.Path == "/cache/plan":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"caches":[{"key":"slow-v1","paths":["cache-dir"]}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/cache":
			time.Sleep(100 * time.Millisecond)
			http.Error(w, "miss", http.StatusNotFound)
		case r.Method == http.MethodPut && r.URL.Path == "/cache":
			time.Sleep(100 * time.Millisecond)
			data, _ := io.ReadAll(r.Body)
			mu.Lock()
			savedCache = data
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	// Metadata client has a shorter timeout (40ms) than the transfer endpoints (100ms),
	// so archive checkout, cache restore, and cache save must use transferClient.
	shortClient := &http.Client{Timeout: 40 * time.Millisecond}
	transferClient := &http.Client{Timeout: 2 * time.Second}

	root := t.TempDir()
	_ = os.Chmod(filepath.Dir(root), 0o755)
	_ = os.Chmod(root, 0o755)
	payload := &BootstrapPayload{
		Script:     "mkdir -p cache-dir && echo cached > cache-dir/item.txt",
		Checkout:   "folder",
		WorkingDir: ".",
		TimeoutMs:  5000,
	}
	outcome, code, err := executeBootstrap(context.Background(), shortClient, srv.URL, payload, execPaths{
		workRoot:       filepath.Join(root, "work"),
		runDir:         filepath.Join(root, "run"),
		secretDir:      filepath.Join(root, "secrets"),
		transferClient: transferClient,
	})
	if err != nil || outcome != "success" || code != 0 {
		t.Fatalf("executeBootstrap = (%q, %d, %v), want success", outcome, code, err)
	}
	mu.Lock()
	savedLen := len(savedCache)
	mu.Unlock()
	if savedLen == 0 {
		t.Fatal("expected slow cache save to complete using transferClient")
	}
}
