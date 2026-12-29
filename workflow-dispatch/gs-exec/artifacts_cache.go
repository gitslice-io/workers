package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

type cachePlanSpec struct {
	Key         string   `json:"key"`
	RestoreKeys []string `json:"restore_keys,omitempty"`
	Paths       []string `json:"paths"`
}

type cachePlanResponse struct {
	Caches []cachePlanSpec `json:"caches"`
}

var retryBackoffs = []time.Duration{
	250 * time.Millisecond,
	500 * time.Millisecond,
	1 * time.Second,
	2 * time.Second,
	4 * time.Second,
}

func isRetryableHTTPStatus(code int) bool {
	return code == http.StatusTooManyRequests ||
		code == http.StatusBadGateway ||
		code == http.StatusServiceUnavailable ||
		code == http.StatusGatewayTimeout
}

func doWithRetry(ctx context.Context, client *http.Client, makeReq func() (*http.Request, error)) (*http.Response, error) {
	maxAttempts := len(retryBackoffs) + 1
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		req, err := makeReq()
		if err != nil {
			return nil, err
		}
		resp, err := client.Do(req)
		if err == nil {
			if !isRetryableHTTPStatus(resp.StatusCode) || attempt == maxAttempts-1 {
				return resp, nil
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
		} else {
			lastErr = err
			if attempt == maxAttempts-1 || ctx.Err() != nil {
				return nil, err
			}
		}
		select {
		case <-ctx.Done():
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, ctx.Err()
		case <-time.After(retryBackoffs[attempt]):
		}
	}
	return nil, lastErr
}

