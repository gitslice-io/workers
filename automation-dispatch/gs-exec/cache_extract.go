package main

import (
	"archive/tar"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const (
	maxCacheExtractFiles = 100_000
	maxCacheExtractBytes = 4 << 30
)

type cacheRestorePath struct{ lexical, resolved string }

func cachePathWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	return err == nil && (rel == "." || filepath.IsLocal(rel))
}

// Resolve existing ancestors as well as missing cache directories. The result
// is a policy check, not the authority for filesystem access: openCacheParent
// anchors each directory handle and rejects links introduced after this check.
func canonicalCachePath(p string) (string, error) {
	p, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	var missing []string
	for {
		resolved, err := filepath.EvalSymlinks(p)
		if err == nil {
			for i := len(missing) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, missing[i])
			}
			return resolved, nil
		}
		if !os.IsNotExist(err) || filepath.Dir(p) == p {
			return "", err
		}
		missing = append(missing, filepath.Base(p))
		p = filepath.Dir(p)
	}
}

func cacheRestorePaths(workDir string, paths, protected []string) ([]cacheRestorePath, []string, error) {
	work, err := canonicalCachePath(workDir)
	if err != nil {
		return nil, nil, err
	}
	var allowed []cacheRestorePath
	for _, p := range paths {
		target, absolute := resolveCacheTargetPath(workDir, p)
		if target == "" {
			continue
		}
		target, err = filepath.Abs(target)
		if err != nil {
			return nil, nil, err
		}
		resolved, err := canonicalCachePath(target)
		if err != nil {
			return nil, nil, err
		}
		if !absolute && !cachePathWithin(work, resolved) {
			return nil, nil, fmt.Errorf("relative cache path %q escapes work directory", p)
		}
		allowed = append(allowed, cacheRestorePath{target, resolved})
	}
	blocked := []string{"/run/gitslice", "/run/secrets", "/etc", "/proc", "/sys", "/dev"}
	blocked = append(blocked, protected...)
	var denied []string
	for _, p := range blocked {
		if p == "" {
			continue
		}
		resolved, err := canonicalCachePath(p)
		if err != nil {
			return nil, nil, err
		}
		denied = append(denied, resolved)
	}
	return allowed, denied, nil
}

func extractCacheArchive(r io.Reader, workDir string, paths, protected []string) error {
	return extractCacheArchiveWithLimits(r, workDir, paths, protected, maxCacheExtractFiles, maxCacheExtractBytes)
}

func extractCacheArchiveWithLimits(r io.Reader, workDir string, paths, protected []string, maxFiles int, maxBytes int64) error {
	allowed, denied, err := cacheRestorePaths(workDir, paths, protected)
	if err != nil {
		return err
	}
	gz, err := gzip.NewReader(r)
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var files int
	var totalBytes int64
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		files++
		if files > maxFiles {
			return fmt.Errorf("cache archive exceeds %d entries", maxFiles)
		}
		if hdr.Size < 0 || hdr.Size > maxBytes-totalBytes {
			return fmt.Errorf("cache archive exceeds %d bytes uncompressed", maxBytes)
		}
		totalBytes += hdr.Size
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		name := path.Clean(hdr.Name)
		var dst string
		switch {
		case strings.HasPrefix(name, "abs/"):
			dst = filepath.FromSlash("/" + strings.TrimPrefix(name, "abs/"))
		case strings.HasPrefix(name, "rel/"):
			dst = filepath.Join(workDir, filepath.FromSlash(strings.TrimPrefix(name, "rel/")))
		default:
			return fmt.Errorf("unsafe cache entry %q", hdr.Name)
		}
		for _, part := range strings.Split(hdr.Name, "/") {
			if part == ".." || strings.Contains(part, "\\") {
				return fmt.Errorf("unsafe cache entry %q", hdr.Name)
			}
		}
		dst, err = filepath.Abs(dst)
		if err != nil {
			return err
		}
		resolved, err := canonicalCachePath(dst)
		if err != nil {
			return err
		}
		permitted := false
		for _, p := range allowed {
			if cachePathWithin(p.lexical, dst) && cachePathWithin(p.resolved, resolved) {
				permitted = true
				break
			}
		}
		for _, p := range denied {
			if cachePathWithin(p, resolved) {
				permitted = false
				break
			}
		}
		if !permitted {
			return fmt.Errorf("cache entry %q is outside allowed cache paths", hdr.Name)
		}
		mode := os.FileMode(hdr.Mode & 0o777)
		if mode == 0 {
			mode = 0o644
		}
		f, err := openCacheFile(resolved, mode)
		if err != nil {
			return err
		}
		_, copyErr := io.CopyN(f, tr, hdr.Size)
		if os.Geteuid() == 0 {
			_ = f.Chown(runnerUID, runnerGID)
		}
		closeErr := f.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
}

// Use Go 1.24's root-scoped operations, opening one checked directory at a
// time. Comparing identities closes the Lstat/OpenRoot race without allowing a
// substituted symlink to change which directory receives cache writes.
func openCacheParent(dst string) (*os.Root, error) {
	anchor := filepath.VolumeName(dst) + string(filepath.Separator)
	root, err := os.OpenRoot(anchor)
	if err != nil {
		return nil, err
	}
	rel, err := filepath.Rel(anchor, filepath.Dir(dst))
	if err != nil {
		root.Close()
		return nil, err
	}
	if rel == "." {
		return root, nil
	}
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		info, err := root.Lstat(part)
		if os.IsNotExist(err) {
			if err = root.Mkdir(part, 0o755); err != nil && !os.IsExist(err) {
				root.Close()
				return nil, err
			}
			info, err = root.Lstat(part)
		}
		if err != nil {
			root.Close()
			return nil, err
		}
		if !info.IsDir() {
			root.Close()
			return nil, fmt.Errorf("cache parent %q is not a directory", part)
		}
		next, err := root.OpenRoot(part)
		root.Close()
		if err != nil {
			return nil, err
		}
		opened, err := next.Stat(".")
		if err != nil || !os.SameFile(info, opened) {
			next.Close()
			return nil, fmt.Errorf("cache parent %q changed while opening", part)
		}
		root = next
	}
	return root, nil
}

func openCacheFile(dst string, mode os.FileMode) (*os.File, error) {
	root, err := openCacheParent(dst)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	name := filepath.Base(dst)
	info, err := root.Lstat(name)
	if os.IsNotExist(err) {
		return root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("cache destination %q is not a regular file", dst)
	}
	// Do not truncate until the opened descriptor matches the checked file.
	f, err := root.OpenFile(name, os.O_WRONLY, mode)
	if err != nil {
		return nil, err
	}
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		f.Close()
		return nil, fmt.Errorf("cache destination %q changed while opening", dst)
	}
	if err := f.Truncate(0); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
