package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestArtifactCLIUploadDownloadListAndSHA256Check(t *testing.T) {
	stored := map[string][]byte{}
	sums := map[string]string{}
	tamperNext := false

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/artifacts/"):
			name := strings.TrimPrefix(r.URL.Path, "/artifacts/")
			data, _ := io.ReadAll(r.Body)
			sum := sha256.Sum256(data)
			hexSum := hex.EncodeToString(sum[:])
			stored[name] = data
			sums[name] = hexSum
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"name":"` + name + `","sha256":"` + hexSum + `"}`))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/artifacts/"):
			name := strings.TrimPrefix(r.URL.Path, "/artifacts/")
			data, ok := stored[name]
			if !ok {
				http.Error(w, "not found", http.StatusNotFound)
				return
			}
			if tamperNext {
				w.Header().Set("X-Artifact-SHA256", "0000000000000000000000000000000000000000000000000000000000000000")
			} else {
				w.Header().Set("X-Artifact-SHA256", sums[name])
			}
			_, _ = w.Write(data)
		case r.Method == http.MethodGet && r.URL.Path == "/artifacts":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"artifacts":[{"name":"server-bin"}]}`))
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	src := filepath.Join(dir, "server-bin")
	want := []byte("elf-binary-payload-12345")
	if err := os.WriteFile(src, want, 0o755); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	if err := runArtifactCLI(srv.Client(), srv.URL, []string{"upload", "server-bin", src}, &stdout, &stderr); err != nil {
		t.Fatalf("upload: %v", err)
	}

	dst := filepath.Join(dir, "out", "server-bin")
	stdout.Reset()
	if err := runArtifactCLI(srv.Client(), srv.URL, []string{"download", "server-bin", dst}, &stdout, &stderr); err != nil {
		t.Fatalf("download: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("downloaded bytes = %q (%v), want %q", got, err, want)
	}

	// Tampered SHA-256 must fail and leave no corrupt file.
	tamperNext = true
	badDst := filepath.Join(dir, "out", "corrupt-bin")
	if err := runArtifactCLI(srv.Client(), srv.URL, []string{"download", "server-bin", badDst}, &stdout, &stderr); err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("expected sha256 mismatch error, got %v", err)
	}
	if _, err := os.Stat(badDst); !os.IsNotExist(err) {
		t.Fatalf("corrupt artifact file should not exist")
	}

	stdout.Reset()
	if err := runArtifactCLI(srv.Client(), srv.URL, []string{"list"}, &stdout, &stderr); err != nil || !strings.Contains(stdout.String(), "server-bin") {
		t.Fatalf("list = (%q, %v)", stdout.String(), err)
	}
}

