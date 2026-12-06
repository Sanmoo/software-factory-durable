// A stand-in for an environment tool inside a test rootfs: it prints <argv0>.out and exits with the code in <argv0>.exit (default 0).
// Run as dockerd with --host=unix://<path>, and without an .exit file, it serves /_ping on that socket until it is stopped.
package main

import (
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func main() {
	self := os.Args[0]
	if real, err := filepath.EvalSymlinks(self); err == nil {
		self = real
	}
	if out, err := os.ReadFile(self + ".out"); err == nil {
		os.Stdout.Write(out)
	}
	if code, err := os.ReadFile(self + ".exit"); err == nil {
		n, _ := strconv.Atoi(strings.TrimSpace(string(code)))
		os.Exit(n)
	}
	for _, arg := range os.Args[1:] {
		if socket, ok := strings.CutPrefix(arg, "--host=unix://"); ok && filepath.Base(os.Args[0]) == "dockerd" {
			os.MkdirAll(filepath.Dir(socket), 0o755)
			listener, err := net.Listen("unix", socket)
			if err != nil {
				os.Exit(3)
			}
			http.Serve(listener, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/_ping" {
					w.Write([]byte("OK"))
					return
				}
				http.NotFound(w, r)
			}))
		}
	}
}
