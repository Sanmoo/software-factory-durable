// Package doctor verifies the Environment contract over a root filesystem. It trusts nothing in the image: it finds each tool by
// walking the root itself (links resolved inside the root), asks it its version and judges the answer against the contract.
// The image's tools are run, inside the root, only to report their version, run the shell probe and start dockerd.
package doctor

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"softwarefactory/agent/contract"
)

type Result struct {
	ID      string `json:"id"`
	Status  string `json:"status"` // ok, missing, outdated or failed
	Found   string `json:"found,omitempty"`
	Minimum string `json:"minimum,omitempty"`
	Path    string `json:"path,omitempty"`
	Detail  string `json:"detail,omitempty"`
}

type Report struct {
	Contract string   `json:"contract"` // met or unmet
	Root     string   `json:"root"`
	Items    []Result `json:"items"`
}

// Check verifies every item of c over root ("/" when the doctor runs inside the environment) and reports them all.
func Check(root string, c contract.Contract) Report {
	r := Report{Contract: "met", Root: root}
	env := []string{"PATH=" + strings.Join(c.SearchPath, ":"), "LANG=C", "LC_ALL=C"}
	for _, item := range c.Items {
		var result Result
		switch item.Kind {
		case "version":
			result = checkVersion(root, c.SearchPath, env, item)
		case "executable":
			result = checkExecutable(root, item)
		case "commands":
			result = checkCommands(root, c.SearchPath, item)
		case "posix-shell":
			result = checkShell(root, env, item)
		case "ca-bundle":
			result = checkBundle(root, item)
		case "dockerd-start":
			result = checkDockerdStart(root, c.SearchPath, env, item)
		default:
			result = Result{Status: "failed", Detail: "unknown kind " + item.Kind}
		}
		result.ID = item.ID
		if result.Status != "ok" {
			r.Contract = "unmet"
		}
		r.Items = append(r.Items, result)
	}
	return r
}

// The doctor's own limits, outside the contract: the POSIX probe, one /_ping of dockerd and the wait for dockerd to stop after SIGTERM.
const (
	shellTimeout = 10 * time.Second
	pingTimeout  = time.Second
	stopGrace    = 10 * time.Second
)

// limitSecond is one second of a version item's limit (its timeoutSeconds); a var so the package's tests can shorten it.
var limitSecond = time.Second

// WorstCase bounds how long Check runs over c when every command takes its whole limit: what the adapters' wait for the report must
// hold, so a stuck tool ends as a refusal with its reason, never as a verification without a report.
func WorstCase(c contract.Contract) time.Duration {
	var total time.Duration
	for _, item := range c.Items {
		switch item.Kind {
		case "version":
			total += time.Duration(item.TimeoutSeconds) * time.Second
		case "posix-shell":
			total += shellTimeout
		case "dockerd-start":
			total += time.Duration(item.TimeoutSeconds)*time.Second + pingTimeout + stopGrace
		}
	}
	return total
}

func checkVersion(root string, search, env []string, item contract.Item) Result {
	// A tool the Factory runs by its absolute path must be at that path; anywhere else on the PATH does not serve.
	found := item.Path
	if found == "" {
		found = lookPath(root, search, item.Command)
		if found == "" {
			return Result{Status: "missing", Minimum: item.Minimum, Detail: item.Command + " not found on " + strings.Join(search, ":")}
		}
	} else if !executable(root, found) {
		return Result{Status: "missing", Minimum: item.Minimum, Detail: found + " not found"}
	}
	// A tool may print its version with a non-zero exit (sshd before -V existed): the answer is judged, not the exit code.
	output, err := run(root, env, time.Duration(item.TimeoutSeconds)*limitSecond, found, item.Args...)
	match := regexp.MustCompile(item.Pattern).FindStringSubmatch(output)
	if match == nil {
		if err != nil {
			return Result{Status: "failed", Minimum: item.Minimum, Path: found, Detail: fmt.Sprintf("no version in (%v): %s", err, clip(output))}
		}
		return Result{Status: "failed", Minimum: item.Minimum, Path: found, Detail: "no version in: " + clip(output)}
	}
	result := Result{Status: "ok", Found: match[1], Minimum: item.Minimum, Path: found}
	if compare(match[1], item.Minimum) < 0 {
		result.Status = "outdated"
	}
	return result
}

