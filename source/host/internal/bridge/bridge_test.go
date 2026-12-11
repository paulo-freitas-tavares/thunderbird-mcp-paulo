// Copyright (C) 2026 Wade J. Beckett
// This file is part of MCP for Thunderbird, free software: you can redistribute
// it and/or modify it under the terms of the GNU General Public License as
// published by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
// SPDX-License-Identifier: GPL-3.0-or-later

package bridge

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"testing"
	"time"

	"github.com/wadejbeckett/mcp-for-thunderbird/host/internal/nativemsg"
)

// fakeAddon is the Thunderbird side of the pipe pair.
type fakeAddon struct {
	t      *testing.T
	toHost *io.PipeWriter // add-on writes here; the bridge reads
	fromHo *io.PipeReader // bridge writes; the add-on reads
	b      *Bridge
}

func newPair(t *testing.T) (*Bridge, *fakeAddon) {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	b := New(inR, outW, "9.9.9")
	b.SetCallTimeout(5 * time.Second)
	f := &fakeAddon{t: t, toHost: inW, fromHo: outR, b: b}
	t.Cleanup(func() { inW.Close(); outR.Close() })
	return b, f
}

func (f *fakeAddon) send(m map[string]any) {
	f.t.Helper()
	raw, _ := json.Marshal(m)
	if err := nativemsg.Write(f.toHost, raw); err != nil {
		f.t.Fatalf("fake send: %v", err)
	}
}

func (f *fakeAddon) recv() map[string]any {
	f.t.Helper()
	raw, err := nativemsg.Read(f.fromHo)
	if err != nil {
		f.t.Fatalf("fake recv: %v", err)
	}
	if len(raw) > nativemsg.MaxOutgoing {
		f.t.Fatalf("frame of %d bytes exceeds 1 MiB", len(raw))
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		f.t.Fatal(err)
	}
	return m
}

func (f *fakeAddon) hello(protocol int) {
	f.send(map[string]any{"type": "hello", "protocol": protocol, "version": "1.2.3",
		"instance": "inst-1", "tools": []string{"mail_search"}, "attachmentDir": "/tmp/att", "thunderbird": "153.6.0"})
}

func TestHelloWelcome(t *testing.T) {
	b, f := newPair(t)
	go f.hello(1)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	h, err := b.WaitHello(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if h.Protocol != 1 || h.Version != "1.2.3" || h.Instance != "inst-1" ||
		len(h.Tools) != 1 || h.Tools[0] != "mail_search" || h.AttachmentDir != "/tmp/att" || h.Thunderbird != "153.6.0" {
		t.Fatalf("hello = %+v", h)
	}
	go func() { _ = b.SendWelcome(47120, "") }()
	w := f.recv()
	if w["type"] != "welcome" || w["ok"] != true || w["port"] != float64(47120) ||
		w["protocol"] != float64(1) || w["version"] != "9.9.9" {
		t.Fatalf("welcome = %v", w)
	}
	if _, has := w["error"]; has {
		t.Fatal("welcome ok must not carry error")
	}
	go func() { _ = b.SendWelcome(0, "port range busy") }()
	w = f.recv()
	if w["ok"] != false || w["error"] != "port range busy" {
		t.Fatalf("welcome = %v", w)
	}
}

func TestProtocolMismatch(t *testing.T) {
	b, f := newPair(t)
	go f.hello(2)
	w := make(chan map[string]any, 1)
	go func() { w <- f.recv() }()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, err := b.WaitHello(ctx); err == nil {
		t.Fatal("WaitHello should fail on protocol 2")
	}
	got := <-w
	if got["type"] != "welcome" || got["ok"] != false || got["error"] == "" || got["error"] == nil {
		t.Fatalf("welcome = %v", got)
	}
}

func TestConcurrentCallsMatchIds(t *testing.T) {
	b, f := newPair(t)
	const n = 50
	// Fake: collect all calls, then answer in reverse order.
	go func() {
		var ids []string
		var args []string
		for i := 0; i < n; i++ {
			m := f.recv()
			if m["type"] != "call" || m["tool"] != "mail_read" || m["client"] != "tester" {
				t.Errorf("call = %v", m)
			}
			ids = append(ids, m["id"].(string))
			args = append(args, string(mustJSON(m["args"])))
		}
		for i := n - 1; i >= 0; i-- {
			f.send(map[string]any{"type": "result", "id": ids[i], "ok": true,
				"content": map[string]any{"echo": json.RawMessage(args[i])}})
		}
	}()
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			res, err := b.Call(context.Background(), "mail_read",
				json.RawMessage(fmt.Sprintf(`{"n":%d}`, i)), "tester", nil)
			if err != nil {
				t.Errorf("call %d: %v", i, err)
				return
			}
			want := fmt.Sprintf(`{"echo":{"n":%d}}`, i)
			if string(res.Content) != want {
				t.Errorf("call %d got %s want %s", i, res.Content, want)
			}
		}(i)
	}
	wg.Wait()
}

