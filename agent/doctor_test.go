package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// The binary under test and the fake tool, built once into a private directory.
var agentBinary, fakeTool string

func TestMain(m *testing.M) {
	directory, err := os.MkdirTemp("", "factory-agent-test-")
	if err != nil {
		panic(err)
	}
	agentBinary = filepath.Join(directory, "factory-agent")
	fakeTool = filepath.Join(directory, "faketool")
	for _, build := range [][]string{{"-o", agentBinary, "."}, {"-o", fakeTool, "./testdata/faketool"}} {
		command := exec.Command("go", append([]string{"build"}, build...)...)
		command.Env = append(os.Environ(), "CGO_ENABLED=0")
		if output, err := command.CombinedOutput(); err != nil {
			panic(string(output))
		}
	}
	code := m.Run()
	os.RemoveAll(directory)
	os.Exit(code)
}

type item struct {
	ID      string `json:"id"`
	Status  string `json:"status"`
	Found   string `json:"found"`
	Minimum string `json:"minimum"`
	Path    string `json:"path"`
	Detail  string `json:"detail"`
}

type report struct {
	Contract string `json:"contract"`
	Items    []item `json:"items"`
}

// rootfs is a test root filesystem in a temporary directory.
type rootfs string

func newRootfs(t *testing.T) rootfs {
	return rootfs(t.TempDir())
}

func (r rootfs) path(name string) string { return filepath.Join(string(r), name) }