// runArtifactCLI handles `gs-run artifact <upload|download|list> ...`.
func runArtifactCLI(client *http.Client, bridge string, args []string, stdout, stderr io.Writer) error {
	if len(args) < 1 {
		return errors.New("usage: gs-run artifact <upload|download|list> ...")
	}
	switch args[0] {
	case "upload":
		if len(args) < 3 {
			return errors.New("usage: gs-run artifact upload <name> <file>")
		}
		name, srcPath := strings.TrimSpace(args[1]), args[2]
		if name == "" {
			return errors.New("artifact name is required")
		}
		data, err := os.ReadFile(srcPath)
		if err != nil {
			return fmt.Errorf("read %s: %w", srcPath, err)
		}
		endpoint := bridge + "/artifacts/" + url.PathEscape(name)
		resp, err := doWithRetry(context.Background(), client, func() (*http.Request, error) {
			req, err := http.NewRequest(http.MethodPut, endpoint, bytes.NewReader(data))
			if err != nil {
				return nil, err
			}
			req.Header.Set("Content-Type", "application/octet-stream")
			return req, nil
		})
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if resp.StatusCode/100 != 2 {
			return fmt.Errorf("artifact upload HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
		}
		if len(body) > 0 {
			_, _ = stdout.Write(body)
			if body[len(body)-1] != '\n' {
				_, _ = stdout.Write([]byte("\n"))
			}
		}
		fmt.Fprintf(stderr, "[artifact] uploaded %s (%s)\n", name, formatHumanBytes(int64(len(data))))
		return nil

	case "download":
		if len(args) < 3 {
			return errors.New("usage: gs-run artifact download <name> <dest> [--run <run-id>]")
		}
		name, destPath := strings.TrimSpace(args[1]), args[2]
		fs := flag.NewFlagSet("gs-run artifact download", flag.ContinueOnError)
		fs.SetOutput(stderr)
		runID := fs.String("run", "", "optional earlier run id in the same account and folder")
		if err := fs.Parse(args[3:]); err != nil {
			return err
		}
		endpoint := bridge + "/artifacts/" + url.PathEscape(name)
		if strings.TrimSpace(*runID) != "" {
			endpoint += "?run_id=" + url.QueryEscape(strings.TrimSpace(*runID))
		}
		resp, err := doWithRetry(context.Background(), client, func() (*http.Request, error) {
			return http.NewRequest(http.MethodGet, endpoint, nil)
		})
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode/100 != 2 {
			body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			return fmt.Errorf("artifact download HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
		}
		expectedSHA := strings.TrimSpace(resp.Header.Get("X-Artifact-SHA256"))
		if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
			return err
		}
		tmpFile, err := os.CreateTemp(filepath.Dir(destPath), ".gs-artifact-*")
		if err != nil {
			return err
		}
		tmpName := tmpFile.Name()
		cleanup := true
		defer func() {
			if cleanup {
				_ = os.Remove(tmpName)
			}
		}()
		h := sha256.New()
		n, copyErr := io.Copy(io.MultiWriter(tmpFile, h), resp.Body)
		closeErr := tmpFile.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		actualSHA := hex.EncodeToString(h.Sum(nil))
		if expectedSHA != "" && !strings.EqualFold(expectedSHA, actualSHA) {
			return fmt.Errorf("artifact %q sha256 mismatch: got %s, want %s", name, actualSHA, expectedSHA)
		}
		if err := os.Rename(tmpName, destPath); err != nil {
			return err
		}
		cleanup = false
		fmt.Fprintf(stdout, "downloaded %s (%d bytes, sha256=%s)\n", name, n, actualSHA)
		return nil

	case "list":
		fs := flag.NewFlagSet("gs-run artifact list", flag.ContinueOnError)
		fs.SetOutput(stderr)
		runID := fs.String("run", "", "optional run id in the same account and folder")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		endpoint := bridge + "/artifacts"
		if strings.TrimSpace(*runID) != "" {
			endpoint += "?run_id=" + url.QueryEscape(strings.TrimSpace(*runID))
		}
		resp, err := doWithRetry(context.Background(), client, func() (*http.Request, error) {
			return http.NewRequest(http.MethodGet, endpoint, nil)
		})
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if resp.StatusCode/100 != 2 {
			return fmt.Errorf("artifact list HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
		}
		_, _ = stdout.Write(body)
		if len(body) > 0 && body[len(body)-1] != '\n' {
			_, _ = stdout.Write([]byte("\n"))
		}
		return nil

	default:
		return fmt.Errorf("unknown artifact subcommand %q (use upload, download or list)", args[0])
	}
}

// runCodeIntelCLI handles `gs-run codeintel upload <file> --slice <account/slice> [--commit ...] [--path-prefix ...] [--indexer ...]`.
// Staged SCIP uploads are promoted to live codeintel ONLY on fenced FinishRun(conclusion='success') (H28).
func runCodeIntelCLI(client *http.Client, bridge string, args []string, stdout, stderr io.Writer) error {
	if len(args) < 1 || args[0] != "upload" {
		return errors.New("usage: gs-run codeintel upload <file> --slice <account/slice> [--commit <sha>] [--path-prefix <prefix>] [--indexer <name>]")
	}
	fs := flag.NewFlagSet("gs-run codeintel upload", flag.ContinueOnError)
	fs.SetOutput(stderr)
	sliceHandle := fs.String("slice", "", "target slice handle (account/slice)")
	commitID := fs.String("commit", strings.TrimSpace(os.Getenv("GITSLICE_COMMIT")), "commit id")
	pathPrefix := fs.String("path-prefix", "", "optional path prefix")
	indexer := fs.String("indexer", "", "SCIP indexer identifier")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("scip index file path is required")
	}
	srcPath := fs.Arg(0)
	data, err := os.ReadFile(srcPath)
	if err != nil {
		return fmt.Errorf("read %s: %w", srcPath, err)
	}
	q := url.Values{}
	if s := strings.TrimSpace(*sliceHandle); s != "" {
		q.Set("slice", s)
	}
	if c := strings.TrimSpace(*commitID); c != "" {
		q.Set("commit", c)
	}
	if p := strings.TrimSpace(*pathPrefix); p != "" {
		q.Set("path_prefix", p)
	}
	if idx := strings.TrimSpace(*indexer); idx != "" {
		q.Set("indexer", idx)
	}
	endpoint := bridge + "/codeintel"
	if enc := q.Encode(); enc != "" {
		endpoint += "?" + enc
	}
	resp, err := doWithRetry(context.Background(), client, func() (*http.Request, error) {
		req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(data))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/octet-stream")
		return req, nil
	})
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("codeintel upload HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if len(body) > 0 {
		_, _ = stdout.Write(body)
		if body[len(body)-1] != '\n' {
			_, _ = stdout.Write([]byte("\n"))
		}
	}
	return nil
}

func fetchCachePlan(ctx context.Context, client *http.Client, bridge string) ([]cachePlanSpec, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, bridge+"/cache/plan", nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("cache plan HTTP %d", resp.StatusCode)
	}
	var plan cachePlanResponse
	if err := json.NewDecoder(resp.Body).Decode(&plan); err != nil {
		return nil, err
	}
	return plan.Caches, nil
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

func formatHumanBytes(n int64) string {
	switch {
	case n >= 1<<30:
		return fmt.Sprintf("%.1f GiB", float64(n)/(1<<30))
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MiB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KiB", float64(n)/(1<<10))
	default:
		return fmt.Sprintf("%d B", n)
	}
}

func isProtectedSystemDir(cleanAbs string) bool {
	switch cleanAbs {
	case "/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib64", "/media", "/mnt",
		"/opt", "/proc", "/root", "/run", "/run/secrets", "/sbin", "/srv", "/sys", "/tmp",
		"/usr", "/var", "/var/tmp":
		return true
	}
	for _, blocked := range []string{"/run/secrets", "/etc", "/proc", "/sys", "/dev", "/root"} {
		if cleanAbs == blocked || strings.HasPrefix(cleanAbs, blocked+"/") {
			return true
		}
	}
	return false
}

