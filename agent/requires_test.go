package main

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
)

// hostLacksVariable names the capabilities the test runner detected this host lacks (scripts/test-runner, hostLacks), comma-separated.
const hostLacksVariable = "FACTORY_TEST_HOST_LACKS"

// requires leaves t out when the test runner says this host lacks capability, in the words its report lists as not coverage. The
// runner's probe decides, never the test's own error: a host the runner did not name as lacking it, or a run without the runner,
// runs the test, and a refusal there is a failure.
func requires(t testing.TB, capability, reason string) {
	t.Helper()
	if slices.Contains(strings.Split(os.Getenv(hostLacksVariable), ","), capability) {
		t.Skipf("this host lacks %s (not coverage): %s", capability, reason)
	}
}

// skipRecorder stands in for a test, recording the skip requires asks for.
type skipRecorder struct {
	testing.TB
	skipped string
}

func (r *skipRecorder) Helper() {}

func (r *skipRecorder) Skipf(format string, args ...any) {
	r.skipped = fmt.Sprintf(format, args...)
}

func TestARequiredCapabilityTheRunnerSaysThisHostLacksLeavesTheTestOutAsNotCoverage(t *testing.T) {
	t.Setenv(hostLacksVariable, "systemd-user,unprivileged-namespaces")
	recorder := &skipRecorder{}
	requires(recorder, "unprivileged-namespaces", "runs tools in a chroot")
	if want := "this host lacks unprivileged-namespaces (not coverage): runs tools in a chroot"; recorder.skipped != want {
		t.Errorf("skip %q, want %q", recorder.skipped, want)
	}
}

func TestARequiredCapabilityRunsWhenTheRunnerNamesNoLackOfIt(t *testing.T) {
	for _, told := range []string{"", "systemd-user", "unprivileged-namespaces-extra"} {
		t.Setenv(hostLacksVariable, told)
		recorder := &skipRecorder{}
		requires(recorder, "unprivileged-namespaces", "runs tools in a chroot")
		if recorder.skipped != "" {
			t.Errorf("told %q: skipped %q, want the test to run", told, recorder.skipped)
		}
	}
}