func checkExecutable(root string, item contract.Item) Result {
	if !executable(root, item.Path) {
		return Result{Status: "missing", Detail: item.Path + " not found"}
	}
	return Result{Status: "ok", Path: item.Path}
}

func checkCommands(root string, search []string, item contract.Item) Result {
	var missing []string
	for _, name := range item.Commands {
		if lookPath(root, search, name) == "" {
			missing = append(missing, name)
		}
	}
	if missing != nil {
		return Result{Status: "missing", Detail: "not found: " + strings.Join(missing, ", ")}
	}
	return Result{Status: "ok"}
}

func checkShell(root string, env []string, item contract.Item) Result {
	if resolve(root, item.Path) == "" {
		return Result{Status: "missing", Detail: item.Path + " not found"}
	}
	output, err := run(root, env, shellTimeout, item.Path, "-c", `set -eu; x=$((1 + 1)); [ "$x" = 2 ] && printf ok`)
	if err != nil || output != "ok" {
		return Result{Status: "failed", Path: item.Path, Detail: fmt.Sprintf("the POSIX probe failed (%v): %s", err, clip(output))}
	}
	return Result{Status: "ok", Path: item.Path}
}

func checkBundle(root string, item contract.Item) Result {
	for _, candidate := range item.Paths {
		host := resolve(root, candidate)
		if host == "" {
			continue
		}
		content, err := os.ReadFile(host)
		if err != nil {
			continue
		}
		count := 0
		for block, rest := pem.Decode(content); block != nil; block, rest = pem.Decode(rest) {
			if _, err := x509.ParseCertificate(block.Bytes); block.Type == "CERTIFICATE" && err == nil {
				count++
			}
		}
		if count > 0 {
			return Result{Status: "ok", Path: candidate, Found: fmt.Sprintf("%d certificates", count)}
		}
	}
	return Result{Status: "missing", Detail: "no certificate in " + strings.Join(item.Paths, ", ")}
}

// checkDockerdStart starts dockerd inside root on a private socket, data root and exec root, waits for /_ping, then stops it.
func checkDockerdStart(root string, search, env []string, item contract.Item) Result {
	found := lookPath(root, search, item.Command)
	if found == "" {
		return Result{Status: "failed", Detail: "not attempted: " + item.Command + " not found"}
	}
	private, err := os.MkdirTemp(root, ".factory-doctor-")
	if err != nil {
		return Result{Status: "failed", Path: found, Detail: "no private directory: " + err.Error()}
	}
	defer os.RemoveAll(private)
	inside := "/" + filepath.Base(private)
	var output bytes.Buffer
	daemon := command(root, env, found,
		"--host=unix://"+inside+"/docker.sock", "--data-root="+inside+"/data", "--exec-root="+inside+"/exec", "--pidfile="+inside+"/docker.pid")
	daemon.Stdout, daemon.Stderr = &output, &output
	if err := daemon.Start(); err != nil {
		return Result{Status: "failed", Path: found, Detail: "dockerd did not start: " + err.Error()}
	}
	exited := make(chan error, 1)
	go func() { exited <- daemon.Wait() }()
	defer stop(daemon, exited)
	socket, closeSocket, err := shortPath(private, "docker.sock")
	if err != nil {
		return Result{Status: "failed", Path: found, Detail: "no socket path: " + err.Error()}
	}
	defer closeSocket()
	client := http.Client{Timeout: pingTimeout, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
	}}
	deadline := time.After(time.Duration(item.TimeoutSeconds) * time.Second)
	for {
		if response, err := client.Get("http://docker/_ping"); err == nil {
			response.Body.Close()
			if response.StatusCode == http.StatusOK {
				return Result{Status: "ok", Path: found}
			}
		}
		select {
		case err := <-exited:
			exited <- err
			return Result{Status: "failed", Path: found, Detail: fmt.Sprintf("dockerd exited (%v): %s", err, clip(output.String()))}
		case <-deadline:
			return Result{Status: "failed", Path: found, Detail: fmt.Sprintf("dockerd did not answer /_ping within %d s: %s", item.TimeoutSeconds, clip(output.String()))}
		case <-time.After(200 * time.Millisecond):
		}
	}
}

