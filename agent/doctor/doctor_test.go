package doctor

import (
	"strings"
	"testing"
	"time"

	"softwarefactory/agent/contract"
)

func versionItem(script string) contract.Item {
	return contract.Item{ID: "dockerd", Kind: "version", Command: "sh", Args: []string{"-c", script}, Pattern: `Docker version ([0-9.]+)`, Minimum: "20.10.0"}
}

func TestAVersionCommandKilledAtTheLimitSaysSoWithTheLimit(t *testing.T) {
	versionTimeout = 200 * time.Millisecond
	t.Cleanup(func() { versionTimeout = 10 * time.Second })
	got := checkVersion("/", []string{"/bin", "/usr/bin"}, []string{"PATH=/bin:/usr/bin"}, versionItem("printf partial; sleep 5"))
	if got.Status != "failed" || !strings.Contains(got.Detail, "killed after the limit of 200ms") || !strings.Contains(got.Detail, "partial") {
		t.Errorf("%+v", got)
	}
}

func TestAVersionCommandAnsweringWithoutAVersionGivesWhatItPrinted(t *testing.T) {
	got := checkVersion("/", []string{"/bin", "/usr/bin"}, []string{"PATH=/bin:/usr/bin"}, versionItem("printf 'no such flag'"))
	if got.Status != "failed" || got.Detail != "no version in: no such flag" {
		t.Errorf("%+v", got)
	}
}
