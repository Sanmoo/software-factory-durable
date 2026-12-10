// Package contract holds the Environment contract, embedded from its single source, environment-contract.json.
package contract

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
)

//go:embed environment-contract.json
var source []byte

// Item is one requirement of the contract; Kind decides which fields apply.
type Item struct {
	ID             string   `json:"id"`
	Kind           string   `json:"kind"`
	Command        string   `json:"command,omitempty"`
	Args           []string `json:"args,omitempty"`
	Pattern        string   `json:"pattern,omitempty"`
	Minimum        string   `json:"minimum,omitempty"`
	Path           string   `json:"path,omitempty"`
	Paths          []string `json:"paths,omitempty"`
	Commands       []string `json:"commands,omitempty"`
	TimeoutSeconds int      `json:"timeoutSeconds,omitempty"`
	Why            string   `json:"why"`
}

type Contract struct {
	SchemaVersion int      `json:"schemaVersion"`
	SearchPath    []string `json:"searchPath"`
	Items         []Item   `json:"items"`
}

// Load parses the embedded contract; the source is part of the binary, so a parse error is a build defect.
func Load() Contract {
	var parsed Contract
	if err := json.Unmarshal(source, &parsed); err != nil || parsed.SchemaVersion != 1 {
		panic(fmt.Sprintf("environment contract unreadable: %v", err))
	}
	return parsed
}

// Markdown renders the contract as the table the documentation carries.
func (c Contract) Markdown() string {
	var out strings.Builder
	out.WriteString("| Item | Requirement | Why |\n| --- | --- | --- |\n")
	for _, item := range c.Items {
		fmt.Fprintf(&out, "| `%s` | %s | %s |\n", item.ID, requirement(item), item.Why)
	}
	return out.String()
}

func requirement(item Item) string {
	switch item.Kind {
	case "version":
		if item.Path != "" {
			return fmt.Sprintf("`%s`, version %s or later, reported within %d s", item.Path, item.Minimum, item.TimeoutSeconds)
		}
		return fmt.Sprintf("`%s` on the PATH, version %s or later, reported within %d s", item.Command, item.Minimum, item.TimeoutSeconds)
	case "executable":
		return fmt.Sprintf("`%s` is executable", item.Path)
	case "commands":
		return "on the PATH: `" + strings.Join(item.Commands, "`, `") + "`"
	case "posix-shell":
		return fmt.Sprintf("`%s` runs POSIX shell", item.Path)
	case "ca-bundle":
		return "a CA bundle at `" + strings.Join(item.Paths, "`, `") + "`"
	case "dockerd-start":
		return fmt.Sprintf("`%s` starts within %d s", item.Command, item.TimeoutSeconds)
	}
	return item.Kind
}
