// factory-agent: the Factory's static binary. One role per subcommand:
//
//	factory-agent doctor [--root DIR]   verifies the Environment contract; exit 0 met, 1 unmet, 2 usage
//	factory-agent contract              prints the contract as the documentation's Markdown table
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"

	"softwarefactory/agent/contract"
	"softwarefactory/agent/doctor"
)

const usage = "usage: factory-agent doctor [--root DIR] | factory-agent contract"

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
	case "contract":
		fmt.Fprint(stdout, contract.Load().Markdown())
		return 0
	}
	fmt.Fprintln(stderr, usage)
	return 2
}