func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }

func TestCallError(t *testing.T) {
	b, f := newPair(t)
	go func() {
		m := f.recv()
		f.send(map[string]any{"type": "result", "id": m["id"], "ok": false,
			"error": map[string]any{"code": "paused", "message": "Paused by the user in Thunderbird"}})
	}()
	_, err := b.Call(context.Background(), "mail_search", json.RawMessage(`{}`), "x", nil)
	var ce CallError
	if !errors.As(err, &ce) || ce.Code != "paused" || ce.Message != "Paused by the user in Thunderbird" {
		t.Fatalf("err = %#v", err)
	}
}

func TestCallTimeout(t *testing.T) {
	b, f := newPair(t)
	b.SetCallTimeout(50 * time.Millisecond)
	go f.recv() // swallow the call, never answer
	start := time.Now()
	_, err := b.Call(context.Background(), "mail_search", json.RawMessage(`{}`), "x", nil)
	var ce CallError
	if !errors.As(err, &ce) || ce.Code != "thunderbird_error" || ce.Message != "Thunderbird did not answer in 60 s" {
		t.Fatalf("err = %#v", err)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatal("timeout took too long")
	}
	// A late answer for the timed-out id must not break anything.
	f.send(map[string]any{"type": "result", "id": "gone", "ok": true, "content": 1})
}

func TestContextCancel(t *testing.T) {
	b, f := newPair(t)
	go f.recv()
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(30 * time.Millisecond); cancel() }()
	_, err := b.Call(ctx, "mail_search", json.RawMessage(`{}`), "x", nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
}

func TestBlobChunking(t *testing.T) {
	b, f := newPair(t)
	blob := make([]byte, 2<<20)
	for i := range blob {
		blob[i] = byte(i * 7)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		var got []byte
		var blobID string
		chunks := 0
		for {
			m := f.recv()
			if m["type"] == "call" {
				ids, _ := m["blobs"].([]any)
				if len(ids) != 1 || ids[0] != blobID {
					t.Errorf("call blobs = %v, blob id %q", m["blobs"], blobID)
				}
				f.send(map[string]any{"type": "result", "id": m["id"], "ok": true, "content": "done"})
				break
			}
			if m["type"] != "blob" {
				t.Errorf("unexpected %v", m["type"])
				return
			}
			if int(m["seq"].(float64)) != chunks {
				t.Errorf("seq = %v, want %d", m["seq"], chunks)
			}
			blobID = m["blob"].(string)
			piece, err := base64.StdEncoding.DecodeString(m["data"].(string))
			if err != nil {
				t.Error(err)
			}
			got = append(got, piece...)
			chunks++
			if last := m["last"].(bool); last != (chunks == 3) {
				t.Errorf("chunk %d last = %v", chunks, last)
			}
		}
		if chunks != 3 {
			t.Errorf("chunks = %d, want 3", chunks)
		}
		if !bytes.Equal(got, blob) {
			t.Error("reassembled blob differs")
		}
	}()
	if _, err := b.Call(context.Background(), "mail_compose", json.RawMessage(`{}`), "x", [][]byte{blob}); err != nil {
		t.Fatal(err)
	}
	<-done
}

func TestEOFFailsPending(t *testing.T) {
	b, f := newPair(t)
	errs := make(chan error, 3)
	for i := 0; i < 3; i++ {
		go func() {
			_, err := b.Call(context.Background(), "mail_search", json.RawMessage(`{}`), "x", nil)
			errs <- err
		}()
	}
	for i := 0; i < 3; i++ {
		f.recv()
	}
	f.toHost.Close()
	for i := 0; i < 3; i++ {
		var ce CallError
		if err := <-errs; !errors.As(err, &ce) || ce.Code != "thunderbird_error" || ce.Message != "Thunderbird closed" {
			t.Fatalf("err = %#v", err)
		}
	}
	// New calls after close fail at once.
	_, err := b.Call(context.Background(), "mail_search", json.RawMessage(`{}`), "x", nil)
	var ce CallError
	if !errors.As(err, &ce) || ce.Message != "Thunderbird closed" {
		t.Fatalf("post-close err = %#v", err)
	}
}

