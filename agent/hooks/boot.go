package hooks

import (
	"bufio"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/pem"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"softwarefactory/agent/contract"
)

// sshdConfig is the Factory's sshd configuration: loopback only (the WebSocket bridge carries it out), the session key alone, and for
// reviewer neither forwarding nor a terminal.
const sshdConfig = `Port 22
ListenAddress 127.0.0.1
HostKey /etc/ssh/factory_host_ed25519
PidFile /run/factory-sshd.pid
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin no
AllowUsers builder reviewer
AuthorizedKeysFile /etc/ssh/authorized/%u
Subsystem sftp internal-sftp
ClientAliveInterval 20
ClientAliveCountMax 6
Match User reviewer
    DisableForwarding yes
    PermitTTY no
`

const (
	sshdConfigPath = "/etc/ssh/factory_sshd_config"
	hostKeyPath    = "/etc/ssh/factory_host_ed25519"
	// declaredImages lists the Docker images pulled by digest at every boot, one reference per line; absent means none.
	declaredImages = "/opt/factory/declared-images"
)

// boot brings up what the guest serves after run: never at build time, so no process and no key comes from the image snapshot. Each step
// is logged to /var/log/factory-start.log; a failed step does not stop the next. The last line it writes is the boot's end marker.
func (a *Agent) boot(accounts map[string]account) {
	log, err := os.OpenFile(a.path("/var/log/factory-start.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		log, _ = os.Open(os.DevNull)
	}
	defer log.Close()
	step := func(name string, err error) {
		if err != nil {
			fmt.Fprintf(log, "%s: %v\n", name, err)
		} else {
			fmt.Fprintf(log, "%s: ok\n", name)
		}
	}
	c := contract.Load()
	env := []string{"PATH=" + strings.Join(c.SearchPath, ":"), "HOME=/root"}
	step("host-key", a.writeHostKey())
	step("sshd-config", os.WriteFile(a.path(sshdConfigPath), []byte(sshdConfig), 0o644))
	step("marker", a.prepareMarker(accounts[builder]))
	for _, directory := range []string{"/run/sshd", "/var/empty", "/run/docker", "/var/lib/docker"} {
		step("mkdir "+directory, os.MkdirAll(a.path(directory), 0o755))
	}
	step("sshd", a.command(c, env, log, "sshd", "-f", sshdConfigPath, "-E", "/var/log/factory-sshd.log").Run())
	step("cgroup", a.nestCgroups())
	dockerd := a.command(c, env, nil, "dockerd")
	if dockerLog, err := os.OpenFile(a.path("/var/log/factory-dockerd.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644); err == nil {
		dockerd.Stdout, dockerd.Stderr = dockerLog, dockerLog
	}
	if err := dockerd.Start(); err != nil {
		step("dockerd", err)
	} else {
		step("dockerd", nil)
		go dockerd.Wait()
	}
	info := 1
	for attempt := 0; attempt < 60; attempt++ {
		if a.command(c, env, nil, "docker", "info").Run() == nil {
			info = 0
			break
		}
		time.Sleep(time.Second)
	}
	fmt.Fprintf(log, "docker-info rc=%d\n", info)
	pull := a.pullDeclaredImages(c, env)
	step("done", os.WriteFile(a.path(bootDone), []byte(fmt.Sprintf("boot-done pull=%d\n", pull)), 0o644))
}

// command runs name from the contract's search path of the guest with the given environment.
func (a *Agent) command(c contract.Contract, env []string, output io.Writer, name string, args ...string) *exec.Cmd {
	program := name
	for _, directory := range c.SearchPath {
		candidate := a.path(directory, name)
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() && info.Mode()&0o111 != 0 {
			program = candidate
			break
		}
	}
	cmd := exec.Command(program, args...)
	cmd.Env, cmd.Dir = env, a.path("/")
	if output != nil {
		cmd.Stdout, cmd.Stderr = output, output
	}
	return cmd
}

// prepareMarker creates the loss marker trigger only root writes, and the state directory of the builder's holder.
func (a *Agent) prepareMarker(owner account) error {
	if err := a.directory(markerDirectory, 0o755, owner); err != nil {
		return err
	}
	fifo := a.path(terminateFIFO)
	os.Remove(fifo)
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		return err
	}
	return os.Chmod(fifo, 0o644)
}

// nestCgroups moves every process to a child cgroup and delegates the controllers: dockerd needs cgroup v2 nesting inside the MicroVM's
// own container. Nothing to do without cgroup v2.
func (a *Agent) nestCgroups() error {
	cgroup := a.path("/sys/fs/cgroup")
	controllers, err := os.ReadFile(filepath.Join(cgroup, "cgroup.controllers"))
	if err != nil {
		return nil
	}
	if err := os.MkdirAll(filepath.Join(cgroup, "init"), 0o755); err != nil {
		return err
	}
	procs, _ := os.ReadFile(filepath.Join(cgroup, "cgroup.procs"))
	for _, pid := range strings.Fields(string(procs)) {
		os.WriteFile(filepath.Join(cgroup, "init", "cgroup.procs"), []byte(pid), 0o644)
	}
	var enable []string
	for _, controller := range strings.Fields(string(controllers)) {
		enable = append(enable, "+"+controller)
	}
	return os.WriteFile(filepath.Join(cgroup, "cgroup.subtree_control"), []byte(strings.Join(enable, " ")), 0o644)
}

// pullDeclaredImages pulls each declared image by digest into the daemon of this boot: 0 when every pull worked, 1 otherwise.
func (a *Agent) pullDeclaredImages(c contract.Contract, env []string) int {
	list, err := os.Open(a.path(declaredImages))
	if err != nil {
		return 0
	}
	defer list.Close()
	log, err := os.OpenFile(a.path("/var/log/factory-pull.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return 1
	}
	defer log.Close()
	status := 0
	for lines := bufio.NewScanner(list); lines.Scan(); {
		if reference := strings.TrimSpace(lines.Text()); reference != "" {
			if a.command(c, env, log, "docker", "pull", reference).Run() != nil {
				status = 1
			}
		}
	}
	return status
}

// writeHostKey replaces the guest's host key with a new ed25519 key in OpenSSH's format, so no image carries one.
func (a *Agent) writeHostKey() error {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	name := a.path(hostKeyPath)
	os.Remove(name)
	os.Remove(name + ".pub")
	if err := os.WriteFile(name, openSSHPrivateKey(public, private), 0o600); err != nil {
		return err
	}
	return os.WriteFile(name+".pub", []byte(OpenSSHPublicKey(public)+"\n"), 0o644)
}

// sshString is a length-prefixed string of the SSH wire format.
func sshString(parts ...[]byte) []byte {
	var out []byte
	for _, part := range parts {
		out = binary.BigEndian.AppendUint32(out, uint32(len(part)))
		out = append(out, part...)
	}
	return out
}

// OpenSSHPublicKey is the authorized_keys line of an ed25519 public key.
func OpenSSHPublicKey(public ed25519.PublicKey) string {
	return "ssh-ed25519 " + base64.StdEncoding.EncodeToString(sshString([]byte("ssh-ed25519"), public))
}

// openSSHPrivateKey is the unencrypted "openssh-key-v1" file of an ed25519 key.
func openSSHPrivateKey(public ed25519.PublicKey, private ed25519.PrivateKey) []byte {
	check := make([]byte, 4)
	rand.Read(check)
	section := append(append([]byte{}, check...), check...)
	section = append(section, sshString([]byte("ssh-ed25519"), public, private, nil)...)
	for pad := byte(1); len(section)%8 != 0; pad++ {
		section = append(section, pad)
	}
	body := append([]byte("openssh-key-v1\x00"), sshString([]byte("none"), []byte("none"), nil)...)
	body = binary.BigEndian.AppendUint32(body, 1)
	body = append(body, sshString(sshString([]byte("ssh-ed25519"), public), section)...)
	return pem.EncodeToMemory(&pem.Block{Type: "OPENSSH PRIVATE KEY", Bytes: body})
}
