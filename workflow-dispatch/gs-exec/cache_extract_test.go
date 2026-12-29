package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func cacheRestoreArchive(t *testing.T, name string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	body := []byte("cache data")
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: int64(len(body))}); err != nil {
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
	return buf.Bytes()
}

func TestCacheRestoreDeclaredPaths(t *testing.T) {
	for _, tc := range []struct {
		name, declared, entry string
		reject                bool
	}{
		{"relative directory", "cache", "rel/cache/nested/file", false},
		{"relative file", "cache.data", "rel/cache.data", false},
		{"whole work directory", ".", "rel/cache/file", false},
		{"absolute directory", "ABS/cache", "abs/ABS/cache/file", false},
		{"absolute file", "ABS/cache.data", "abs/ABS/cache.data", false},
		{"undeclared relative", "cache", "rel/script.sh", true},
		{"prefix collision", "cache", "rel/cache-other/file", true},
		{"undeclared absolute", "cache", "abs/ABS/other/file", true},
		{"parent traversal", "cache", "rel/cache/../../file", true},
		{"protected directory", "ABS/control", "abs/ABS/control/script.sh", true},
		{"protected prefix is distinct", "ABS/control-other", "abs/ABS/control-other/file", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			work := filepath.Join(root, "work")
			if err := os.MkdirAll(work, 0o700); err != nil {
				t.Fatal(err)
			}
			declared := strings.ReplaceAll(tc.declared, "ABS", root)
			entry := strings.ReplaceAll(tc.entry, "ABS", strings.TrimPrefix(filepath.ToSlash(root), "/"))
			err := extractCacheArchive(bytes.NewReader(cacheRestoreArchive(t, entry)), work, []string{declared}, []string{filepath.Join(root, "control")})
			if tc.reject {
				if err == nil {
					t.Fatal("expected rejection")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var dst string
			if strings.HasPrefix(entry, "abs/") {
				dst = "/" + strings.TrimPrefix(entry, "abs/")
			} else {
				dst = filepath.Join(work, strings.TrimPrefix(entry, "rel/"))
			}
			got, err := os.ReadFile(dst)
			if err != nil || string(got) != "cache data" {
				t.Fatalf("restored %q: %q, %v", dst, got, err)
			}
			// Existing regular files must remain restorable through the
			// descriptor identity check, not just the exclusive-create path.
			if err := extractCacheArchive(bytes.NewReader(cacheRestoreArchive(t, entry)), work, []string{declared}, []string{filepath.Join(root, "control")}); err != nil {
				t.Fatalf("restore over existing file: %v", err)
			}
		})
	}
}

func TestCacheRestoreRejectsSymlinkEscapes(t *testing.T) {
	for _, kind := range []string{"file", "parent", "declared directory"} {
		t.Run(kind, func(t *testing.T) {
			root := t.TempDir()
			work := filepath.Join(root, "work")
			outside := filepath.Join(root, "outside")
			cache := filepath.Join(work, "cache")
			for _, dir := range []string{work, outside} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			victim := filepath.Join(outside, "victim")
			if err := os.WriteFile(victim, []byte("original"), 0o600); err != nil {
				t.Fatal(err)
			}
			entry := "rel/cache/victim"
			if kind == "declared directory" {
				if err := os.Symlink(outside, cache); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.Mkdir(cache, 0o700); err != nil {
					t.Fatal(err)
				}
				linkTarget, linkName := victim, filepath.Join(cache, "victim")
				if kind == "parent" {
					linkTarget = outside
					linkName = filepath.Join(cache, "link")
					entry = "rel/cache/link/victim"
				}
				if err := os.Symlink(linkTarget, linkName); err != nil {
					t.Fatal(err)
				}
			}
			if err := extractCacheArchive(bytes.NewReader(cacheRestoreArchive(t, entry)), work, []string{"cache"}, nil); err == nil {
				t.Fatal("expected symlink escape rejection")
			}
			got, err := os.ReadFile(victim)
			if err != nil || string(got) != "original" {
				t.Fatalf("outside file changed: %q, %v", got, err)
			}
		})
	}
}

func TestCacheOpenRejectsSymlinkDestinations(t *testing.T) {
	root := t.TempDir()
	work := filepath.Join(root, "work")
	if err := os.Mkdir(work, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "victim")
	if err := os.WriteFile(outside, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(work, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if f, err := openCacheFile(link, 0o600); err == nil {
		f.Close()
		t.Fatal("opened a symlink")
	}
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	if f, err := openCacheFile(filepath.Join(link, "victim"), 0o600); err == nil {
		f.Close()
		t.Fatal("opened through a symlink parent")
	}
	got, err := os.ReadFile(outside)
	if err != nil || string(got) != "original" {
		t.Fatalf("outside file changed: %q %v", got, err)
	}
}
