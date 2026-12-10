package doctor

import (
	"strings"
	"testing"
	"time"

	"softwarefactory/agent/contract"
)

func versionItem(script string) contract.Item {
	return contract.Item{ID: "dockerd", Kind: "version", Command: "sh", Args: []string{"-c", script}, Pattern: `Docker version ([0-9.]+)`, Minimum: "20.10.0", TimeoutSeconds: 60}
}

// scaleSeconds makes one second of a contract limit last unit, so a limit of 60 s is tested in a fraction of a second.
func scaleSeconds(t *testing.T, unit time.Duration) {
	limitSecond = unit
	t.Cleanup(func() { limitSecond = time.Second })
}

func TestAVersionCommandAnsweringAfterTenSecondsWithinItsLimitPasses(t *testing.T) {
	scaleSeconds(t, 10*time.Millisecond) // 10 s are 100 ms, the limit of 60 s is 600 ms
	got := checkVersion("/", []string{"/bin", "/usr/bin"}, []string{"PATH=/bin:/usr/bin"}, versionItem("sleep 0.2; printf 'Docker version 29.1.3, build 1234567'"))
	if got.Status != "ok" || got.Found != "29.1.3" {
		t.Errorf("%+v", got)
	}
}

func TestAVersionCommandKilledAtTheLimitSaysSoWithTheLimit(t *testing.T) {
	scaleSeconds(t, 5*time.Millisecond) // the limit of 60 s is 300 ms
	got := checkVersion("/", []string{"/bin", "/usr/bin"}, []string{"PATH=/bin:/usr/bin"}, versionItem("printf partial; sleep 5"))
	if got.Status != "failed" || !strings.Contains(got.Detail, "killed after the limit of 300ms") || !strings.Contains(got.Detail, "partial") {
		t.Errorf("%+v", got)
	}
}

func TestTheWorstCaseIsEveryLimitOfTheContractPlusTheShellProbeTheLastPingAndTheStop(t *testing.T) {
	c := contract.Contract{Items: []contract.Item{
		{ID: "git", Kind: "version", TimeoutSeconds: 60},
		{ID: "env", Kind: "executable"},
		{ID: "sh", Kind: "posix-shell"},
		{ID: "dockerd-starts", Kind: "dockerd-start", TimeoutSeconds: 60},
	}}
	if got, want := WorstCase(c), (60+10+60+1+10)*time.Second; got != want {
		t.Errorf("WorstCase = %v, want %v", got, want)
	}
}

// The adapters' waits for the report (src/sandbox/lambda/image.ts and src/sandbox/daytona/image.ts) hold 501 s of doctor: a contract
// whose worst case grows past it raises them in the same change.
func TestTheWorstCaseOfTheContractIsTheOneTheAdaptersWaitFor(t *testing.T) {
	if got := WorstCase(contract.Load()); got != 501*time.Second {
		t.Errorf("WorstCase = %v, want the 501 s the adapters wait for", got)
	}
}

func TestEveryVersionItemOfTheContractHasItsOwnLimit(t *testing.T) {
	for _, item := range contract.Load().Items {
		if item.Kind == "version" && item.TimeoutSeconds < 60 {
			t.Errorf("%s: timeoutSeconds %d, want at least the 60 s of dockerd-starts", item.ID, item.TimeoutSeconds)
		}
	}
}

func TestAVersionCommandAnsweringWithoutAVersionGivesWhatItPrinted(t *testing.T) {
	got := checkVersion("/", []string{"/bin", "/usr/bin"}, []string{"PATH=/bin:/usr/bin"}, versionItem("printf 'no such flag'"))
	if got.Status != "failed" || got.Detail != "no version in: no such flag" {
		t.Errorf("%+v", got)
	}
}
