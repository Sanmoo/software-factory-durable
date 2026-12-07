// factory-agent: the Factory's static binary. One role per subcommand:
//
//	factory-agent doctor [--root DIR]   verifies the Environment contract; exit 0 met, 1 unmet, 2 usage
//	factory-agent contract              prints the contract as the documentation's Markdown table
//	factory-agent hooks                 the lifecycle hook agent and init of a Lambda MicroVM guest
//	factory-agent boot                  the init of a guest without lifecycle hooks (Daytona): boots from FACTORY_BOOT_PAYLOAD
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"

	"softwarefactory/agent/contract"
	"softwarefactory/agent/doctor"
	"softwarefactory/agent/hooks"
)

const usage = "usage: factory-agent doctor [--root DIR] | factory-agent contract | factory-agent hooks | factory-agent boot"

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	switch args[0] {
	case "doctor":
		flags := flag.NewFlagSet("doctor", flag.ContinueOnError)
		flags.SetOutput(stderr)
		root := flags.String("root", "/", "root filesystem to verify; / when the doctor runs inside the environment")
		if flags.Parse(args[1:]) != nil || flags.NArg() != 0 {
			fmt.Fprintln(stderr, usage)
			return 2
		}
		report := doctor.Check(*root, contract.Load())
		encoder := json.NewEncoder(stdout)
		encoder.SetIndent("", "  ")
		encoder.Encode(report)
		if report.Contract != "met" {
			return 1
		}
		return 0
	case "hooks":
		code := hooks.Main(args[1:], stdout, stderr)
		if code == 2 {
			fmt.Fprintln(stderr, usage)
		}
		return code
	case "boot":
		code := hooks.BootMain(args[1:], stdout, stderr)
		if code == 2 {
			fmt.Fprintln(stderr, usage)
		}
		return code
	case "contract":
		fmt.Fprint(stdout, contract.Load().Markdown())
		return 0
	}
	fmt.Fprintln(stderr, usage)
	return 2
}
