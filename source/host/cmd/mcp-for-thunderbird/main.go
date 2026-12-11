// Copyright (C) 2026 Wade J. Beckett
// This file is part of MCP for Thunderbird, free software: you can redistribute
// it and/or modify it under the terms of the GNU General Public License as
// published by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
// SPDX-License-Identifier: GPL-3.0-or-later

// Command mcp-for-thunderbird is the local host for MCP for Thunderbird.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/wadejbeckett/mcp-for-thunderbird/host/internal/bridge"
	"github.com/wadejbeckett/mcp-for-thunderbird/host/internal/connect"
	"github.com/wadejbeckett/mcp-for-thunderbird/host/internal/connfile"
	"github.com/wadejbeckett/mcp-for-thunderbird/host/internal/server"
	"github.com/wadejbeckett/mcp-for-thunderbird/host/internal/setup"
)

// Version is set at build time with -ldflags "-X main.Version=...".
var Version = "0.0.0-dev"

// AddonID is the add-on Thunderbird names as argv[2] when it starts the
// host for native messaging.
const AddonID = "mcp-for-thunderbird-paulo@pftsite.com"

// shutdownGrace bounds how long open HTTP streams may hold up exit after
// Thunderbird closes the pipe; the whole stop stays under 2 s.
const shutdownGrace = 500 * time.Millisecond

// logger writes to stderr only: stdout belongs to native-messaging frames.
var logger = log.New(os.Stderr, "mcp-for-thunderbird: ", log.LstdFlags)