// ensureCacheDirsOwned ensures every external absolute cache directory exists
// and is owned by runnerUID:runnerGID so unprivileged container scripts can
// read/write caches on both cache hits and misses.
func ensureCacheDirsOwned(workDir string, caches []cachePlanSpec) {
	for _, spec := range caches {
		for _, rawPath := range spec.Paths {
			absPath, isAbs := resolveCacheTargetPath(workDir, rawPath)
			if !isAbs || absPath == "" || isProtectedSystemDir(absPath) {
				continue
			}
			// Find highest missing ancestor (below protected system dirs) so newly
			// created parent directories are also owned by runner.
			chownRoot := absPath
			for cur := absPath; !isProtectedSystemDir(cur); {
				if _, err := os.Stat(cur); err == nil {
					break
				}
				chownRoot = cur
				parent := filepath.Dir(cur)
				if parent == cur {
					break
				}
				cur = parent
			}
			if info, err := os.Stat(absPath); err == nil && !info.IsDir() {
				chownIfRoot(absPath, runnerUID, runnerGID)
				continue
			}
			if err := os.MkdirAll(absPath, 0o755); err != nil {
				continue
			}
			chownIfRoot(chownRoot, runnerUID, runnerGID)
		}
	}
}

// restoreCaches fetches the resolved cache plan and restores any hits before
// script execution. Returns the resolved specs and a set of exact-hit keys so
// saveCaches skips re-uploading immutable exact hits.
func restoreCaches(ctx context.Context, client *http.Client, bridge, workDir string, logFn func(string), protectedPaths ...string) ([]cachePlanSpec, map[string]bool) {
	caches, err := fetchCachePlan(ctx, client, bridge)
	if err != nil || len(caches) == 0 {
		return nil, nil
	}
	emit := func(msg string) {
		if logFn != nil {
			logFn(msg)
		}
	}
	exactHits := map[string]bool{}
	for _, spec := range caches {
		if spec.Key == "" {
			continue
		}
		q := url.Values{}
		q.Set("key", spec.Key)
		if len(spec.RestoreKeys) > 0 {
			q.Set("restore_keys", strings.Join(spec.RestoreKeys, ","))
		}
		resp, err := doWithRetry(ctx, client, func() (*http.Request, error) {
			return http.NewRequestWithContext(ctx, http.MethodGet, bridge+"/cache?"+q.Encode(), nil)
		})
		if err != nil {
			emit(fmt.Sprintf("[cache] fetch failed key=%s: %v", spec.Key, err))
			continue
		}
		if resp.StatusCode == http.StatusOK {
			hitKind := strings.TrimSpace(resp.Header.Get("X-Cache-Hit"))
			matchedKey := strings.TrimSpace(resp.Header.Get("X-Cache-Key"))
			if matchedKey == "" {
				matchedKey = spec.Key
			}
			cr := &countingReader{r: resp.Body}
			if err := extractCacheArchive(cr, workDir, spec.Paths, protectedPaths); err == nil {
				if hitKind == "exact" {
					exactHits[spec.Key] = true
				}
				if hitKind == "" {
					hitKind = "hit"
				}
				emit(fmt.Sprintf("[cache] hit (%s) key=%s (%s)", hitKind, matchedKey, formatHumanBytes(cr.n)))
			} else {
				emit(fmt.Sprintf("[cache] restore failed key=%s: %v", matchedKey, err))
			}
		} else {
			_, _ = io.Copy(io.Discard, resp.Body)
			emit(fmt.Sprintf("[cache] miss key=%s", spec.Key))
		}
		_ = resp.Body.Close()
	}
	return caches, exactHits
}