func TestCacheRestoreSaveAndPostFinishRetry(t *testing.T) {
	origBackoffs := retryBackoffs
	retryBackoffs = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}
	defer func() { retryBackoffs = origBackoffs }()

	savedCaches := map[string][]byte{}
	var finishCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/cache/plan":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"caches":[{"key":"go-v1","restore_keys":["go-"],"paths":["cache-dir"]}]}`))
		case r.Method == http.MethodPut && r.URL.Path == "/cache":
			data, _ := io.ReadAll(r.Body)
			savedCaches[r.URL.Query().Get("key")] = data
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/cache":
			key := r.URL.Query().Get("key")
			if data, ok := savedCaches[key]; ok {
				w.Header().Set("X-Cache-Hit", "exact")
				w.Header().Set("X-Cache-Key", key)
				_, _ = w.Write(data)
				return
			}
			http.Error(w, "miss", http.StatusNotFound)
		case r.Method == http.MethodPost && r.URL.Path == "/finish":
			if finishCalls.Add(1) < 3 {
				http.Error(w, "restarting", http.StatusBadGateway)
				return
			}
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	work1 := t.TempDir()
	var logs []string
	logFn := func(msg string) { logs = append(logs, msg) }
	caches, exact := restoreCaches(context.Background(), srv.Client(), srv.URL, work1, logFn)
	if len(caches) != 1 || exact["go-v1"] {
		t.Fatalf("first restore = (%+v, %+v), want miss", caches, exact)
	}
	if err := os.MkdirAll(filepath.Join(work1, "cache-dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work1, "cache-dir", "mod.txt"), []byte("cached-data"), 0o644); err != nil {
		t.Fatal(err)
	}
	saveCaches(context.Background(), srv.Client(), srv.URL, work1, caches, exact, logFn)
	if len(savedCaches["go-v1"]) == 0 {
		t.Fatalf("expected cache archive to be saved")
	}

	work2 := t.TempDir()
	_, exact2 := restoreCaches(context.Background(), srv.Client(), srv.URL, work2, logFn)
	if !exact2["go-v1"] {
		t.Fatalf("second restore should be exact hit")
	}
	got, err := os.ReadFile(filepath.Join(work2, "cache-dir", "mod.txt"))
	if err != nil || string(got) != "cached-data" {
		t.Fatalf("restored cache content = (%q, %v)", got, err)
	}
	joinedLogs := strings.Join(logs, "\n")
	for _, want := range []string{"[cache] miss key=go-v1", "[cache] saved key=go-v1", "[cache] hit (exact) key=go-v1"} {
		if !strings.Contains(joinedLogs, want) {
			t.Fatalf("cache logs missing %q:\n%s", want, joinedLogs)
		}
	}
	extDir := filepath.Join(t.TempDir(), "nested", "go-mod")
	ensureCacheDirsOwned(work2, []cachePlanSpec{{Key: "ext", Paths: []string{extDir}}})
	if st, err := os.Stat(extDir); err != nil || !st.IsDir() {
		t.Fatalf("ensureCacheDirsOwned did not create external cache dir %s: %v", extDir, err)
	}

	// postFinish retries transient 502s until server comes back.
	if err := postFinish(context.Background(), srv.Client(), srv.URL, "success", 0, ""); err != nil {
		t.Fatalf("postFinish should succeed after 502 retries: %v", err)
	}
	if finishCalls.Load() != 3 {
		t.Fatalf("finishCalls = %d, want 3", finishCalls.Load())
	}
}

func TestCodeIntelCLIUploadAndCacheStripsSecrets(t *testing.T) {
	var seenQuery string
	var seenBody []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/codeintel" {
			seenQuery = r.URL.RawQuery
			seenBody, _ = io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"staged":true}`))
			return
		}
		http.Error(w, "not found", http.StatusNotFound)
	}))
	defer srv.Close()

	dir := t.TempDir()
	scip := filepath.Join(dir, "index.scip")
	if err := os.WriteFile(scip, []byte("scip-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errBuf bytes.Buffer
	if err := runCodeIntelCLI(srv.Client(), srv.URL, []string{
		"upload", "--slice", "acme/app", "--commit", "sha256:abc", "--indexer", "scip-go", scip,
	}, &out, &errBuf); err != nil {
		t.Fatalf("runCodeIntelCLI: %v", err)
	}
	if string(seenBody) != "scip-bytes" || !strings.Contains(seenQuery, "slice=acme%2Fapp") || !strings.Contains(seenQuery, "indexer=scip-go") {
		t.Fatalf("codeintel upload saw query=%q body=%q", seenQuery, string(seenBody))
	}

	// Cache saves must strip .gs credentials and $GITSLICE_SECRETS_DIR files (H18, H27).
	work := t.TempDir()
	secDir := filepath.Join(work, "cache-dir", "custom-secrets")
	t.Setenv("GITSLICE_SECRETS_DIR", secDir)
	for _, p := range []string{
		filepath.Join(work, "cache-dir", "safe.txt"),
		filepath.Join(work, "cache-dir", ".gs", "token"),
		filepath.Join(work, "cache-dir", ".gitslice", "config.json"),
		filepath.Join(secDir, "API_KEY"),
	} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("data"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var buf bytes.Buffer
	n, err := writeCacheArchive(&buf, work, []string{"cache-dir"})
	if err != nil {
		t.Fatalf("writeCacheArchive: %v", err)
	}
	if n != 1 {
		t.Fatalf("expected only 1 safe file archived (secrets/.gs stripped), got %d", n)
	}
}