func TestToolsUpdateCallback(t *testing.T) {
	b, f := newPair(t)
	got := make(chan []string, 1)
	b.OnTools(func(t []string) { got <- t })
	cfg := make(chan string, 1)
	b.OnConfig(func(d string) { cfg <- d })
	rot := make(chan struct{}, 1)
	b.OnRotate(func() { rot <- struct{}{} })
	b.OnTokenRequest(func() (string, string) { return "tok", "http://127.0.0.1:47120/mcp" })
	b.OnClients(func(configure []string) []ClientStatus {
		if configure != nil {
			return []ClientStatus{{Name: configure[0], Found: true, Configured: true}}
		}
		return []ClientStatus{{Name: "cursor", Found: true, Error: "boom"}}
	})
	b.Start()

	f.send(map[string]any{"type": "tools", "tools": []string{"mail_read", "mail_mark"}})
	if v := <-got; len(v) != 2 || v[0] != "mail_read" || v[1] != "mail_mark" {
		t.Fatalf("tools = %v", v)
	}
	f.send(map[string]any{"type": "config", "attachmentDir": "/x"})
	if v := <-cfg; v != "/x" {
		t.Fatalf("config = %q", v)
	}
	f.send(map[string]any{"type": "rotate_token"})
	<-rot

	f.send(map[string]any{"type": "token_request"})
	m := f.recv()
	if m["type"] != "token" || m["token"] != "tok" || m["url"] != "http://127.0.0.1:47120/mcp" {
		t.Fatalf("token msg = %v", m)
	}
	f.send(map[string]any{"type": "clients_detect", "req": "r1"})
	m = f.recv()
	cl := m["clients"].([]any)[0].(map[string]any)
	if m["type"] != "clients_result" || m["req"] != "r1" || cl["name"] != "cursor" ||
		cl["found"] != true || cl["configured"] != false || cl["error"] != "boom" {
		t.Fatalf("clients_result = %v", m)
	}
	f.send(map[string]any{"type": "clients_configure", "req": "r2", "clients": []string{"claude"}})
	m = f.recv()
	cl = m["clients"].([]any)[0].(map[string]any)
	if m["req"] != "r2" || cl["name"] != "claude" || cl["configured"] != true {
		t.Fatalf("clients_result = %v", m)
	}
	if _, has := cl["error"]; has {
		t.Fatal("empty error must be omitted")
	}
}

func TestResultWithSave(t *testing.T) {
	b, f := newPair(t)
	payload := []byte("%PDF-1.4 hello")
	go func() {
		m := f.recv()
		f.send(map[string]any{"type": "result", "id": m["id"], "ok": true,
			"content": map[string]any{"saved": true},
			"save":    map[string]any{"name": "a.pdf", "data": base64.StdEncoding.EncodeToString(payload)}})
	}()
	res, err := b.Call(context.Background(), "mail_attachment", json.RawMessage(`{}`), "x", nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Save == nil || res.Save.Name != "a.pdf" || !bytes.Equal(res.Save.Data, payload) {
		t.Fatalf("save = %+v", res.Save)
	}
	if string(res.Content) != `{"saved":true}` {
		t.Fatalf("content = %s", res.Content)
	}
}

// A Thunderbird that stops reading must not hold calls or replies past the
// call timeout: the writer goroutine is stuck, the callers are not.
func TestStalledReaderBoundsCallsAndReplies(t *testing.T) {
	b, _ := newPair(t) // the fake add-on never reads
	b.SetCallTimeout(100 * time.Millisecond)
	type res struct {
		err  error
		took time.Duration
	}
	call := func() <-chan res {
		ch := make(chan res, 1)
		go func() {
			start := time.Now()
			_, err := b.Call(context.Background(), "mail_move", json.RawMessage(`{}`), "x", nil)
			ch <- res{err, time.Since(start)}
		}()
		return ch
	}
	wait := func(ch <-chan res) res {
		select {
		case r := <-ch:
			return r
		case <-time.After(3 * time.Second):
			t.Fatal("call still blocked 3 s after a 100 ms timeout")
		}
		return res{}
	}
	// The first call's frame is taken by the writer, which then blocks:
	// it may have reached Thunderbird.
	first := wait(call())
	var ce CallError
	if !errors.As(first.err, &ce) || ce.Message != "Thunderbird did not answer in 60 s" || !ce.MayHaveCompleted {
		t.Fatalf("first err = %#v", first.err)
	}
	// Later calls never reach the writer: certainly not sent.
	second := wait(call())
	if !errors.As(second.err, &ce) || ce.Code != "thunderbird_error" || ce.MayHaveCompleted {
		t.Fatalf("second err = %#v", second.err)
	}
	if second.took > time.Second {
		t.Fatalf("second call took %v", second.took)
	}
	done := make(chan error, 1)
	go func() { done <- b.SendWelcome(47120, "") }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("welcome to a stalled reader reported success")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("welcome still blocked 3 s after a 100 ms timeout")
	}
}

