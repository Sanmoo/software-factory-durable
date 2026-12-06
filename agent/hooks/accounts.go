package hooks

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// The guest users. builder runs the Builder's commands and is the only member of docker the Factory adds; reviewer runs the reviewers'
// reads and is in no supplementary group. Both are written here, whatever accounts the image brought: an image that defines either name
// (or puts it in a group) never decides what they can do.
const (
	builder  = "builder"
	reviewer = "reviewer"
)

// account is what the Factory created for one guest user.
type account struct{ uid, gid int }

// writeAccounts replaces builder and reviewer in /etc/passwd, /etc/group and /etc/shadow under root, writing the files directly so no
// adduser or useradd of the image is needed. Each user gets its own primary group; only builder joins docker, created when absent.
func writeAccounts(root string) (map[string]account, error) {
	etc := filepath.Join(root, "etc")
	passwd, err := readLines(filepath.Join(etc, "passwd"))
	if err != nil {
		return nil, err
	}
	group, err := readLines(filepath.Join(etc, "group"))
	if err != nil {
		return nil, err
	}
	shadow, err := readLines(filepath.Join(etc, "shadow"))
	if err != nil {
		return nil, err
	}
	ours := func(name string) bool { return name == builder || name == reviewer }
	passwd = dropByName(passwd, ours)
	shadow = dropByName(shadow, ours)
	group = dropByName(group, ours)
	usedUIDs, usedGIDs := ids(passwd, 2), ids(group, 2)
	dockerAt := -1
	for index, line := range group {
		fields := strings.Split(line, ":")
		if len(fields) < 4 {
			continue
		}
		var members []string
		for _, member := range strings.Split(fields[3], ",") {
			if member != "" && !ours(member) {
				members = append(members, member)
			}
		}
		fields[3] = strings.Join(members, ",")
		group[index] = strings.Join(fields, ":")
		if fields[0] == "docker" {
			dockerAt = index
		}
	}
	if dockerAt < 0 {
		gid := free(usedGIDs, nil, 900)
		usedGIDs[gid] = true
		group = append(group, fmt.Sprintf("docker:x:%d:", gid))
		dockerAt = len(group) - 1
	}
	accounts := map[string]account{}
	for _, name := range []string{builder, reviewer} {
		id := free(usedUIDs, usedGIDs, 1000)
		usedUIDs[id], usedGIDs[id] = true, true
		accounts[name] = account{uid: id, gid: id}
		passwd = append(passwd, fmt.Sprintf("%s:x:%d:%d::/home/%s:/bin/sh", name, id, id, name))
		group = append(group, fmt.Sprintf("%s:x:%d:", name, id))
		// "*" and not "!": a locked account is refused by sshd even for public-key login.
		shadow = append(shadow, name+":*::0:99999:7:::")
	}
	if strings.HasSuffix(group[dockerAt], ":") {
		group[dockerAt] += builder
	} else {
		group[dockerAt] += "," + builder
	}
	for _, file := range []struct {
		name  string
		lines []string
		mode  os.FileMode
	}{{"passwd", passwd, 0o644}, {"group", group, 0o644}, {"shadow", shadow, 0o640}} {
		if err := replaceFile(filepath.Join(etc, file.name), []byte(strings.Join(file.lines, "\n")+"\n"), file.mode); err != nil {
			return nil, err
		}
	}
	return accounts, nil
}

// readLines reads a colon file without its empty lines; a missing file is empty.
func readLines(name string) ([]string, error) {
	content, err := os.ReadFile(name)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var lines []string
	for _, line := range strings.Split(string(content), "\n") {
		if line != "" {
			lines = append(lines, line)
		}
	}
	return lines, nil
}

func dropByName(lines []string, drop func(string) bool) []string {
	var kept []string
	for _, line := range lines {
		if !drop(strings.SplitN(line, ":", 2)[0]) {
			kept = append(kept, line)
		}
	}
	return kept
}

// ids collects the numeric field at index of every line.
func ids(lines []string, index int) map[int]bool {
	used := map[int]bool{}
	for _, line := range lines {
		if fields := strings.Split(line, ":"); len(fields) > index {
			if id, err := strconv.Atoi(fields[index]); err == nil {
				used[id] = true
			}
		}
	}
	return used
}

// free is the first id from start that neither set uses.
func free(first, second map[int]bool, start int) int {
	for id := start; ; id++ {
		if !first[id] && !second[id] {
			return id
		}
	}
}

// replaceFile writes content next to name and renames it over name, keeping the mode and owner name already had (mode for a new file).
func replaceFile(name string, content []byte, mode os.FileMode) error {
	uid, gid := 0, 0
	if info, err := os.Stat(name); err == nil {
		mode = info.Mode().Perm()
		if stat, ok := info.Sys().(*syscall.Stat_t); ok {
			uid, gid = int(stat.Uid), int(stat.Gid)
		}
	}
	temporary := name + ".factory"
	if err := os.WriteFile(temporary, content, mode); err != nil {
		return err
	}
	os.Chmod(temporary, mode)
	if os.Geteuid() == 0 {
		os.Chown(temporary, uid, gid)
	}
	return os.Rename(temporary, name)
}