func main() {
	if len(os.Args) >= 3 && os.Args[2] == AddonID {
		ignoreSIGPIPE()
		// Thunderbird may end the host with SIGTERM when it quits; the
		// host then stops as on end of input, clearing its connection file.
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		err := RunNative(ctx, os.Stdin, os.Stdout)
		stop()
		if err != nil {
			logger.Printf("stopped: %v", err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(run(os.Args[1:], os.Stdout))
}

// run dispatches on args and returns the process exit code. The MCP
// servers of both modes report the build version: connect's server reads
// server.Version when it starts, so it is set here, before any mode runs.
func run(args []string, out io.Writer) int {
	server.Version = Version
	if len(args) == 1 && args[0] == "version" {
		fmt.Fprintf(out, "mcp-for-thunderbird %s\n", Version)
		return 0
	}
	if len(args) >= 1 && args[0] == "connect" {
		fs := flag.NewFlagSet("connect", flag.ContinueOnError)
		fs.SetOutput(os.Stderr)
		instance := fs.String("instance", "", "connection file instance id (default: the newest)")
		if err := fs.Parse(args[1:]); err != nil || fs.NArg() != 0 {
			return 2
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := connect.Run(ctx, os.Stdin, out, *instance); err != nil {
			logger.Printf("connect stopped: %v", err)
			return 1
		}
		return 0
	}
	if len(args) >= 1 && args[0] == "setup" {
		return runSetup(args[1:], out)
	}
	fmt.Fprintln(os.Stderr, "usage: mcp-for-thunderbird version | connect [--instance <id>] | setup [--native-only | --clients=a,b | --uninstall]")
	return 2
}

// runSetup registers the native manifest and lists the AI apps found
// (setup), also configures the named apps (--clients=a,b), registers the
// manifest only (--native-only), or removes the manifest and our entries
// (--uninstall). It never asks questions; consent for app configuration is
// the user naming the apps here or ticking them on the add-on's setup page.
func runSetup(args []string, out io.Writer) int {
	fs := flag.NewFlagSet("setup", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	nativeOnly := fs.Bool("native-only", false, "register the native-messaging manifest only")
	uninstall := fs.Bool("uninstall", false, "remove the manifest and this program's entries from AI apps")
	clientList := fs.String("clients", "", "comma-separated AI apps to configure: claude-desktop, claude-code, codex, cursor")
	if err := fs.Parse(args); err != nil || fs.NArg() != 0 {
		return 2
	}
	if (*uninstall && (*nativeOnly || *clientList != "")) || (*nativeOnly && *clientList != "") {
		fmt.Fprintln(os.Stderr, "setup: --native-only, --clients and --uninstall cannot be combined")
		return 2
	}
	code := 0
	report := func(st []bridge.ClientStatus, verb string) {
		for _, s := range st {
			switch {
			case s.Error != "":
				fmt.Fprintf(out, "%s: %s\n", s.Name, s.Error)
				code = 1
			case verb != "":
				fmt.Fprintf(out, "%s: %s\n", s.Name, verb)
			case s.Configured:
				fmt.Fprintf(out, "%s: found, set up\n", s.Name)
			case s.Found:
				fmt.Fprintf(out, "%s: found, not set up\n", s.Name)
			default:
				fmt.Fprintf(out, "%s: not found\n", s.Name)
			}
		}
	}
	if *uninstall {
		if err := setup.UnregisterNative(); err != nil {
			fmt.Fprintf(out, "native messaging: %v\n", err)
			code = 1
		} else {
			fmt.Fprintln(out, "native messaging: removed")
		}
		report(setup.Uninstall(), "entry removed if it was there")
		return code
	}
	bin, err := setup.Executable()
	if err != nil {
		fmt.Fprintf(out, "setup: cannot find this program's location: %v\n", err)
		return 1
	}
	if err := setup.RegisterNative(bin); err != nil {
		fmt.Fprintf(out, "native messaging: %v\n", err)
		return 1
	}
	fmt.Fprintln(out, "native messaging: registered for Thunderbird")
	if *nativeOnly {
		return 0
	}
	if *clientList != "" {
		var names []string
		for _, n := range strings.Split(*clientList, ",") {
			if n = strings.TrimSpace(n); n != "" {
				names = append(names, n)
			}
		}
		report(setup.Configure(names, bin), "set up")
		return code
	}
	report(setup.Detect(), "")
	fmt.Fprintln(out, "Set up AI apps from MCP for Thunderbird's setup page in Thunderbird, or with setup --clients=<names>.")
	return code
}

// RunNative serves MCP for the add-on that started the host, until the
// add-on closes stdin or ctx ends (a signal). It writes nothing to stdout
// except framed messages.
func RunNative(ctx context.Context, stdin io.Reader, stdout io.Writer) error {
	server.Version = Version
	b := bridge.New(stdin, stdout, Version)

	// Callbacks are registered before the first read so no message after
	// hello is lost. They run on the bridge reader goroutine (tools, config)
	// or their own goroutine, and never call Bridge.Call.
	var (
		mu       sync.Mutex
		srv      *server.Server
		tools    []string
		attDir   string
		gotTools bool
	)
	b.OnTools(func(t []string) {
		mu.Lock()
		defer mu.Unlock()
		if srv != nil {
			srv.SetTools(t)
			return
		}
		tools, gotTools = t, true
	})
	b.OnConfig(func(dir string) {
		mu.Lock()
		attDir = dir
		mu.Unlock()
	})
	current := func() *server.Server {
		mu.Lock()
		defer mu.Unlock()
		return srv
	}
	b.OnRotate(func() {
		if s := current(); s != nil {
			// Rotate refuses once the host is stopping (Clear has run),
			// so a late rotation cannot put a token back in the file.
			switch err := s.Rotate(); {
			case errors.Is(err, connfile.ErrNotOwner):
				logger.Printf("token rotation refused: the connection file belongs to another host; the old token no longer works, and requests are refused until a later rotation succeeds or Thunderbird starts the host again")
				return
			case err != nil:
				logger.Printf("token rotation refused: %v", err)
				return
			}
			logger.Printf("token rotated")
		}
	})
	b.OnTokenRequest(func() (string, string) {
		if s := current(); s != nil {
			return s.Token(), s.URL()
		}
		return "", ""
	})
	// clients_detect arrives as nil, clients_configure as the ticked names.
	b.OnClients(func(names []string) []bridge.ClientStatus {
		if names == nil {
			return setup.Detect()
		}
		bin, err := setup.Executable()
		if err != nil {
			bin = ""
		}
		return setup.Configure(names, bin)
	})

	hello, err := b.WaitHello(ctx)
	if errors.Is(err, bridge.ErrProtocol) {
		// The welcome ok:false is sent. Stay up, serving nothing, until
		// Thunderbird closes the pipe: exiting would make the add-on
		// reconnect every 25 s and lose its "Update needed" state.
		logger.Printf("add-on speaks another protocol; waiting for Thunderbird to close")
		select {
		case <-b.Done():
		case <-ctx.Done():
		}
		return nil
	}
	if err != nil {
		return err
	}
	tbVersion := safe(hello.Thunderbird)
	if tbVersion == "" {
		tbVersion = "unknown"
	}
	logger.Printf("started, add-on %s, Thunderbird %s, protocol %d", safe(hello.Version), tbVersion, hello.Protocol)

	// Every start mints a new token (R33). The old file only suggests the
	// port to try first, after a crash left it set.
	preferred := 0
	old, err := waitForOtherHost(ctx, hello.Instance)
	switch {
	case errors.Is(err, errOtherHost):
		_ = b.SendWelcome(0, "MCP for Thunderbird is already running for this profile in another Thunderbird")
		return err
	case ctx.Err() != nil:
		_ = b.SendWelcome(0, "MCP for Thunderbird is stopping")
		return ctx.Err()
	case err == nil:
		preferred = old.Port
	case !errors.Is(err, os.ErrNotExist):
		logger.Printf("connection file unreadable; creating a new one")
	}
	conn := &connfile.Conn{Instance: hello.Instance, Token: connfile.NewToken()}
	ln, port, err := connfile.PickPort(preferred)
	if err != nil {
		_ = b.SendWelcome(0, "No free port between 47120 and 47129")
		return err
	}
	conn.Port = port
	conn.PID = os.Getpid()
	conn.Started = connfile.StartMark(conn.PID)
	if err := connfile.Save(conn); err != nil {
		ln.Close()
		_ = b.SendWelcome(0, "Could not write the connection file")
		return err
	}

	mu.Lock()
	if !gotTools {
		tools = hello.Tools
	}
	if attDir == "" {
		attDir = hello.AttachmentDir
	}
	srv = server.New(b, conn, func() string { mu.Lock(); defer mu.Unlock(); return attDir })
	srv.Log = logger
	srv.SetTools(tools)
	handler := srv.Handler()
	mu.Unlock()

	hs := newHTTPServer(handler)
	serveErr := make(chan error, 1)
	go func() { serveErr <- hs.Serve(ln) }()
	logger.Printf("listening on 127.0.0.1:%d", port)
	if err := b.SendWelcome(port, ""); err != nil {
		// The file already names this port and token: clear it, or it
		// looks live for as long as this process's PID does.
		clearConn(srv)
		hs.Close()
		return err
	}

	var failed error
	select {
	case <-b.Done():
	case <-ctx.Done():
	case err := <-serveErr:
		failed = fmt.Errorf("HTTP server failed: %w", err)
	}
	// Clear the port and token first, so no proxy sends the token to
	// whatever binds the port next (R33), even if the stop is cut short.
	clearConn(srv)
	sctx, cancel := context.WithTimeout(context.Background(), shutdownGrace)
	defer cancel()
	if err := hs.Shutdown(sctx); err != nil {
		hs.Close()
	}
	if failed != nil {
		return failed // main logs it and exits 1
	}
	logger.Printf("stopped")
	return nil
}

// newHTTPServer serves handler with bounded headers and idle keep-alive
// connections. There is no whole-request ReadTimeout: it would also end
// the long-lived streams and calls that follow the request; the guard
// bounds reading each request body instead.
func newHTTPServer(handler http.Handler) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
		ErrorLog:          logger,
	}
}

// clearConn clears the connection file through srv, leaving a file another
// host has since taken over as it is.
func clearConn(srv *server.Server) {
	switch err := srv.Clear(); {
	case errors.Is(err, connfile.ErrNotOwner):
		logger.Printf("connection file now belongs to another host; left as it is")
	case err != nil:
		logger.Printf("could not clear the connection file: %v", err)
	}
}

// errOtherHost is returned when another running host serves the instance.
var errOtherHost = errors.New("another host is running for this instance")

// takeoverWait bounds how long a starting host waits for another host of
// the same instance to stop; a host stops within 2 s of Thunderbird
// closing its pipe. takeoverPoll is how often it looks.
var (
	takeoverWait = 3 * time.Second
	takeoverPoll = 100 * time.Millisecond
)

// waitForOtherHost reads the instance's connection file and decides
// whether this host may take it over. Decision: a file that names a port
// and a PID, other than ours, that is a running mcp-for-thunderbird
// belongs to a host still serving this instance (two Thunderbirds on a
// copied profile, or an add-on reload whose old host has not exited yet).
// Overwriting it would let the two hosts wipe each other's port and token,
// so this host waits up to takeoverWait for the other to stop (it clears
// its port on exit) and then refuses to start (errOtherHost). A file whose
// PID has exited, or now belongs to another program after a crash, is
// stale: it is logged and taken over. So is a file whose PID is known to
// have started at another time than the host that wrote it (a PID reused
// by a connect proxy or another profile's host, whatever listens on the
// port now), and a file whose port nobody listens on: a host saves the
// file only once it listens, so the PID is then not serving this
// instance. A start that cannot be read, or a file without one (written
// by a host before 0.2.0), proves nothing either way, and only the other
// checks decide. The file read last is returned so its port can be tried
// first.
func waitForOtherHost(ctx context.Context, instance string) (*connfile.Conn, error) {
	deadline := time.Now().Add(takeoverWait)
	logged := false
	for {
		old, err := connfile.Load(instance)
		if err != nil || old.Port == 0 || old.PID == os.Getpid() || old.PID <= 0 {
			return old, err
		}
		if !connfile.HostRunning(old.PID) || connfile.PIDReused(old) || portFree(old.Port) {
			if logged {
				logger.Printf("the other host has stopped; taking over the connection file")
			}
			return old, nil
		}
		if !logged {
			logger.Printf("connection file names another running host (PID %d); waiting for it to stop", old.PID)
			logged = true
		}
		if !time.Now().Before(deadline) {
			logger.Printf("another host (PID %d) still serves this profile; not starting", old.PID)
			return nil, errOtherHost
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(takeoverPoll):
		}
	}
}

// portFree reports whether port can be listened on at 127.0.0.1, so no
// host is serving on it.
func portFree(port int) bool {
	ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		return false
	}
	ln.Close()
	return true
}

// safe keeps an add-on-supplied version string to a short printable token.
func safe(s string) string {
	if len(s) > 32 {
		s = s[:32]
	}
	out := []rune{}
	for _, r := range s {
		if r > ' ' && r < 0x7f {
			out = append(out, r)
		}
	}
	return string(out)
}
