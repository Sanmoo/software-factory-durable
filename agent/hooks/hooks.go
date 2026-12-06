// Package hooks is the lifecycle hook agent of a Lambda MicroVM: it answers ready, honours run once (the boot of the guest) and makes
// terminate the trigger of the loss marker. It reads no request but run's, serves no diagnostics and executes nothing it is sent.
package hooks

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Agent serves the hooks of one guest. Root is the guest's filesystem root ("/" in the guest; a test directory in tests): every guest
// path the agent touches is under it.
type Agent struct {
	Root    string
	Log     io.Writer
	once    sync.Once
	logLock sync.Mutex
}

// Guest paths, shared with the host's programs (the loss marker holder and the boot wait read the same ones).
const (
	authorizedDirectory = "/etc/ssh/authorized"
	terminateFIFO       = "/run/factory/terminate"
	markerDirectory     = "/run/factory/marker"
	bootDone            = "/var/log/factory-done"
)

// terminateWait bounds terminate's wait for the holder's push: inside the 60 s the service gives the hook.
const terminateWait = 45 * time.Second

// ServeHTTP answers every POST with {} after its hook, named by the last path segment.
func (a *Agent) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "", http.StatusMethodNotAllowed)
		return
	}
	entry := map[string]any{"hook": path.Base(r.URL.Path)}
	switch entry["hook"] {
	case "run":
		a.run(r.Body, entry)
	case "terminate":
		// Nothing of the request is read: the caller chooses no remote, ref, command or credential.
		entry["marker"] = a.pullTrigger(terminateWait)
	}
	a.print(entry)
	w.Header().Set("content-type", "application/json")
	w.Write([]byte("{}"))
}

// run boots the guest the first time it is called: users, the session key, then (in the background) sshd and dockerd.
func (a *Agent) run(body io.Reader, entry map[string]any) {
	started := false
	a.once.Do(func() { started = true })
	if !started {
		entry["ignored"] = "run already handled"
		return
	}
	key := sessionKey(body)
	accounts, err := writeAccounts(a.Root)
	if err != nil {
		entry["error"] = "accounts: " + err.Error()
	}
	if err := a.prepareDirectories(accounts, key); err != nil {
		entry["error"] = "directories: " + err.Error()
	}
	if key == "" {
		entry["key"] = "absent or invalid"
	}
	go a.boot(accounts)
}

// sessionKey is the builder's session public key from the run payload, or "" when it is not one ed25519 key line.
func sessionKey(body io.Reader) string {
	var request struct {
		RunHookPayload string `json:"runHookPayload"`
	}
	var payload struct {
		Builder string `json:"builder"`
	}
	if json.NewDecoder(io.LimitReader(body, 64<<10)).Decode(&request) != nil || json.Unmarshal([]byte(request.RunHookPayload), &payload) != nil {
		return ""
	}
	key := payload.Builder
	if !strings.HasPrefix(key, "ssh-ed25519 ") || strings.ContainsAny(key, "\r\n") || len(key) >= 1024 {
		return ""
	}
	return key
}

// prepareDirectories creates the users' homes, the workspace and artifacts the builder alone owns, and authorizes the one session key
// for both users: which user a call runs as is the host's choice.
func (a *Agent) prepareDirectories(accounts map[string]account, key string) error {
	b := accounts[builder]
	for _, directory := range []struct {
		name  string
		owner account
	}{
		{"/home/builder", b},
		{"/home/reviewer", accounts[reviewer]},
		{"/workspace", b},
		{"/artifacts", b},
		{authorizedDirectory, account{}},
	} {
		if err := a.directory(directory.name, 0o755, directory.owner); err != nil {
			return err
		}
	}
	if key == "" {
		return nil
	}
	for _, user := range []string{builder, reviewer} {
		name := a.path(authorizedDirectory, user)
		if err := os.WriteFile(name, []byte(key+"\n"), 0o644); err != nil {
			return err
		}
		os.Chmod(name, 0o644)
	}
	return nil
}

// directory creates name under root with mode and owner; ownership is only changed by a privileged agent.
func (a *Agent) directory(name string, mode os.FileMode, owner account) error {
	host := a.path(name)
	if err := os.MkdirAll(host, mode); err != nil {
		return err
	}
	if err := os.Chmod(host, mode); err != nil {
		return err
	}
	if os.Geteuid() == 0 {
		return os.Lchown(host, owner.uid, owner.gid)
	}
	return nil
}

// pullTrigger pulls the trigger of the loss marker holder the host armed and waits for its one push. No reader on the trigger means no
// holder is armed, and nothing happens.
func (a *Agent) pullTrigger(wait time.Duration) string {
	fifo, ready, done := a.path(terminateFIFO), a.path(markerDirectory, "ready"), a.path(markerDirectory, "done")
	trigger := -1
	// A holder that announced itself may be an instant away from waiting on the trigger: give it two seconds, and nobody else any.
	for attempt := 0; ; attempt++ {
		descriptor, err := syscall.Open(fifo, syscall.O_WRONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
		if err == nil {
			trigger = descriptor
			break
		}
		if attempt == 10 || !exists(ready) || exists(done) {
			return "unarmed"
		}
		time.Sleep(200 * time.Millisecond)
	}
	_, err := syscall.Write(trigger, []byte("terminate\n"))
	syscall.Close(trigger)
	if err != nil {
		return "unarmed"
	}
	for deadline := time.Now().Add(wait); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		if exists(done) {
			return "done"
		}
	}
	return "timeout"
}

func exists(name string) bool {
	_, err := os.Lstat(name)
	return err == nil
}

// path maps a guest path to the agent's view of it.
func (a *Agent) path(parts ...string) string {
	return filepath.Join(append([]string{a.Root}, parts...)...)
}

// print writes one JSON line of the hook log.
func (a *Agent) print(entry map[string]any) {
	line, _ := json.Marshal(entry)
	a.logLock.Lock()
	defer a.logLock.Unlock()
	fmt.Fprintln(a.Log, string(line))
}

// Serve answers the hooks on hooksListener and carries SSH-over-WebSocket connections from sshListener to sshd until either fails.
func (a *Agent) Serve(hooksListener, sshListener net.Listener, sshd string) error {
	failed := make(chan error, 2)
	go func() { failed <- http.Serve(hooksListener, a) }()
	go func() { failed <- http.Serve(sshListener, Bridge(sshd)) }()
	return <-failed
}
