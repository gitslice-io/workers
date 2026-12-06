package main

import (
	"os/exec"
	"strings"
	"testing"
)

// TestGSExecRemainsPureStdlib enforces that the gs-exec container helper binary
// never pulls in third-party modules or Gitslice core/server/cli packages.
func TestGSExecRemainsPureStdlib(t *testing.T) {
	out, err := exec.Command("go", "list", "-f", "{{range .Deps}}{{.}}\n{{end}}", ".").CombinedOutput()
	if err != nil {
		t.Fatalf("go list -f Deps .: %v\n%s", err, out)
	}
	for _, dep := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		dep = strings.TrimSpace(dep)
		if dep == "" {
			continue
		}
		first := strings.SplitN(dep, "/", 2)[0]
		if strings.Contains(first, ".") {
			t.Errorf("gs-exec must stay pure Go stdlib; found external dependency %q", dep)
		}
	}
}