// saveCaches archives and uploads any cache entry that was not an exact hit.
func saveCaches(ctx context.Context, client *http.Client, bridge, workDir string, caches []cachePlanSpec, exactHits map[string]bool, logFn func(string)) {
	emit := func(msg string) {
		if logFn != nil {
			logFn(msg)
		}
	}
	for _, spec := range caches {
		if spec.Key == "" || exactHits[spec.Key] {
			continue
		}
		tmpFile, err := os.CreateTemp("", "gs-cache-upload-*.tar.gz")
		if err != nil {
			emit(fmt.Sprintf("[cache] save failed key=%s: %v", spec.Key, err))
			continue
		}
		tmpPath := tmpFile.Name()
		count, writeErr := writeCacheArchive(tmpFile, workDir, spec.Paths)
		closeErr := tmpFile.Close()
		if writeErr != nil || closeErr != nil || count == 0 {
			_ = os.Remove(tmpPath)
			if writeErr != nil {
				emit(fmt.Sprintf("[cache] save failed key=%s: %v", spec.Key, writeErr))
			} else if closeErr != nil {
				emit(fmt.Sprintf("[cache] save failed key=%s: %v", spec.Key, closeErr))
			}
			continue
		}
		info, statErr := os.Stat(tmpPath)
		if statErr != nil {
			_ = os.Remove(tmpPath)
			emit(fmt.Sprintf("[cache] save failed key=%s: %v", spec.Key, statErr))
			continue
		}
		size := info.Size()
		q := url.Values{}
		q.Set("key", spec.Key)
		endpoint := bridge + "/cache?" + q.Encode()
		resp, err := doWithRetry(ctx, client, func() (*http.Request, error) {
			f, err := os.Open(tmpPath)
			if err != nil {
				return nil, err
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, f)
			if err != nil {
				_ = f.Close()
				return nil, err
			}
			req.ContentLength = size
			req.Header.Set("Content-Type", "application/gzip")
			return req, nil
		})
		_ = os.Remove(tmpPath)
		if err != nil {
			emit(fmt.Sprintf("[cache] save failed key=%s: %v", spec.Key, err))
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		if resp.StatusCode/100 == 2 {
			emit(fmt.Sprintf("[cache] saved key=%s (%d files, %s)", spec.Key, count, formatHumanBytes(size)))
		} else {
			emit(fmt.Sprintf("[cache] save failed key=%s: HTTP %d %s", spec.Key, resp.StatusCode, strings.TrimSpace(string(body))))
		}
	}
}

func resolveCacheTargetPath(workDir, p string) (string, bool) {
	p = strings.TrimSpace(p)
	if p == "" {
		return "", false
	}
	if strings.HasPrefix(p, "/") {
		return filepath.Clean(p), true
	}
	return filepath.Join(workDir, filepath.FromSlash(path.Clean(p))), false
}

// isSecretCachePath strips /run/secrets, $GITSLICE_SECRETS_DIR, /run/gitslice,
// and .gs / .gitslice credential files from cache saves (H18, H27).
func isSecretCachePath(cleanAbs string) bool {
	slash := filepath.ToSlash(filepath.Clean(cleanAbs))
	blockedPrefixes := []string{"/run/secrets", "/run/gitslice"}
	if secDir := strings.TrimSpace(os.Getenv("GITSLICE_SECRETS_DIR")); secDir != "" {
		blockedPrefixes = append(blockedPrefixes, filepath.ToSlash(filepath.Clean(secDir)))
	}
	for _, p := range blockedPrefixes {
		if slash == p || strings.HasPrefix(slash, p+"/") {
			return true
		}
	}
	for _, seg := range strings.Split(slash, "/") {
		if seg == ".gs" {
			return true
		}
	}
	if strings.HasSuffix(slash, "/.gitslice/config.json") || strings.HasSuffix(slash, "/.gitslice/credentials.json") {
		return true
	}
	return false
}

func writeCacheArchive(w io.Writer, workDir string, paths []string) (int, error) {
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	count := 0
	for _, rawPath := range paths {
		absPath, isAbs := resolveCacheTargetPath(workDir, rawPath)
		if absPath == "" || isSecretCachePath(absPath) {
			continue
		}
		info, err := os.Stat(absPath)
		if err != nil {
			continue
		}
		prefix := "rel/"
		if isAbs {
			prefix = "abs/"
		}
		baseName := strings.TrimPrefix(filepath.ToSlash(absPath), "/")
		if !isAbs {
			rel, rerr := filepath.Rel(workDir, absPath)
			if rerr != nil || strings.HasPrefix(rel, "..") {
				continue
			}
			baseName = filepath.ToSlash(rel)
		}
		if !info.IsDir() {
			if err := addFileToTar(tw, absPath, prefix+baseName, info); err == nil {
				count++
			}
			continue
		}
		_ = filepath.Walk(absPath, func(p string, fi os.FileInfo, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if isSecretCachePath(p) {
				if fi != nil && fi.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if fi.IsDir() || !fi.Mode().IsRegular() {
				return nil
			}
			rel, rerr := filepath.Rel(absPath, p)
			if rerr != nil {
				return nil
			}
			tarName := path.Join(prefix+baseName, filepath.ToSlash(rel))
			if err := addFileToTar(tw, p, tarName, fi); err == nil {
				count++
			}
			return nil
		})
	}
	if err := tw.Close(); err != nil {
		return count, err
	}
	if err := gz.Close(); err != nil {
		return count, err
	}
	return count, nil
}

func addFileToTar(tw *tar.Writer, srcPath, tarName string, info os.FileInfo) error {
	f, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer f.Close()
	hdr := &tar.Header{
		Name: tarName,
		Mode: int64(info.Mode().Perm()),
		Size: info.Size(),
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	_, err = io.CopyN(tw, f, info.Size())
	return err
}
