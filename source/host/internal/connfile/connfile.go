// Copyright (C) 2026 Wade J. Beckett
// This file is part of MCP for Thunderbird, free software: you can redistribute
// it and/or modify it under the terms of the GNU General Public License as
// published by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
// SPDX-License-Identifier: GPL-3.0-or-later
// Package connfile manages the per-instance connection file that holds the
// local endpoint's port and bearer token, and the choice of listening port.
package connfile

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/wadejbeckett/mcp-for-thunderbird/host/internal/acl"
)

const (
	// PortMin and PortMax bound the ports the host will listen on.
	PortMin = 47120
	PortMax = 47129
)

var (
	instanceRE = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	tokenRE    = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// portCheck holds the port rule Usable applies; only tests in other
// packages change it, through AllowPortsForTesting.
var portCheck atomic.Pointer[func(int) bool]

func inRange(p int) bool { return p >= PortMin && p <= PortMax }

func portAllowed(p int) bool {
	if f := portCheck.Load(); f != nil {
		return (*f)(p)
	}
	return inRange(p)
}

// AllowPortsForTesting replaces the port rule of Usable so tests in other
// packages can serve on ephemeral ports; it returns a function that
// restores the 47120-47129 rule. Never call it outside tests.
func AllowPortsForTesting(allow func(port int) bool) (restore func()) {
	portCheck.Store(&allow)
	return func() { portCheck.Store(nil) }
}

// Usable reports why c must not be used to reach a host, or nil. A file is
// usable only while the host that wrote it is alive (it clears its port on
// a clean exit), its PID is still a running mcp-for-thunderbird (see
// HostRunning) that started when the file records (when it records a
// start; see StartMark), and it names a port in 47120-47129 and a
// well-formed token; otherwise the port may now belong to another
// program, which must never be sent the token (ruling R33). A start that
// cannot be read counts as a mismatch, so a doubtful file is stale.
func Usable(c *Conn) error {
	switch {
	case c == nil:
		return errors.New("connfile: no connection")
	case c.Port == 0:
		return errors.New("connfile: MCP for Thunderbird is not running")
	case !portAllowed(c.Port):
		return fmt.Errorf("connfile: port %d is outside %d-%d", c.Port, PortMin, PortMax)
	case !tokenRE.MatchString(c.Token):
		return errors.New("connfile: no valid token")
	case !HostRunning(c.PID):
		return errors.New("connfile: MCP for Thunderbird is not running")
	case c.Started != "" && !sameStart(c.PID, c.Started):
		return errors.New("connfile: MCP for Thunderbird is not running")
	}
	return nil
}

// Conn is the content of one connection file.
type Conn struct {
	Instance string `json:"instance"`
	Port     int    `json:"port"`
	Token    string `json:"token"`
	PID      int    `json:"pid"`
	// Started marks when the host process PID started (see StartMark), so
	// a PID reused by another process is told apart. Files written by
	// hosts before 0.2.0, or on a platform where the mark cannot be read,
	// have none.
	Started   string    `json:"started,omitempty"`
	UpdatedAt time.Time `json:"updated_at"`
}

// Dir returns the directory holding connection files.
func Dir() (string, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "mcp-for-thunderbird-paulo"), nil
}

func validInstance(instance string) error {
	if !instanceRE.MatchString(instance) {
		return errors.New("connfile: invalid instance id")
	}
	return nil
}

func pathFor(instance string) (string, error) {
	if err := validInstance(instance); err != nil {
		return "", err
	}
	dir, err := Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "connection-"+instance+".json"), nil
}

// Load reads the connection file of one instance.
func Load(instance string) (*Conn, error) {
	p, err := pathFor(instance)
	if err != nil {
		return nil, err
	}
	return read(p)
}

func read(path string) (*Conn, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var c Conn
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("connfile: %s: %w", filepath.Base(path), err)
	}
	if validInstance(c.Instance) != nil {
		return nil, fmt.Errorf("connfile: %s: invalid instance", filepath.Base(path))
	}
	return &c, nil
}