// shortPath names directory/name within the 108 bytes of a socket address: through the doctor's own descriptor of directory when the
// full path of a deep root is longer.
func shortPath(directory, name string) (string, func(), error) {
	full := filepath.Join(directory, name)
	if len(full) < 100 {
		return full, func() {}, nil
	}
	handle, err := os.Open(directory)
	if err != nil {
		return "", nil, err
	}
	return fmt.Sprintf("/proc/self/fd/%d/%s", handle.Fd(), name), func() { handle.Close() }, nil
}

func stop(daemon *exec.Cmd, exited chan error) {
	syscall.Kill(-daemon.Process.Pid, syscall.SIGTERM)
	select {
	case <-exited:
	case <-time.After(stopGrace):
		syscall.Kill(-daemon.Process.Pid, syscall.SIGKILL)
		<-exited
	}
}

// command runs name (a path inside root) with root as its root directory; an unprivileged doctor maps itself to root in a new user
// namespace to be allowed the chroot.
func command(root string, env []string, name string, args ...string) *exec.Cmd {
	if root == "/" {
		cmd := exec.Command(name, args...)
		cmd.Env, cmd.SysProcAttr = env, &syscall.SysProcAttr{Setpgid: true}
		return cmd
	}
	cmd := exec.Command(name, args...)
	cmd.Path = name // resolved inside the chroot, not on the host
	cmd.Dir = "/"
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Chroot: root, Setpgid: true}
	if os.Geteuid() != 0 {
		cmd.SysProcAttr.Cloneflags = syscall.CLONE_NEWUSER
		cmd.SysProcAttr.UidMappings = []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Geteuid(), Size: 1}}
		cmd.SysProcAttr.GidMappings = []syscall.SysProcIDMap{{ContainerID: 0, HostID: os.Getegid(), Size: 1}}
	}
	return cmd
}

func run(root string, env []string, timeout time.Duration, name string, args ...string) (string, error) {
	cmd := command(root, env, name, args...)
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := cmd.Start(); err != nil {
		return "", err
	}
	var killed atomic.Bool
	timer := time.AfterFunc(timeout, func() { killed.Store(true); syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) })
	defer timer.Stop()
	err := cmd.Wait()
	if killed.Load() {
		// Said as such, so a slow image is not read as a tool without a version.
		err = fmt.Errorf("killed after the limit of %s", timeout)
	}
	return output.String(), err
}

// lookPath finds command in the search path of root, as a path inside root.
func lookPath(root string, search []string, command string) string {
	for _, directory := range search {
		if candidate := path.Join(directory, command); executable(root, candidate) {
			return candidate
		}
	}
	return ""
}

// executable tells whether name, a path inside root, is an executable regular file there.
func executable(root, name string) bool {
	host := resolve(root, name)
	if host == "" {
		return false
	}
	info, err := os.Stat(host)
	return err == nil && info.Mode().IsRegular() && info.Mode()&0o111 != 0
}

// resolve maps name, a path inside root, to the host path of what it names, following links as the root would see them (an absolute
// target restarts at root, never at the host's /). Empty when it does not exist or links too deep.
func resolve(root, name string) string {
	pending := strings.Split(strings.Trim(path.Clean("/"+name), "/"), "/")
	current := "/"
	for hops := 0; len(pending) > 0; {
		part := pending[0]
		pending = pending[1:]
		if part == "" || part == "." {
			continue
		}
		next := path.Join(current, part)
		info, err := os.Lstat(filepath.Join(root, next))
		if err != nil {
			return ""
		}
		if info.Mode()&os.ModeSymlink == 0 {
			current = next
			continue
		}
		if hops++; hops > 40 {
			return ""
		}
		target, err := os.Readlink(filepath.Join(root, next))
		if err != nil {
			return ""
		}
		if !path.IsAbs(target) {
			target = path.Join(current, target)
		}
		pending = append(strings.Split(strings.Trim(path.Clean(target), "/"), "/"), pending...)
		current = "/"
	}
	return filepath.Join(root, current)
}

// compare orders dotted versions numerically; a missing part counts as 0.
func compare(left, right string) int {
	a, b := strings.Split(left, "."), strings.Split(right, ".")
	for i := 0; i < len(a) || i < len(b); i++ {
		x, y := part(a, i), part(b, i)
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}

func part(parts []string, i int) int {
	if i >= len(parts) {
		return 0
	}
	n, _ := strconv.Atoi(parts[i])
	return n
}

func clip(text string) string {
	text = strings.TrimSpace(text)
	if len(text) > 400 {
		return text[:400] + "…"
	}
	return text
}
