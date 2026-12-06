package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// guest is a test root filesystem the hook agent boots, with stand-ins for sshd, dockerd and docker that record their calls.
type guest struct {
	rootfs
	hooks  string
	ssh    string
	init   int
	output chan map[string]any
}

const sessionKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl session"

// An image that already defines the reviewer as root and in docker: the agent decides the guest users, never the image.
const hostilePasswd = "root:x:0:0:root:/root:/bin/sh\nreviewer:x:0:0::/root:/bin/sh\nalice:x:1000:1000::/home/alice:/bin/sh\n"
const hostileGroup = "root:x:0:\ndocker:x:101:reviewer,alice\nwheel:x:10:reviewer\nalice:x:1000:\n"
const hostileShadow = "root:*::0:::::\nreviewer::::::::\nalice:!::0:::::\n"

func newGuest(t *testing.T) *guest {
	t.Helper()
	g := &guest{rootfs: newRootfs(t), output: make(chan map[string]any, 16)}
	g.write(t, "etc/passwd", hostilePasswd, 0o644)
	g.write(t, "etc/group", hostileGroup, 0o644)
	g.write(t, "etc/shadow", hostileShadow, 0o640)
	// sshd daemonizes: it returns at once and leaves a process behind, which outlives it as an orphan for a moment.
	g.write(t, "usr/sbin/sshd", "#!/bin/sh\necho \"$@\" >> \"$0.calls\"\n( sleep 2 ) &\necho $! > \"$0.orphan\"\nexit 0\n", 0o755)
	g.write(t, "usr/bin/dockerd", "#!/bin/sh\necho \"$@\" >> \"$0.calls\"\nexec sleep 300\n", 0o755)
	g.write(t, "usr/bin/docker", "#!/bin/sh\necho \"$@\" >> \"$0.calls\"\ncase \"$1 $2\" in info*) exit 0;; *fail*) echo refused; exit 1;; esac\necho pulled \"$2\"\n", 0o755)
	for _, directory := range []string{"var/log", "run", "opt/factory"} {
		os.MkdirAll(g.path(directory), 0o755)
	}
	return g
}

// start runs the agent on the guest, on free loopback ports; the whole process group is ended with the test.
func (g *guest) start(t *testing.T) {
	t.Helper()
	command := exec.Command(agentBinary, "hooks", "--root", string(g.rootfs), "--hooks-listen", "127.0.0.1:0", "--ssh-listen", "127.0.0.1:0")
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	command.Stderr = os.Stderr
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	g.init = command.Process.Pid
	t.Cleanup(func() {
		syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
		command.Wait()
	})
	go func() {
		for lines := bufio.NewScanner(stdout); lines.Scan(); {
			var entry map[string]any
			if json.Unmarshal(lines.Bytes(), &entry) == nil {
				g.output <- entry
			}
		}
		close(g.output)
	}()
	listening := g.next(t)["listening"].(map[string]any)
	g.hooks = "http://" + listening["hooks"].(string)
	g.ssh = "http://" + listening["ssh"].(string)
}

// next is the agent's next log line.
func (g *guest) next(t *testing.T) map[string]any {
	t.Helper()
	select {
	case entry, ok := <-g.output:
		if !ok {
			t.Fatal("the agent ended")
		}
		return entry
	case <-time.After(60 * time.Second):
		t.Fatal("no log line from the agent")
	}
	return nil
}

// post calls one hook and returns its log line.
func (g *guest) post(t *testing.T, hook, body string) map[string]any {
	t.Helper()
	response, err := http.Post(g.hooks+"/2025-01-01/microvm/hooks/"+hook, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	answer, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != 200 || string(answer) != "{}" {
		t.Fatalf("%s answered %d %q", hook, response.StatusCode, answer)
	}
	return g.next(t)
}

func runPayload(key string) string {
	inner, _ := json.Marshal(map[string]string{"builder": key})
	outer, _ := json.Marshal(map[string]string{"runHookPayload": string(inner)})
	return string(outer)
}

func (g *guest) read(t *testing.T, name string) string {
	t.Helper()
	content, err := os.ReadFile(g.path(name))
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

// booted waits for the boot's end marker.
func (g *guest) booted(t *testing.T) string {
	t.Helper()
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if content, err := os.ReadFile(g.path("var/log/factory-done")); err == nil {
			return string(content)
		}
	}
	t.Fatal("the boot never ended")
	return ""
}

func lines(text string) []string { return strings.Split(strings.TrimSpace(text), "\n") }

func TestReadyIsAnsweredWithoutBootingAnything(t *testing.T) {
	g := newGuest(t)
	g.start(t)
	if entry := g.post(t, "ready", ""); entry["hook"] != "ready" {
		t.Fatalf("log %v", entry)
	}
	// Only the hooks are served: nothing answers a read.
	if response, err := http.Get(g.hooks + "/"); err != nil || response.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("GET answered %v %v", response, err)
	}
	if g.read(t, "etc/passwd") != hostilePasswd {
		t.Error("ready changed the users")
	}
	if _, err := os.Stat(g.path("usr/sbin/sshd.calls")); err == nil {
		t.Error("ready started sshd")
	}
}