// Save stamps c.UpdatedAt and writes the file atomically with owner-only
// access (0600 on Unix, a protected owner-only DACL on Windows).
func Save(c *Conn) error {
	p, err := pathFor(c.Instance)
	if err != nil {
		return err
	}
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	c.UpdatedAt = time.Now().UTC()
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".connection-*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	fail := func(err error) error {
		tmp.Close()
		os.Remove(name)
		return err
	}
	if err := acl.OwnerOnly(name); err != nil {
		return fail(err)
	}
	if _, err := tmp.Write(b); err != nil {
		return fail(err)
	}
	if err := tmp.Sync(); err != nil {
		return fail(err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(name)
		return err
	}
	if err := replace(name, p); err != nil {
		os.Remove(name)
		return err
	}
	return nil
}

// NewToken returns 32 random bytes as 64 lowercase hex characters.
func NewToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic("connfile: no randomness: " + err.Error())
	}
	return hex.EncodeToString(b)
}

// ErrNotOwner is returned when the connection file on disk no longer names
// the caller's PID and port: another host of the same instance (a copied
// profile, or an add-on reload racing the old host's exit) has written it,
// and it is left as that host wrote it.
var ErrNotOwner = errors.New("connfile: the connection file belongs to another host")

// owned reports nil when the instance's file on disk names c's PID and
// port, ErrNotOwner when it names others, or the error reading it.
func owned(c *Conn) error {
	cur, err := Load(c.Instance)
	if err != nil {
		return err
	}
	if cur.PID != c.PID || cur.Port != c.Port {
		return ErrNotOwner
	}
	return nil
}

// Rotate replaces c.Token with a fresh token and saves the file. A missing,
// unreadable or corrupt file is replaced by a fresh one. When the file now
// belongs to another host, Rotate leaves it as it is and returns
// ErrNotOwner, but still forgets c's token, so the old key, which the user
// asked to replace, is refused from then on; the host then authorises
// nothing until a later rotation succeeds or it is started again. If
// saving fails, c keeps its old token, which the file still holds.
func Rotate(c *Conn) error {
	if err := owned(c); errors.Is(err, ErrNotOwner) {
		c.Token = ""
		return err
	}
	old := c.Token
	c.Token = NewToken()
	if err := Save(c); err != nil {
		c.Token = old
		return err
	}
	return nil
}

// Clear forgets c's port and token and saves the file, so nothing can use
// them once the host stops (ruling R33). The file is written only while it
// still names c's PID and port: a file another host has taken over is
// left alone (ErrNotOwner), and a missing file stays missing.
func Clear(c *Conn) error {
	err := owned(c)
	c.Port, c.Token = 0, ""
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return Save(c)
}

// PickPort listens on 127.0.0.1 at the preferred port if it is free, else on
// the first free port in 47120-47129.
func PickPort(preferred int) (net.Listener, int, error) {
	try := func(p int) (net.Listener, int, bool) {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err != nil {
			return nil, 0, false
		}
		return ln, p, true
	}
	if preferred >= PortMin && preferred <= PortMax {
		if ln, p, ok := try(preferred); ok {
			return ln, p, nil
		}
	}
	for p := PortMin; p <= PortMax; p++ {
		if p == preferred {
			continue
		}
		if ln, p, ok := try(p); ok {
			return ln, p, nil
		}
	}
	return nil, 0, fmt.Errorf("connfile: no free port in %d-%d", PortMin, PortMax)
}

// Newest returns the most recently updated usable connection file (see
// Usable); files of hosts that have gone are skipped.
func Newest() (*Conn, error) {
	dir, err := Dir()
	if err != nil {
		return nil, err
	}
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var best *Conn
	for _, e := range ents {
		n := e.Name()
		if e.IsDir() || !strings.HasPrefix(n, "connection-") || !strings.HasSuffix(n, ".json") {
			continue
		}
		c, err := read(filepath.Join(dir, n))
		if err != nil || Usable(c) != nil {
			continue
		}
		if best == nil || c.UpdatedAt.After(best.UpdatedAt) {
			best = c
		}
	}
	if best == nil {
		return nil, errors.New("connfile: no connection file found; is MCP for Thunderbird running?")
	}
	return best, nil
}
