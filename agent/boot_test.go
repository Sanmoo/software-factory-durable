package main

import (
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

const bootIdentity = "boot-603-a1b2"

func bootPayload(key, boot string) string {
	payload, _ := json.Marshal(map[string]string{"builder": key, "boot": boot})
	return string(payload)
}

// bootGuest runs the boot role with the payload in its environment and returns the agent's first log line after the listening one.
func (g *guest) bootGuest(t *testing.T, payload string) map[string]any {
	t.Helper()
	g.launch(t, []string{"FACTORY_BOOT_PAYLOAD=" + payload}, "boot")
	listening := g.next(t)["listening"].(map[string]any)
	g.ssh = listening["ssh"].(string)
	return g.next(t)
}

func TestBootRefusesAMissingOrInvalidPayloadWithoutBringingAnythingUp(t *testing.T) {
	for _, env := range [][]string{
		nil,
		{"FACTORY_BOOT_PAYLOAD="},
		{"FACTORY_BOOT_PAYLOAD={"},
		{"FACTORY_BOOT_PAYLOAD=" + bootPayload("ssh-rsa AAAA", bootIdentity)},
		{"FACTORY_BOOT_PAYLOAD=" + bootPayload(sessionKey+"\nssh-ed25519 AAAA second", bootIdentity)},
		{"FACTORY_BOOT_PAYLOAD=" + bootPayload(sessionKey, "")},
		{"FACTORY_BOOT_PAYLOAD=" + bootPayload(sessionKey, "two words")},
	} {
		g := newGuest(t)
		command := exec.Command(agentBinary, "boot", "--root", string(g.rootfs), "--ssh-listen", "127.0.0.1:0")
		command.Env = append(os.Environ(), env...)
		output, err := command.CombinedOutput()
		if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 1 || !strings.Contains(string(output), `"refused"`) {
			t.Errorf("%q: exit %v, output %q", env, err, output)
		}
		if strings.Contains(string(output), "listening") {
			t.Errorf("%q: the bridge listened", env)
		}
		if g.read(t, "etc/passwd") != hostilePasswd {
			t.Errorf("%q wrote the users", env)
		}
		for _, name := range []string{"usr/sbin/sshd.calls", "usr/bin/dockerd.calls", "etc/ssh/factory_host_ed25519", "var/log/factory-done"} {
			if _, err := os.Stat(g.path(name)); err == nil {
				t.Errorf("%q: %s exists", env, name)
			}
		}
	}
}

func TestBootBootsTheGuestAsTheRunHookDoesAndCarriesSSHOnItsBridge(t *testing.T) {
	g := newGuest(t)
	if entry := g.bootGuest(t, bootPayload(sessionKey, bootIdentity)); entry["boot"] != bootIdentity || entry["error"] != nil || entry["key"] != nil {
		t.Fatalf("log %v", entry)
	}
	if done := g.booted(t); done != "boot-done\n" {
		t.Errorf("marker %q", done)
	}
	if passwd := g.read(t, "etc/passwd"); !strings.Contains(passwd, "\nbuilder:x:1001:1001:") || !strings.Contains(passwd, "\nreviewer:x:1002:1002:") || strings.Contains(passwd, "reviewer:x:0:") {
		t.Errorf("passwd:\n%s", passwd)
	}
	for _, user := range []string{"builder", "reviewer"} {
		if got := g.read(t, "etc/ssh/authorized/"+user); got != sessionKey+"\n" {
			t.Errorf("%s authorized: %q", user, got)
		}
	}
	if calls := lines(g.read(t, "usr/sbin/sshd.calls")); len(calls) != 1 || calls[0] != "-f /etc/ssh/factory_sshd_config -E /var/log/factory-sshd.log" {
		t.Errorf("sshd calls %q", calls)
	}
	if calls := lines(g.read(t, "usr/bin/dockerd.calls")); len(calls) != 1 {
		t.Errorf("dockerd calls %q", calls)
	}
	if config := g.read(t, "etc/ssh/factory_sshd_config"); !strings.Contains(config, "\nListenAddress 127.0.0.1\n") || !strings.HasSuffix(config, "\nMatch User reviewer\n    DisableForwarding yes\n    PermitTTY no\n") {
		t.Errorf("sshd_config:\n%s", config)
	}
	g.checkHostKey(t)
	connection, err := net.DialTimeout("tcp", g.ssh, 5*time.Second)
	if err != nil {
		t.Fatalf("the bridge does not answer: %v", err)
	}
	connection.Close()
}

func TestBootUsesADockerdAlreadyRunningInsteadOfStartingAnother(t *testing.T) {
	g := newGuest(t)
	// The guest's process table, as the init of the image's platform leaves it: a dockerd of its own.
	g.write(t, "proc/1/comm", "sandbox-init\n", 0o644)
	g.write(t, "proc/42/comm", "dockerd\n", 0o644)
	g.bootGuest(t, bootPayload(sessionKey, bootIdentity))
	g.booted(t)
	if _, err := os.Stat(g.path("usr/bin/dockerd.calls")); err == nil {
		t.Error("the agent started a second dockerd")
	}
	if log := g.read(t, "var/log/factory-start.log"); !strings.Contains(log, "dockerd: already running\n") || !strings.Contains(log, "docker-info rc=0\n") {
		t.Errorf("start log:\n%s", log)
	}
}