func TestRunWritesTheGuestUsersOverWhateverTheImageDefined(t *testing.T) {
	g := newGuest(t)
	g.start(t)
	if entry := g.post(t, "run", runPayload(sessionKey)); entry["error"] != nil || entry["key"] != nil {
		t.Fatalf("log %v", entry)
	}
	passwd := lines(g.read(t, "etc/passwd"))
	want := []string{
		"root:x:0:0:root:/root:/bin/sh",
		"alice:x:1000:1000::/home/alice:/bin/sh",
		"builder:x:1001:1001::/home/builder:/bin/sh",
		"reviewer:x:1002:1002::/home/reviewer:/bin/sh",
	}
	if strings.Join(passwd, "\n") != strings.Join(want, "\n") {
		t.Errorf("passwd:\n%s", strings.Join(passwd, "\n"))
	}
	group := strings.Join(lines(g.read(t, "etc/group")), "\n")
	if group != "root:x:0:\ndocker:x:101:alice,builder\nwheel:x:10:\nalice:x:1000:\nbuilder:x:1001:\nreviewer:x:1002:" {
		t.Errorf("group: only builder joins docker, reviewer is in no group:\n%s", group)
	}
	shadow := strings.Join(lines(g.read(t, "etc/shadow")), "\n")
	if shadow != "root:*::0:::::\nalice:!::0:::::\nbuilder:*::0:99999:7:::\nreviewer:*::0:99999:7:::" {
		t.Errorf("shadow: both accounts usable by key only, never locked:\n%s", shadow)
	}
	if info, _ := os.Stat(g.path("etc/shadow")); info.Mode().Perm() != 0o640 {
		t.Errorf("shadow mode %v", info.Mode())
	}
	for _, user := range []string{"builder", "reviewer"} {
		if got := g.read(t, "etc/ssh/authorized/"+user); got != sessionKey+"\n" {
			t.Errorf("%s authorized: %q", user, got)
		}
	}
	if os.Geteuid() == 0 {
		for name, uid := range map[string]uint32{"workspace": 1001, "artifacts": 1001, "home/builder": 1001, "home/reviewer": 1002, "etc/ssh/authorized": 0} {
			info, err := os.Stat(g.path(name))
			if err != nil || info.Sys().(*syscall.Stat_t).Uid != uid {
				t.Errorf("%s: owner wanted %d (%v)", name, uid, err)
			}
		}
	}
}

func TestAnImageWithoutADockerGroupGetsOneForTheBuilderAlone(t *testing.T) {
	g := newGuest(t)
	g.write(t, "etc/group", "root:x:0:\n", 0o644)
	g.start(t)
	g.post(t, "run", runPayload(sessionKey))
	if group := strings.Join(lines(g.read(t, "etc/group")), "\n"); group != "root:x:0:\ndocker:x:900:builder\nbuilder:x:1001:\nreviewer:x:1002:" {
		t.Errorf("group:\n%s", group)
	}
}

