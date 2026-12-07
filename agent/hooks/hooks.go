// Package hooks is the lifecycle hook agent of a Lambda MicroVM: it answers ready, honours run once (the boot of the guest) and makes
// terminate the trigger of the loss marker. Its boot role does the same boot where there are no hooks, triggered by its own start. It reads no request but run's, serves no diagnostics but the contract report of a verification
// run, and executes nothing it is sent.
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

	"softwarefactory/agent/contract"
	"softwarefactory/agent/doctor"
)

// Agent serves the hooks of one guest. Root is the guest's filesystem root ("/" in the guest; a test directory in tests): every guest
// path the agent touches is under it.
type Agent struct {
	Root    string
	Log     io.Writer
	once    sync.Once
	logLock sync.Mutex
	// The contract report of a verification run: requested at run, written once the doctor ends.
	verification struct {
		sync.Mutex
		requested bool
		report    []byte
	}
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

// run boots the guest the first time it is called: users, the session key, then (in the background) sshd and dockerd. A verification
// run (payload {"doctor":true}) boots nothing: it checks the Environment contract inside the guest and serves the report.
func (a *Agent) run(body io.Reader, entry map[string]any) {
	started := false
	a.once.Do(func() { started = true })
	if !started {
		entry["ignored"] = "run already handled"
		return
	}
	request := runPayload(body)
	if request.Doctor {
		entry["verification"] = "contract"
		a.verification.Lock()
		a.verification.requested = true
		a.verification.Unlock()
		go a.verify()
		return
	}
	a.start(sessionKey(request.Builder), entry)
}

// start boots the guest for the session key: users and the key, then (in the background) sshd and dockerd. The run hook and the boot role
// share it; only what triggers it differs.
func (a *Agent) start(key string, entry map[string]any) {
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

// verify runs the doctor over the guest's root and keeps its report for the host.
func (a *Agent) verify() {
	report, _ := json.Marshal(doctor.Check(a.Root, contract.Load()))
	a.verification.Lock()
	a.verification.report = report
	a.verification.Unlock()
}

// serveVerification answers a plain GET of /doctor: the report (200), 202 while the doctor runs, 404 outside a verification run.
func (a *Agent) serveVerification(w http.ResponseWriter) {
	a.verification.Lock()
	requested, report := a.verification.requested, a.verification.report
	a.verification.Unlock()
	switch {
	case !requested:
		http.Error(w, "", http.StatusNotFound)
	case report == nil:
		w.WriteHeader(http.StatusAccepted)
	default:
		w.Header().Set("content-type", "application/json")
		w.Write(report)
	}
}

type payload struct {
	Builder string `json:"builder"`
	Doctor  bool   `json:"doctor"`
	Boot    string `json:"boot"`
}

// runPayload is the run hook's payload; empty when the request does not carry one.
func runPayload(body io.Reader) payload {
	var request struct {
		RunHookPayload string `json:"runHookPayload"`
	}
	var result payload
	if json.NewDecoder(io.LimitReader(body, 64<<10)).Decode(&request) != nil || json.Unmarshal([]byte(request.RunHookPayload), &result) != nil {
		return payload{}
	}
	return result
}

// sessionKey is the builder's session public key, or "" when it is not one ed25519 key line.
func sessionKey(key string) string {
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

// Serve answers the hooks on hooksListener and carries SSH-over-WebSocket connections from sshListener to sshd until either fails; a
// plain GET of /doctor on sshListener is the contract report of a verification run.
func (a *Agent) Serve(hooksListener, sshListener net.Listener, sshd string) error {
	failed := make(chan error, 2)
	go func() { failed <- http.Serve(hooksListener, a) }()
	go func() { failed <- a.serveIngress(sshListener, sshd) }()
	return <-failed
}

// serveIngress carries SSH-over-WebSocket connections from listener to sshd; a plain GET of /doctor is the contract report of a
// verification run.
func (a *Agent) serveIngress(listener net.Listener, sshd string) error {
	bridge := Bridge(sshd)
	return http.Serve(listener, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/doctor" && r.Header.Get("Upgrade") == "" {
			a.serveVerification(w)
			return
		}
		bridge.ServeHTTP(w, r)
	}))
}
