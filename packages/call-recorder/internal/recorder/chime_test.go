package recorder

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/livekit/server-sdk-go/v2/pkg/oggreader"
)

func TestConsentNotice(t *testing.T) {
	for _, tc := range []struct {
		notice               string
		beep, valid, enabled bool
	}{
		{"", false, true, false},
		{"off", false, true, false},
		{"beep", false, true, true},
		{"announcement", false, true, true},
		{"", true, true, true},
		{"off", true, true, true},
		{"unknown", true, false, false},
	} {
		r := request()
		r.ConsentBeep = tc.beep
		if err := json.Unmarshal([]byte(`{"consentNotice":"`+tc.notice+`"}`), &r); err != nil {
			t.Fatal(err)
		}
		if err := r.Validate(); (err == nil) != tc.valid {
			t.Errorf("notice %q, beep %t: validation error %v", tc.notice, tc.beep, err)
		}
		if tc.valid && r.noticeEnabled() != tc.enabled {
			t.Errorf("notice %q, beep %t: want enabled %t", tc.notice, tc.beep, tc.enabled)
		}
	}
}

func TestChimeOpus(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("FFmpeg is required for the Opus synthesis test")
	}
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	name, err := synthesizeChime(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(name)
	if err != nil || !bytes.HasPrefix(data, []byte("OggS")) {
		t.Fatalf("invalid Ogg file (%d bytes): %v", len(data), err)
	}
	reader, header, err := oggreader.NewOggReader(bytes.NewReader(data))
	if err != nil || header.Channels != 1 || header.SampleRate != 48000 {
		t.Fatalf("invalid Opus header: %v, %v", header, err)
	}
	var duration time.Duration
	for {
		packet, err := reader.ReadPacket()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		d, err := oggreader.ParsePacketDuration(packet)
		if err != nil {
			t.Fatal(err)
		}
		duration += d
	}
	if duration < 440*time.Millisecond || duration > 500*time.Millisecond {
		t.Fatalf("chime duration %v", duration)
	}
	if err := os.Remove(name); err != nil {
		t.Fatal(err)
	}
	ready := make(chan struct{})
	close(ready)
	var logs bytes.Buffer
	defer log.SetOutput(log.Writer())
	log.SetOutput(&logs)
	attempted := make(chan struct{})
	playConsentChime(t.Context(), true, ready, func(*lksdk.LocalTrack) (func() error, error) {
		close(attempted)
		return nil, errors.New("private-token")
	})
	select {
	case <-attempted:
	default:
		t.Fatal("no publication attempted")
	}
	if !strings.Contains(logs.String(), "publish") || strings.Contains(logs.String(), "private-token") {
		t.Errorf("unsafe or missing warning: %q", logs.String())
	}
	checkChimeCleanup(t, dir)
}

func checkChimeCleanup(t *testing.T, dir string) {
	t.Helper()
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatalf("temporary files left behind: %v, %v", files, err)
	}
}

func TestChimeUnavailable(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	t.Setenv("PATH", dir)
	ready := make(chan struct{})
	close(ready)
	var logs bytes.Buffer
	defer log.SetOutput(log.Writer())
	log.SetOutput(&logs)
	playConsentChime(t.Context(), false, ready, nil)
	playConsentChime(t.Context(), true, ready, nil)
	if !strings.Contains(logs.String(), "permission") || !strings.Contains(logs.String(), "synthesis") {
		t.Errorf("missing warnings: %q", logs.String())
	}
	checkChimeCleanup(t, dir)
}

func TestChimeWaitCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		playConsentChime(ctx, true, nil, nil)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("wait for a listener ignored cancellation")
	}
}

func TestChimeUnpublish(t *testing.T) {
	for _, mode := range []string{"complete", "cancel", "late publication"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			complete := make(chan struct{})
			release := make(chan struct{})
			started := make(chan struct{})
			stopped := make(chan struct{})
			done := make(chan struct{})
			go func() {
				defer close(done)
				publishChime(ctx, complete, func() (func() error, error) {
					close(started)
					if mode == "late publication" {
						<-release
					}
					return func() error { close(stopped); return nil }, nil
				})
			}()
			<-started
			if mode == "complete" {
				close(complete)
			} else {
				cancel()
			}
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Error("chime held up shutdown")
			}
			close(release)
			select {
			case <-stopped:
			case <-time.After(time.Second):
				t.Error("track not unpublished")
			}
		})
	}
}