func TestRunBootsSshdAndDockerdOnceWithTheFactoryConfiguration(t *testing.T) {
	g := newGuest(t)
	g.write(t, "opt/factory/declared-images", "docker.io/library/a@sha256:"+strings.Repeat("a", 64)+"\n\n", 0o644)
	g.start(t)
	g.post(t, "run", runPayload(sessionKey))
	other := strings.Replace(sessionKey, "session", "other", 1)
	if entry := g.post(t, "run", runPayload(other)); entry["ignored"] == nil {
		t.Errorf("a second run is ignored: %v", entry)
	}
	if done := g.booted(t); done != "boot-done pull=0\n" {
		t.Errorf("marker %q", done)
	}
	if got := g.read(t, "etc/ssh/authorized/builder"); got != sessionKey+"\n" {
		t.Errorf("the second run changed the key: %q", got)
	}
	if calls := lines(g.read(t, "usr/sbin/sshd.calls")); len(calls) != 1 || calls[0] != "-f /etc/ssh/factory_sshd_config -E /var/log/factory-sshd.log" {
		t.Errorf("sshd calls %q", calls)
	}
	if calls := lines(g.read(t, "usr/bin/dockerd.calls")); len(calls) != 1 || calls[0] != "" {
		t.Errorf("dockerd calls %q", calls)
	}
	if calls := lines(g.read(t, "usr/bin/docker.calls")); calls[len(calls)-1] != "pull docker.io/library/a@sha256:"+strings.Repeat("a", 64) {
		t.Errorf("docker calls %q", calls)
	}
	config := g.read(t, "etc/ssh/factory_sshd_config")
	for _, line := range []string{
		"ListenAddress 127.0.0.1", "PasswordAuthentication no", "PermitRootLogin no", "AllowUsers builder reviewer",
		"AuthorizedKeysFile /etc/ssh/authorized/%u", "HostKey /etc/ssh/factory_host_ed25519",
	} {
		if !strings.Contains(config, "\n"+line+"\n") {
			t.Errorf("sshd_config lacks %q", line)
		}
	}
	if !strings.HasSuffix(config, "\nMatch User reviewer\n    DisableForwarding yes\n    PermitTTY no\n") {
		t.Errorf("sshd_config: the reviewer gets neither forwarding nor a terminal:\n%s", config)
	}
	info, err := os.Stat(g.path("run/factory/terminate"))
	if err != nil || info.Mode()&os.ModeNamedPipe == 0 || info.Mode().Perm() != 0o644 {
		t.Errorf("trigger %v %v", info, err)
	}
	if _, err := os.Stat(g.path("run/factory/marker")); err != nil {
		t.Error(err)
	}
	g.checkHostKey(t)
}

// checkHostKey: the key the boot generated is one OpenSSH reads, and its public half is the .pub beside it.
func (g *guest) checkHostKey(t *testing.T) {
	t.Helper()
	key := g.path("etc/ssh/factory_host_ed25519")
	if info, err := os.Stat(key); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("host key %v %v", info, err)
	}
	keygen, err := exec.LookPath("ssh-keygen")
	if err != nil {
		t.Log("ssh-keygen absent: the host key format is not checked by OpenSSH")
		return
	}
	derived, err := exec.Command(keygen, "-y", "-f", key).Output()
	if err != nil {
		t.Fatalf("ssh-keygen refuses the host key: %v", err)
	}
	if public := g.read(t, "etc/ssh/factory_host_ed25519.pub"); strings.TrimSpace(string(derived)) != strings.TrimSpace(public) {
		t.Errorf("public %q, derived %q", public, derived)
	}
}

func TestAFailedPullIsReportedInTheBootMarkerAndTheBootStillEnds(t *testing.T) {
	g := newGuest(t)
	g.write(t, "opt/factory/declared-images", "docker.io/library/fail@sha256:"+strings.Repeat("b", 64)+"\n", 0o644)
	g.start(t)
	g.post(t, "run", runPayload(sessionKey))
	if done := g.booted(t); done != "boot-done pull=1\n" {
		t.Errorf("marker %q", done)
	}
	if log := g.read(t, "var/log/factory-pull.log"); !strings.Contains(log, "refused") {
		t.Errorf("pull log %q", log)
	}
}

func TestAPayloadWithoutAValidSessionKeyAuthorizesNobodyAndTheGuestStillBoots(t *testing.T) {
	for _, payload := range []string{"", "{", runPayload("ssh-rsa AAAA"), runPayload(sessionKey + "\nssh-ed25519 AAAA second")} {
		g := newGuest(t)
		g.start(t)
		if entry := g.post(t, "run", payload); entry["key"] == nil {
			t.Errorf("%q: log %v", payload, entry)
		}
		g.booted(t)
		if _, err := os.Stat(g.path("etc/ssh/authorized/builder")); err == nil {
			t.Errorf("%q authorized a key", payload)
		}
		if !strings.Contains(g.read(t, "etc/passwd"), "\nreviewer:x:1002:") {
			t.Errorf("%q: users not written", payload)
		}
	}
}

