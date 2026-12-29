package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func makeTarGz(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, content := range files {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(content))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(content)); err != nil {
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

func TestExecuteBootstrapArchiveSecretsAndLogs(t *testing.T) {
	var mu sync.Mutex
	var logs []logLine

	archiveBytes := makeTarGz(t, map[string]string{
		"infra/hello.txt": "hello from repo",
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/archive":
			w.Header().Set("Content-Type", "application/gzip")
			_, _ = w.Write(archiveBytes)
		case "/logs":
			var req struct {
				Lines []logLine `json:"lines"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			logs = append(logs, req.Lines...)
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	tmp := t.TempDir()
	_ = os.Chmod(filepath.Dir(tmp), 0o755)
	_ = os.Chmod(tmp, 0o755)
	payload := &BootstrapPayload{
		Script: `
echo "FILE=$(cat hello.txt)"
echo "SECRET_ENV=$API_KEY"
echo "SECRET_FILE=$(cat "$GITSLICE_SECRETS_DIR/SSH_KEY")"
echo "INPUT=$INPUT_VERSION"
echo "warn" >&2
`,
		EventJSON:   `{"event":"manual"}`,
		Env:         map[string]string{"API_KEY": "gs-secret:v1:abc", "INPUT_VERSION": "v1.2.3"},
		SecretFiles: map[string]string{"SSH_KEY": "ssh-private-key-line"},
		Checkout:    "folder",
		FolderRel:   "infra",
		WorkingDir:  ".",
		TimeoutMs:   15000,
	}

	outcome, code, err := executeBootstrap(context.Background(), srv.Client(), srv.URL, payload, execPaths{
		workRoot:  filepath.Join(tmp, "work"),
		runDir:    filepath.Join(tmp, "run"),
		secretDir: filepath.Join(tmp, "secrets"),
	})
	if err != nil || outcome != "success" || code != 0 {
		t.Fatalf("executeBootstrap = (%q, %d, %v)", outcome, code, err)
	}

	mu.Lock()
	defer mu.Unlock()
	var stdout, stderr []string
	for _, l := range logs {
		if l.Stream == "stderr" {
			stderr = append(stderr, l.Text)
		} else {
			stdout = append(stdout, l.Text)
		}
	}
	joined := strings.Join(stdout, "\n")
	for _, want := range []string{
		"FILE=hello from repo",
		"SECRET_ENV=gs-secret:v1:abc",
		"SECRET_FILE=ssh-private-key-line",
		"INPUT=v1.2.3",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("stdout missing %q:\n%s", want, joined)
		}
	}
	if strings.Join(stderr, "\n") != "warn" {
		t.Fatalf("stderr = %v, want [warn]", stderr)
	}

	// Verify secret file mode is 0400.
	info, err := os.Stat(filepath.Join(tmp, "secrets", "SSH_KEY"))
	if err != nil || info.Mode().Perm() != 0o400 {
		t.Fatalf("secret file mode = %v (err=%v), want 0400", info.Mode().Perm(), err)
	}
}

func TestExtractTarGzRejectsTraversal(t *testing.T) {
	bad := makeTarGz(t, map[string]string{"../escape.txt": "nope"})
	if err := extractTarGz(bytes.NewReader(bad), t.TempDir()); err == nil {
		t.Fatal("expected traversal error")
	}
}

func TestHelperCLICheckAndState(t *testing.T) {
	var seenPath string
	var seenBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&seenBody)
		_, _ = w.Write([]byte(`{"id":"chk_1"}`))
	}))
	defer srv.Close()
	t.Setenv("GITSLICE_BRIDGE_URL", srv.URL)

	var out, errBuf bytes.Buffer
	if err := runHelperCLI([]string{"check", "report", "--check", "infra/deploy", "--status", "passed", "--summary", "ok"}, &out, &errBuf); err != nil {
		t.Fatalf("runHelperCLI: %v", err)
	}
	if seenPath != "/gs/check/report" || seenBody["checkKey"] != "infra/deploy" || seenBody["status"] != "passed" {
		t.Fatalf("bridge saw path=%q body=%+v", seenPath, seenBody)
	}
	if !strings.Contains(out.String(), `"id":"chk_1"`) {
		t.Fatalf("stdout = %q", out.String())
	}
}

func TestHelperCLISetOutputAndDetailsURL(t *testing.T) {
	var seenPaths []string
	var seenBodies []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPaths = append(seenPaths, r.URL.Path)
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		seenBodies = append(seenBodies, body)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()
	t.Setenv("GITSLICE_BRIDGE_URL", srv.URL)

	var out, errBuf bytes.Buffer
	if err := runHelperCLI([]string{"set-output", "image_tag", "v1.2.3"}, &out, &errBuf); err != nil {
		t.Fatalf("set-output: %v", err)
	}
	if err := runHelperCLI([]string{"set-details-url", "https://dash.example.com/run/1"}, &out, &errBuf); err != nil {
		t.Fatalf("set-details-url: %v", err)
	}
	if len(seenPaths) != 2 || seenPaths[0] != "/gs/output/set" || seenPaths[1] != "/gs/details-url/set" {
		t.Fatalf("seenPaths = %v", seenPaths)
	}
	if seenBodies[0]["key"] != "image_tag" || seenBodies[0]["value"] != "v1.2.3" {
		t.Fatalf("set-output body = %+v", seenBodies[0])
	}
	if seenBodies[1]["detailsUrl"] != "https://dash.example.com/run/1" {
		t.Fatalf("set-details-url body = %+v", seenBodies[1])
	}
}

func TestResolveBootstrapWorkDirLayouts(t *testing.T) {
	workRoot := filepath.Join(t.TempDir(), "work")

	// Unbound layout keeps folder_rel + working_dir behavior unchanged.
	unboundDir, err := resolveBootstrapWorkDir(workRoot, &BootstrapPayload{
		FolderRel:  "infra",
		WorkingDir: "deploy",
	})
	if err != nil {
		t.Fatalf("unbound resolveBootstrapWorkDir: %v", err)
	}
	if want := filepath.Join(workRoot, "infra", "deploy"); unboundDir != want {
		t.Fatalf("unbound workDir = %q, want %q", unboundDir, want)
	}

	// Bound account_relative layout ignores disjoint folder_rel and defaults to account root.
	boundRoot, err := resolveBootstrapWorkDir(workRoot, &BootstrapPayload{
		CheckoutLayout:   "account_relative",
		CheckoutPrefixes: []string{"/acme/services/checkout", "/acme/lib/payments"},
		Env:              map[string]string{"GITSLICE_ACCOUNT": "acme"},
		FolderRel:        "ops",
		WorkingDir:       ".",
	})
	if err != nil {
		t.Fatalf("bound default resolveBootstrapWorkDir: %v", err)
	}
	if boundRoot != workRoot {
		t.Fatalf("bound default workDir = %q, want %q", boundRoot, workRoot)
	}

	// Bound account_relative layout with explicit working_dir inside checkout_prefixes.
	boundExplicit, err := resolveBootstrapWorkDir(workRoot, &BootstrapPayload{
		CheckoutLayout:   "account_relative",
		CheckoutPrefixes: []string{"/acme/services/checkout", "/acme/lib/payments"},
		Env:              map[string]string{"GITSLICE_ACCOUNT": "acme"},
		FolderRel:        "ops",
		WorkingDir:       "./services/checkout/scripts",
	})
	if err != nil {
		t.Fatalf("bound explicit resolveBootstrapWorkDir: %v", err)
	}
	if want := filepath.Join(workRoot, "services", "checkout", "scripts"); boundExplicit != want {
		t.Fatalf("bound explicit workDir = %q, want %q", boundExplicit, want)
	}

	// Bound account_relative rejects traversal, absolute paths, and out-of-prefix directories.
	for _, bad := range []string{
		"..",
		"../etc",
		"services/checkout/../../etc",
		"/etc/passwd",
		"/acme/services/checkout",
		`services\checkout`,
		"ops",
		"services/checkout-v2",
	} {
		_, err := resolveBootstrapWorkDir(workRoot, &BootstrapPayload{
			CheckoutLayout:   "account_relative",
			CheckoutPrefixes: []string{"/acme/services/checkout", "/acme/lib/payments"},
			Env:              map[string]string{"GITSLICE_ACCOUNT": "acme"},
			FolderRel:        "ops",
			WorkingDir:       bad,
		})
		if err == nil {
			t.Fatalf("expected error for working_dir %q in account_relative layout", bad)
		}
	}
}

func TestExecuteBootstrapAccountRelativeLayout(t *testing.T) {
	archiveBytes := makeTarGz(t, map[string]string{
		"services/checkout/deploy.txt": "checkout-ok",
		"lib/payments/ver.txt":         "payments-v2",
	})

	for _, tc := range []struct {
		name       string
		workingDir string
		script     string
		wantStdout string
	}{
		{
			name:       "default account root",
			workingDir: ".",
			script:     `echo "PWD=$(pwd)" && echo "C=$(cat services/checkout/deploy.txt)" && echo "P=$(cat lib/payments/ver.txt)"`,
			wantStdout: "C=checkout-ok",
		},
		{
			name:       "explicit working_dir in checkout_prefixes",
			workingDir: "services/checkout",
			script:     `echo "C=$(cat deploy.txt)"`,
			wantStdout: "C=checkout-ok",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			var logs []logLine
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/archive":
					w.Header().Set("Content-Type", "application/gzip")
					_, _ = w.Write(archiveBytes)
				case "/logs":
					var req struct {
						Lines []logLine `json:"lines"`
					}
					_ = json.NewDecoder(r.Body).Decode(&req)
					mu.Lock()
					logs = append(logs, req.Lines...)
					mu.Unlock()
					w.WriteHeader(http.StatusOK)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			tmp := t.TempDir()
			_ = os.Chmod(filepath.Dir(tmp), 0o755)
			_ = os.Chmod(tmp, 0o755)
			workRoot := filepath.Join(tmp, "work")

			payload := &BootstrapPayload{
				Script:           tc.script,
				EventJSON:        `{"event":"push"}`,
				Env:              map[string]string{"GITSLICE_ACCOUNT": "acme"},
				Checkout:         "folder",
				CheckoutLayout:   "account_relative",
				CheckoutPrefixes: []string{"/acme/services/checkout", "/acme/lib/payments"},
				PinnedCommitID:   "sha256:pinned",
				FolderRel:        "ops",
				WorkingDir:       tc.workingDir,
				TimeoutMs:        15000,
			}

			outcome, code, err := executeBootstrap(context.Background(), srv.Client(), srv.URL, payload, execPaths{
				workRoot:  workRoot,
				runDir:    filepath.Join(tmp, "run"),
				secretDir: filepath.Join(tmp, "secrets"),
			})
			if err != nil || outcome != "success" || code != 0 {
				t.Fatalf("executeBootstrap = (%q, %d, %v)", outcome, code, err)
			}

			// Disjoint defining folder "ops" must never be created under workRoot.
			if _, statErr := os.Stat(filepath.Join(workRoot, "ops")); !os.IsNotExist(statErr) {
				t.Fatalf("unexpected disjoint folder created at %s (err=%v)", filepath.Join(workRoot, "ops"), statErr)
			}

			mu.Lock()
			var stdout []string
			for _, l := range logs {
				if l.Stream == "stdout" {
					stdout = append(stdout, l.Text)
				}
			}
			mu.Unlock()
			if joined := strings.Join(stdout, "\n"); !strings.Contains(joined, tc.wantStdout) {
				t.Fatalf("stdout missing %q:\n%s", tc.wantStdout, joined)
			}
		})
	}

	// Traversal working_dir fails closed before running script.
	tmp := t.TempDir()
	outcome, code, err := executeBootstrap(context.Background(), http.DefaultClient, "http://127.0.0.1:1", &BootstrapPayload{
		Script:           "echo should-not-run",
		Env:              map[string]string{"GITSLICE_ACCOUNT": "acme"},
		Checkout:         "none",
		CheckoutLayout:   "account_relative",
		CheckoutPrefixes: []string{"/acme/services/checkout"},
		FolderRel:        "ops",
		WorkingDir:       "../escape",
		TimeoutMs:        5000,
	}, execPaths{
		workRoot:  filepath.Join(tmp, "work"),
		runDir:    filepath.Join(tmp, "run"),
		secretDir: filepath.Join(tmp, "secrets"),
	})
	if err == nil || outcome != "infra_error" || code != -1 {
		t.Fatalf("expected traversal error, got (%q, %d, %v)", outcome, code, err)
	}
}