func (r rootfs) write(t *testing.T, name, content string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(r.path(name)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(r.path(name), []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func (r rootfs) link(t *testing.T, name, target string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(r.path(name)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, r.path(name)); err != nil {
		t.Fatal(err)
	}
}

// tool places the fake tool at name, answering every call with output.
func (r rootfs) tool(t *testing.T, name, output string) {
	t.Helper()
	bytes, err := os.ReadFile(fakeTool)
	if err != nil {
		t.Fatal(err)
	}
	r.write(t, name, string(bytes), 0o755)
	r.write(t, name+".out", output, 0o644)
}

func (r rootfs) caBundle(t *testing.T, name string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "test root"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	r.write(t, name, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), 0o644)
}

// complete gives r every item of the contract at a version above its minimum, on a merged-/usr layout whose /bin/sh is an absolute link.
func (r rootfs) complete(t *testing.T) {
	t.Helper()
	r.link(t, "bin", "usr/bin")
	r.link(t, "sbin", "usr/sbin")
	r.tool(t, "usr/bin/git", "git version 2.47.3\n")
	r.tool(t, "usr/bin/gh", "gh version 2.83.0 (2025-11-04)\nhttps://github.com/cli/cli/releases/tag/v2.83.0\n")
	r.tool(t, "usr/bin/docker", "Docker version 29.5.2, build 1234567\n")
	r.tool(t, "usr/bin/dockerd", "Docker version 29.5.2, build 1234567\n")
	r.tool(t, "usr/sbin/sshd", "unknown option -- V\nOpenSSH_9.2p1 Debian-2+deb12u7, OpenSSL 3.0.17 1 Jul 2025\nusage: sshd [-46DdeGiqTtV]\n")
	r.tool(t, "usr/bin/python3", "Python 3.11.2\n")
	r.tool(t, "usr/bin/bash", "GNU bash, version 5.2.15(1)-release (x86_64-pc-linux-gnu)\n")
	r.tool(t, "usr/bin/env", "")
	for _, name := range guestUtilities {
		r.tool(t, "usr/bin/"+name, "")
	}
	r.tool(t, "usr/bin/dash", "ok")
	r.link(t, "usr/bin/sh", "/usr/bin/dash")
	r.caBundle(t, "etc/ssl/certs/ca-certificates.crt")
}

// runsToolsInTheRoot marks a test whose verdict comes from running the root's tools. As an ordinary user the doctor runs them in a
// chroot inside a new user namespace, which a host without unprivileged user namespaces refuses: there every such tool fails to
// start, and a test expecting a failure would pass without proving anything.
func runsToolsInTheRoot(t *testing.T) {
	t.Helper()
	requires(t, "unprivileged-namespaces", "the doctor runs the root's tools in a chroot inside a new user namespace")
}

func runDoctor(t *testing.T, root rootfs) (report, int) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	command := exec.Command(agentBinary, "doctor", "--root", string(root))
	command.Stdout, command.Stderr = &stdout, &stderr
	err := command.Run()
	code := 0
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	var result report
	if err := json.Unmarshal(stdout.Bytes(), &result); err != nil {
		t.Fatalf("doctor printed no report (%v): %s %s", err, stdout.String(), stderr.String())
	}
	return result, code
}

func byID(result report) map[string]item {
	items := map[string]item{}
	for _, entry := range result.Items {
		items[entry.ID] = entry
	}
	return items
}

func statuses(result report) map[string]string {
	found := map[string]string{}
	for _, entry := range result.Items {
		found[entry.ID] = entry.Status
	}
	return found
}

var contractItems = []string{"git", "gh", "docker", "dockerd", "sshd", "python3", "bash", "env", "sh", "utilities", "ca-certificates", "dockerd-starts"}

// The programs the Factory's own guest scripts run by name.
var guestUtilities = []string{"awk", "cat", "grep", "head", "ln", "mkdir", "mount", "mv", "readlink", "rm", "rmdir", "seq", "setsid", "sleep", "sync", "tail", "timeout", "wc"}

func TestAnEmptyRootfsFailsTheContractListingEveryItemAtOnce(t *testing.T) {
	result, code := runDoctor(t, newRootfs(t))
	if code != 1 || result.Contract != "unmet" {
		t.Fatalf("exit %d, contract %q: want 1 and unmet", code, result.Contract)
	}
	got := statuses(result)
	for _, id := range contractItems {
		if got[id] == "ok" || got[id] == "" {
			t.Errorf("%s: status %q, want a failure", id, got[id])
		}
	}
	if len(result.Items) != len(contractItems) {
		t.Errorf("%d items reported, want %d: %v", len(result.Items), len(contractItems), got)
	}
	for _, id := range []string{"git", "gh", "docker", "dockerd", "sshd", "python3", "bash", "env", "sh", "utilities", "ca-certificates"} {
		if got[id] != "missing" {
			t.Errorf("%s: status %q, want missing", id, got[id])
		}
	}
}

func TestARootfsWithEveryToolAtItsMinimumOrLaterMeetsTheContract(t *testing.T) {
	runsToolsInTheRoot(t)
	root := newRootfs(t)
	root.complete(t)
	result, code := runDoctor(t, root)
	if code != 0 || result.Contract != "met" {
		t.Fatalf("exit %d, contract %q: want 0 and met; %+v", code, result.Contract, result.Items)
	}
	items := byID(result)
	for id, want := range map[string]string{"git": "2.47.3", "gh": "2.83.0", "docker": "29.5.2", "dockerd": "29.5.2", "sshd": "9.2", "python3": "3.11.2", "bash": "5.2.15"} {
		if items[id].Found != want {
			t.Errorf("%s: found %q, want %q", id, items[id].Found, want)
		}
	}
	if items["sshd"].Path != "/usr/sbin/sshd" || items["sh"].Path != "/bin/sh" {
		t.Errorf("paths are the root's own: sshd %q, sh %q", items["sshd"].Path, items["sh"].Path)
	}
}

func TestAToolBelowItsMinimumIsOutdatedWithTheVersionFoundAndTheMinimum(t *testing.T) {
	runsToolsInTheRoot(t)
	root := newRootfs(t)
	root.complete(t)
	root.tool(t, "usr/bin/git", "git version 2.30.9\n")
	root.tool(t, "usr/sbin/sshd", "OpenSSH_8.4p1 Debian-5+deb11u3, OpenSSL 1.1.1w\n")
	result, code := runDoctor(t, root)
	if code != 1 || result.Contract != "unmet" {
		t.Fatalf("exit %d, contract %q: want 1 and unmet", code, result.Contract)
	}
	items := byID(result)
	if got := items["git"]; got.Status != "outdated" || got.Found != "2.30.9" || got.Minimum != "2.31.0" {
		t.Errorf("git: %+v", got)
	}
	if got := items["sshd"]; got.Status != "outdated" || got.Found != "8.4" || got.Minimum != "8.7" {
		t.Errorf("sshd: %+v", got)
	}
	if got := statuses(result); got["gh"] != "ok" || got["dockerd-starts"] != "ok" {
		t.Errorf("the other items are still reported on their own: %v", got)
	}
}

func TestAToolTheFactoryRunsByAbsolutePathIsMissingWhenItLivesElsewhereOnThePath(t *testing.T) {
	root := newRootfs(t)
	root.complete(t)
	for _, name := range []string{"git", "gh", "docker", "python3", "bash", "env"} {
		os.Remove(root.path("usr/bin/" + name))
		os.Remove(root.path("usr/bin/" + name + ".out"))
	}
	root.tool(t, "usr/local/bin/git", "git version 2.47.3\n")
	root.tool(t, "usr/local/bin/gh", "gh version 2.83.0 (2025-11-04)\n")
	root.tool(t, "usr/local/bin/docker", "Docker version 29.5.2, build 1234567\n")
	root.tool(t, "usr/local/bin/python3", "Python 3.12.1\n")
	root.tool(t, "usr/local/bin/bash", "GNU bash, version 5.2.15(1)-release\n")
	root.tool(t, "usr/local/bin/env", "")
	result, code := runDoctor(t, root)
	if code != 1 {
		t.Fatalf("exit %d, want 1", code)
	}
	items := byID(result)
	for id, path := range map[string]string{"git": "/usr/bin/git", "gh": "/usr/bin/gh", "docker": "/usr/bin/docker", "python3": "/usr/bin/python3", "bash": "/bin/bash", "env": "/usr/bin/env"} {
		if got := items[id]; got.Status != "missing" || !bytes.Contains([]byte(got.Detail), []byte(path)) {
			t.Errorf("%s: %+v, want missing at %s", id, got, path)
		}
	}
}

func TestAPythonOlderThanTheFactorysGuestProgramsNeedIsOutdated(t *testing.T) {
	runsToolsInTheRoot(t)
	root := newRootfs(t)
	root.complete(t)
	root.tool(t, "usr/bin/python3", "Python 3.5.10\n")
	result, _ := runDoctor(t, root)
	if got := byID(result)["python3"]; got.Status != "outdated" || got.Found != "3.5.10" || got.Minimum != "3.6" || got.Path != "/usr/bin/python3" {
		t.Errorf("python3: %+v", got)
	}
}

func TestAMissingUtilityIsNamedAndTheOthersAreNot(t *testing.T) {
	root := newRootfs(t)
	root.complete(t)
	os.Remove(root.path("usr/bin/timeout"))
	os.Remove(root.path("usr/bin/setsid"))
	result, code := runDoctor(t, root)
	if code != 1 {
		t.Fatalf("exit %d, want 1", code)
	}
	if got := byID(result)["utilities"]; got.Status != "missing" || got.Detail != "not found: setsid, timeout" {
		t.Errorf("utilities: %+v", got)
	}
}

func TestADockerdThatExitsFailsTheStartWithItsOutput(t *testing.T) {
	runsToolsInTheRoot(t)
	root := newRootfs(t)
	root.complete(t)
	root.write(t, "usr/bin/dockerd.exit", "1", 0o644)
	root.write(t, "usr/bin/dockerd.out", "Docker version 29.5.2, build 1234567\nfailed to start daemon: no cgroup mount\n", 0o644)
	result, code := runDoctor(t, root)
	if code != 1 {
		t.Fatalf("exit %d, want 1", code)
	}
	got := byID(result)["dockerd-starts"]
	if got.Status != "failed" || !bytes.Contains([]byte(got.Detail), []byte("no cgroup mount")) {
		t.Errorf("dockerd-starts: %+v", got)
	}
	if entries, _ := filepath.Glob(root.path(".factory-doctor-*")); len(entries) != 0 {
		t.Errorf("the doctor leaves its private directory behind: %v", entries)
	}
}

func TestAShellThatFailsThePosixProbeFailsTheShellItem(t *testing.T) {
	runsToolsInTheRoot(t)
	root := newRootfs(t)
	root.complete(t)
	root.write(t, "usr/bin/dash.out", "sh: syntax error", 0o644)
	root.write(t, "usr/bin/dash.exit", "2", 0o644)
	result, _ := runDoctor(t, root)
	if got := byID(result)["sh"]; got.Status != "failed" {
		t.Errorf("sh: %+v", got)
	}
}

func TestAToolThatPrintsNoVersionFails(t *testing.T) {
	runsToolsInTheRoot(t)
	root := newRootfs(t)
	root.complete(t)
	root.tool(t, "usr/bin/gh", "command not found\n")
	result, _ := runDoctor(t, root)
	if got := byID(result)["gh"]; got.Status != "failed" || got.Path != "/usr/bin/gh" {
		t.Errorf("gh: %+v", got)
	}
}

func TestALinkLeavingTheRootIsFollowedInsideTheRootNeverOnTheHost(t *testing.T) {
	root := newRootfs(t)
	root.complete(t)
	os.Remove(root.path("usr/bin/git"))
	// On the host, /proc/self/exe exists and is executable; inside the root it does not.
	root.link(t, "usr/bin/git", "/proc/self/exe")
	result, _ := runDoctor(t, root)
	if got := byID(result)["git"]; got.Status != "missing" {
		t.Errorf("git: %+v", got)
	}
}

func TestAnUnknownRoleIsAUsageError(t *testing.T) {
	err := exec.Command(agentBinary, "repair").Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 2 {
		t.Errorf("exit %v, want 2", err)
	}
}

func TestTheDocumentationCarriesTheContractTableOfThisSource(t *testing.T) {
	table, err := exec.Command(agentBinary, "contract").Output()
	if err != nil {
		t.Fatal(err)
	}
	documentation, err := os.ReadFile("../docs/environment-contract.md")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(documentation, table) {
		t.Errorf("docs/environment-contract.md lacks the table `factory-agent contract` prints:\n%s", table)
	}
	for _, id := range contractItems {
		if !bytes.Contains(table, []byte("| `"+id+"` |")) {
			t.Errorf("the table lacks %s", id)
		}
	}
}