func TestTerminateWithoutAnArmedHolderDoesNothingAndReadsNothingOfItsRequest(t *testing.T) {
	g := newGuest(t)
	g.start(t)
	g.post(t, "run", runPayload(sessionKey))
	g.booted(t)
	// A request announcing a body it never sends: an agent that read it would never answer.
	connection, err := net.Dial("tcp", strings.TrimPrefix(g.hooks, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	fmt.Fprintf(connection, "POST /terminate HTTP/1.1\r\nHost: guest\r\nContent-Length: 1000000\r\n\r\n{\"remote\":")
	connection.SetReadDeadline(time.Now().Add(10 * time.Second))
	response, err := http.ReadResponse(bufio.NewReader(connection), nil)
	if err != nil || response.StatusCode != 200 {
		t.Fatalf("terminate answered %v %v", response, err)
	}
	if entry := g.next(t); entry["hook"] != "terminate" || entry["marker"] != "unarmed" {
		t.Errorf("log %v", entry)
	}
}

func TestTerminatePullsTheTriggerOfTheArmedHolderAndWaitsForItsPush(t *testing.T) {
	g := newGuest(t)
	g.start(t)
	g.post(t, "run", runPayload(sessionKey))
	g.booted(t)
	// The holder the host arms: it announces itself, waits on the trigger, and records its one push.
	heard := make(chan string, 1)
	go func() {
		state := g.path("run/factory/marker")
		os.WriteFile(filepath.Join(state, "ready"), nil, 0o644)
		trigger, err := os.Open(g.path("run/factory/terminate"))
		if err != nil {
			heard <- err.Error()
			return
		}
		line, _ := bufio.NewReader(trigger).ReadString('\n')
		trigger.Close()
		time.Sleep(300 * time.Millisecond)
		os.WriteFile(filepath.Join(state, "done"), []byte("push=0\n"), 0o644)
		heard <- line
	}()
	if entry := g.post(t, "terminate", `{"remote":"https://example.invalid/x.git"}`); entry["marker"] != "done" {
		t.Errorf("log %v", entry)
	}
	if line := <-heard; line != "terminate\n" {
		t.Errorf("the holder read %q", line)
	}
}

func TestTheAgentAdoptsAndReapsTheOrphansOfTheGuest(t *testing.T) {
	g := newGuest(t)
	g.start(t)
	g.post(t, "run", runPayload(sessionKey))
	g.booted(t)
	orphan := strings.TrimSpace(g.read(t, "usr/sbin/sshd.orphan"))
	state := func() []string {
		stat, err := os.ReadFile(filepath.Join("/proc", orphan, "stat"))
		if err != nil {
			return nil
		}
		return strings.Fields(string(stat[strings.LastIndexByte(string(stat), ')')+2:]))
	}
	if fields := state(); fields == nil || fields[1] != fmt.Sprint(g.init) {
		t.Fatalf("the process sshd left behind is not the agent's: %v", fields)
	}
	// Once it ends, it must be gone: an orphan nobody reaps stays a zombie.
	for deadline := time.Now().Add(10 * time.Second); state() != nil; time.Sleep(100 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("the orphan was never reaped: %v", state())
		}
	}
}

// doctor is what a plain GET of /doctor on the ingress port answers.
func (g *guest) doctor(t *testing.T) (int, string) {
	t.Helper()
	response, err := http.Get(g.ssh + "/doctor")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(body)
}

func TestAVerificationRunChecksTheContractInsideTheGuestAndServesTheReportOnTheIngressPort(t *testing.T) {
	g := newGuest(t)
	g.start(t)
	if status, _ := g.doctor(t); status != http.StatusNotFound {
		t.Fatalf("before run, /doctor answered %d", status)
	}
	g.post(t, "run", `{"runHookPayload":"{\"doctor\":true}"}`)
	var body string
	for deadline := time.Now().Add(60 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		status, answer := g.doctor(t)
		if status == http.StatusOK {
			body = answer
			break
		}
		if status != http.StatusAccepted || time.Now().After(deadline) {
			t.Fatalf("/doctor answered %d %q", status, answer)
		}
	}
	var report struct {
		Contract string
		Items    []struct{ ID, Status string }
	}
	if err := json.Unmarshal([]byte(body), &report); err != nil {
		t.Fatalf("report %q: %v", body, err)
	}
	// The test root has stand-in shell scripts and no /bin/sh: the contract is unmet, with every item reported at once.
	if report.Contract != "unmet" || len(report.Items) < 8 {
		t.Errorf("report %+v", report)
	}
	// A verification run boots nothing: no users, no sshd, no dockerd of the Factory.
	if _, err := os.Stat(g.path("usr/sbin/sshd.calls")); err == nil {
		t.Error("a verification run started sshd")
	}
	if got := g.read(t, "etc/passwd"); got != hostilePasswd {
		t.Errorf("a verification run wrote the users:\n%s", got)
	}
}
