package recorder

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestTrackUnsubscribeDeadline(t *testing.T) {
	if !trackEnded(&net.DNSError{IsTimeout: true}) || trackEnded(errors.New("invalid RTP packet")) {
		t.Fatal("unsubscribe must finalize while capture errors must fail")
	}
}

func TestRecorderStatus(t *testing.T) {
	var attempts atomic.Int32
	received := make(chan string, 3)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/calls/demo/recording-status" || r.Header.Get("Authorization") != "Bearer test" {
			t.Errorf("wrong status destination or credentials")
		}
		var body map[string]string
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("invalid status")
		}
		if attempts.Add(1) == 1 {
			w.WriteHeader(503)
			return
		}
		received <- body["status"]
	}))
	defer server.Close()
	req := request()
	req.CallbackURL, req.CallbackToken = server.URL+"/api/calls/demo/recording-complete", "test"
	service := New(Config{})
	service.run = func(context.Context, Request) error { return errors.New("LiveKit join failed") }
	body, _ := json.Marshal(req)
	post := httptest.NewRequest(http.MethodPost, "/recordings/start", strings.NewReader(string(body)))
	post.Header.Set("Authorization", "Bearer test")
	w := httptest.NewRecorder()
	service.Handler("test").ServeHTTP(w, post)
	service.Shutdown()
	if w.Code != 202 || len(received) != 1 || <-received != "failed" {
		t.Fatal("missing failed join callback")
	}
	c := capture{request: req}
	c.confirm()
	c.confirm()
	c.wg.Wait()
	if len(received) != 1 || <-received != "recording" || attempts.Load() != 3 {
		t.Fatal("expected one capture confirmation")
	}
}

func TestRecoverPending(t *testing.T) {
	for _, stage := range []string{"capturing", "finalizing", "delivering"} {
		t.Run(stage, func(t *testing.T) {
			root := t.TempDir()
			t.Setenv("RECORDER_API_KEY", "test-key")
			t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			must(os.WriteFile(filepath.Join(root, "ffmpeg"), []byte("#!/bin/sh\nfor out do :; done\nprintf OggSmixed > \"$out\"\n"), 0700))
			dir := filepath.Join(root, "demo")
			must(os.MkdirAll(filepath.Join(dir, "tracks"), 0700))
			must(os.WriteFile(filepath.Join(dir, "tracks", "speaker.ogg"), []byte("OggStrack"), 0600))
			want := "OggSmixed"
			if stage == "delivering" {
				want = "OggSsaved"
				must(os.WriteFile(filepath.Join(dir, "call.ogg"), []byte(want), 0600))
			}
			var count atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Idempotency-Key") != "demo" || r.Header.Get("Authorization") != "Bearer test-key" || r.URL.Path != "/recording-complete" {
					t.Error("bad recovery headers or URL")
				}
				if err := r.ParseMultipartForm(1024); err != nil {
					t.Error(err)
					return
				}
				defer r.MultipartForm.RemoveAll()
				var m Metadata
				if json.Unmarshal([]byte(r.FormValue("metadata")), &m) != nil || len(m.Tracks) != 1 || m.Tracks[0].StartedAtMS != 120 || m.Tracks[0].Bytes != 9 {
					t.Error("lost track metadata")
				}
				f, _, err := r.FormFile("mix")
				if err != nil {
					t.Error(err)
					return
				}
				defer f.Close()
				buf := make([]byte, 64)
				n, _ := f.Read(buf)
				if string(buf[:n]) != want {
					t.Error("wrong mix")
				}
				count.Add(1)
			}))
			defer server.Close()
			m := manifest{Metadata: Metadata{CallID: "demo", RoomName: "demo", Tracks: []Track{{Identity: "speaker", File: "speaker.ogg", StartedAtMS: 120}}}, CallbackURL: server.URL + "/recording-complete", Stage: stage}
			must(m.save(dir))
			cfg := Config{WorkDir: root, KeepFiles: true}
			for range 2 {
				service := New(cfg)
				must(service.RecoverPending(context.Background()))
				service.wg.Wait()
				service.Shutdown()
			}
			data, err := os.ReadFile(filepath.Join(dir, "job.json"))
			must(err)
			info, err := os.Stat(filepath.Join(dir, "job.json"))
			must(err)
			if count.Load() != 1 || info.Mode().Perm() != 0600 || strings.Contains(string(data), "test-key") || !strings.Contains(string(data), `"stage":"done"`) {
				t.Fatalf("recovery failed: deliveries %d", count.Load())
			}
		})
	}
}

func TestMixFailureReportsStatusAndPreservesJob(t *testing.T) {
	root := t.TempDir()
	t.Setenv("RECORDER_API_KEY", "test-key")
	t.Setenv("PATH", root)
	dir := filepath.Join(root, "demo")
	if err := os.MkdirAll(filepath.Join(dir, "tracks"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tracks", "speaker.ogg"), []byte("OggStrack"), 0600); err != nil {
		t.Fatal(err)
	}
	var failed atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		if r.URL.Path == "/recording-status" && json.NewDecoder(r.Body).Decode(&body) == nil && body["status"] == "failed" {
			failed.Store(true)
		}
	}))
	defer server.Close()
	m := manifest{Metadata: Metadata{CallID: "demo", RoomName: "demo", Tracks: []Track{{Identity: "speaker", File: "speaker.ogg"}}}, CallbackURL: server.URL + "/recording-complete", CallbackToken: "test-key", Stage: "finalizing"}
	if err := m.save(dir); err != nil {
		t.Fatal(err)
	}
	service := New(Config{WorkDir: root})
	if err := service.RecoverPending(context.Background()); err != nil {
		t.Fatal(err)
	}
	service.wg.Wait()
	service.Shutdown()
	data, err := os.ReadFile(filepath.Join(dir, "job.json"))
	if err != nil || strings.Contains(string(data), "test-key") || !strings.Contains(string(data), `"stage":"finalizing"`) || !failed.Load() {
		t.Fatal("failed mix must notify hub and retain a retryable manifest without the shared key")
	}
}
