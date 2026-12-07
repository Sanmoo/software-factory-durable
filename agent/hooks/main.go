package hooks

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"syscall"
)

// serverRole marks the agent's own child: the process that serves the hooks, under the init that started it.
const serverRole = "FACTORY_AGENT_SERVER=1"

// Main runs the hooks role. The first process is the guest's init: it starts the server as its child and reaps every orphan of the
// guest (as PID 1, or as a subreaper elsewhere), so a call the host ended leaves no zombie, and the server waits only for its own
// children. Flags exist for tests; the guest uses the defaults.
func Main(args []string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("hooks", flag.ContinueOnError)
	flags.SetOutput(stderr)
	root := flags.String("root", "/", "the guest's root filesystem")
	hooksAddress := flags.String("hooks-listen", "0.0.0.0:9000", "address of the lifecycle hooks")
	sshAddress := flags.String("ssh-listen", "0.0.0.0:8022", "address of the WebSocket that carries SSH")
	if flags.Parse(args) != nil || flags.NArg() != 0 {
		return 2
	}
	if os.Getenv("FACTORY_AGENT_SERVER") != "1" {
		return initProcess(stderr)
	}
	hooksListener, err := net.Listen("tcp", *hooksAddress)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	sshListener, err := net.Listen("tcp", *sshAddress)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	agent := &Agent{Root: *root, Log: stdout}
	agent.print(map[string]any{"listening": map[string]string{"hooks": hooksListener.Addr().String(), "ssh": sshListener.Addr().String()}})
	fmt.Fprintln(stderr, agent.Serve(hooksListener, sshListener, "127.0.0.1:22"))
	return 1
}

// initProcess runs this same program as the server, forwards it the termination signals and reaps every child until the server ends,
// whose exit code it returns.
func initProcess(stderr io.Writer) int {
	const prSetChildSubreaper = 36
	syscall.RawSyscall(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0)
	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	server, err := os.StartProcess("/proc/self/exe", os.Args, &os.ProcAttr{
		Env:   append(os.Environ(), serverRole),
		Files: []*os.File{os.Stdin, os.Stdout, os.Stderr},
	})
	if err != nil {
		json.NewEncoder(stderr).Encode(map[string]string{"init": err.Error()})
		return 1
	}
	go func() {
		for received := range signals {
			server.Signal(received)
		}
	}()
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, 0, nil)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return 1
		}
		if pid == server.Pid {
			if status.Signaled() {
				return 128 + int(status.Signal())
			}
			return status.ExitStatus()
		}
	}
}

// bootPayloadVariable names the environment variable that carries the boot role's payload: public material only, set when the sandbox is
// created.
const bootPayloadVariable = "FACTORY_BOOT_PAYLOAD"

// BootMain runs the boot role, the guest's init where the platform has no lifecycle hooks (Daytona): the boot the run hook triggers, started
// by the process itself from the payload in its environment, with the SSH bridge on its fixed port. A payload that is absent or not one
// session key and one boot identity is refused before anything is brought up.
func BootMain(args []string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("boot", flag.ContinueOnError)
	flags.SetOutput(stderr)
	root := flags.String("root", "/", "the guest's root filesystem")
	sshAddress := flags.String("ssh-listen", "0.0.0.0:8022", "address of the WebSocket that carries SSH")
	if flags.Parse(args) != nil || flags.NArg() != 0 {
		return 2
	}
	var request payload
	if json.Unmarshal([]byte(os.Getenv(bootPayloadVariable)), &request) != nil || sessionKey(request.Builder) == "" || !bootIdentity(request.Boot) {
		json.NewEncoder(stderr).Encode(map[string]string{"boot": "refused", "reason": bootPayloadVariable + " is absent or invalid"})
		return 1
	}
	if os.Getenv("FACTORY_AGENT_SERVER") != "1" {
		return initProcess(stderr)
	}
	sshListener, err := net.Listen("tcp", *sshAddress)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	agent := &Agent{Root: *root, Log: stdout}
	agent.print(map[string]any{"listening": map[string]string{"ssh": sshListener.Addr().String()}})
	entry := map[string]any{"boot": request.Boot}
	agent.start(request.Builder, entry)
	agent.print(entry)
	fmt.Fprintln(stderr, agent.serveIngress(sshListener, "127.0.0.1:22"))
	return 1
}

// bootIdentity accepts the boot's identity as one short token of letters, digits, '.', '_' and '-'.
func bootIdentity(boot string) bool {
	if boot == "" || len(boot) > 128 {
		return false
	}
	for _, r := range boot {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '_' || r == '-') {
			return false
		}
	}
	return true
}