// A call that reached Thunderbird and then timed out, was cancelled, or
// lost Thunderbird may have happened; the error says so.
func TestUnansweredCallMayHaveCompleted(t *testing.T) {
	t.Run("timeout", func(t *testing.T) {
		b, f := newPair(t)
		b.SetCallTimeout(50 * time.Millisecond)
		go f.recv()
		_, err := b.Call(context.Background(), "mail_send", json.RawMessage(`{}`), "x", nil)
		var ce CallError
		if !errors.As(err, &ce) || !ce.MayHaveCompleted {
			t.Fatalf("err = %#v", err)
		}
	})
	t.Run("cancel", func(t *testing.T) {
		b, f := newPair(t)
		ctx, cancel := context.WithCancel(context.Background())
		go func() { f.recv(); cancel() }()
		_, err := b.Call(ctx, "mail_send", json.RawMessage(`{}`), "x", nil)
		var ce CallError
		if !errors.As(err, &ce) || !ce.MayHaveCompleted || ce.Message != "The request was cancelled" || !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %#v", err)
		}
	})
	t.Run("closed", func(t *testing.T) {
		b, f := newPair(t)
		go func() { f.recv(); f.toHost.Close() }()
		_, err := b.Call(context.Background(), "mail_send", json.RawMessage(`{}`), "x", nil)
		var ce CallError
		if !errors.As(err, &ce) || !ce.MayHaveCompleted || ce.Message != "Thunderbird closed" {
			t.Fatalf("err = %#v", err)
		}
	})
	t.Run("cancelled before sending", func(t *testing.T) {
		b, _ := newPair(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err := b.Call(ctx, "mail_send", json.RawMessage(`{}`), "x", nil)
		var ce CallError
		if errors.As(err, &ce) && ce.MayHaveCompleted {
			t.Fatalf("err = %#v, nothing was sent", err)
		}
	})
}

// Thunderbird's time to answer starts once the call frame is written, so
// a slow attachment transfer does not use it up.
func TestAnswerTimeStartsAfterBlobs(t *testing.T) {
	b, f := newPair(t)
	b.SetCallTimeout(time.Second)
	blob := make([]byte, 2<<20) // three chunks
	go func() {
		for {
			time.Sleep(150 * time.Millisecond) // a slow reader: 600 ms for blob and call
			m := f.recv()
			if m["type"] == "call" {
				time.Sleep(600 * time.Millisecond)
				f.send(map[string]any{"type": "result", "id": m["id"], "ok": true, "content": "done"})
				return
			}
		}
	}()
	if _, err := b.Call(context.Background(), "mail_draft", json.RawMessage(`{}`), "x", [][]byte{blob}); err != nil {
		t.Fatalf("call with a slow blob transfer: %v", err)
	}
}

// A token_request sent straight after rotate_token is answered with the
// key the rotation made, so the add-on can tell a rotation from a refusal.
func TestTokenRequestAfterRotateSeesNewKey(t *testing.T) {
	b, f := newPair(t)
	var mu sync.Mutex
	tok := "old"
	b.OnRotate(func() {
		time.Sleep(50 * time.Millisecond) // a slow file write
		mu.Lock()
		tok = "new"
		mu.Unlock()
	})
	b.OnTokenRequest(func() (string, string) {
		mu.Lock()
		defer mu.Unlock()
		return tok, "http://127.0.0.1:47120/mcp"
	})
	b.Start()
	f.send(map[string]any{"type": "rotate_token"})
	f.send(map[string]any{"type": "token_request"})
	if m := f.recv(); m["type"] != "token" || m["token"] != "new" {
		t.Fatalf("token after rotate = %v, want the new key", m)
	}
}

// A later hello, even one with another protocol, changes nothing once a
// hello has been accepted: rotation and token requests keep working.
func TestLaterHelloIgnored(t *testing.T) {
	b, f := newPair(t)
	rot := make(chan struct{}, 1)
	b.OnRotate(func() { rot <- struct{}{} })
	b.OnTokenRequest(func() (string, string) { return "tok", "http://127.0.0.1:47120/mcp" })
	go f.hello(1)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, err := b.WaitHello(ctx); err != nil {
		t.Fatal(err)
	}
	f.hello(99)
	f.send(map[string]any{"type": "rotate_token"})
	select {
	case <-rot:
	case <-time.After(3 * time.Second):
		t.Fatal("rotate_token ignored after a second hello")
	}
	f.send(map[string]any{"type": "token_request"})
	if m := f.recv(); m["type"] != "token" || m["token"] != "tok" {
		t.Fatalf("token after a second hello = %v", m)
	}
}
