package recorder

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/livekit/server-sdk-go/v2/pkg/oggreader"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/rtcerr"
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
	if duration < 760*time.Millisecond || duration > 790*time.Millisecond {
		t.Fatalf("chime duration %v", duration)
	}
	pcm, err := exec.Command("ffmpeg", "-v", "error", "-i", name, "-ar", "8000", "-f", "u8", "-").Output()
	if err != nil || len(pcm) < 8*750 {
		t.Fatalf("decoding chime (%d samples): %v", len(pcm), err)
	}
	for i, sample := range pcm[:8*330] {
		if sample < 126 || sample > 130 {
			t.Fatalf("expected silence while subscribers negotiate, got %d at sample %d", sample, i)
		}
	}
	for startMS, hz := range map[int]float64{375: 880, 565: 1175} {
		var re, im float64
		window := pcm[8*startMS : 8*(startMS+80)]
		for i, sample := range window {
			sin, cos := math.Sincos(2 * math.Pi * hz * float64(i) / 8000)
			re += (float64(sample) - 128) * cos
			im += (float64(sample) - 128) * sin
		}
		if math.Hypot(re, im)/float64(len(window)) < 8 {
			t.Errorf("missing %.0f Hz tone at %d ms", hz, startMS)
		}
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
			finishedWriting := time.Now()
			if mode == "complete" {
				close(complete)
			} else {
				cancel()
			}
			if mode == "late publication" {
				select {
				case <-done:
					t.Error("chime returned while publish was still running")
				case <-time.After(50 * time.Millisecond):
				}
			}
			close(release)
			select {
			case <-done:
			case <-time.After(time.Second):
				t.Error("chime held up shutdown after publish returned")
			}
			if mode == "complete" && time.Since(finishedWriting) < 150*time.Millisecond {
				t.Error("unpublished before the playback tail could drain")
			}
			select {
			case <-stopped:
			case <-time.After(time.Second):
				t.Error("track not unpublished")
			}
		})
	}
}

func TestChimeUnpublishErrors(t *testing.T) {
	var logs bytes.Buffer
	defer log.SetOutput(log.Writer())
	log.SetOutput(&logs)
	complete := make(chan struct{})
	close(complete)
	for _, tc := range []struct {
		err  error
		warn bool
	}{
		{&rtcerr.InvalidAccessError{Err: webrtc.ErrSenderNotCreatedByConnection}, false},
		{errors.New("private-token"), true},
	} {
		logs.Reset()
		publishChime(t.Context(), complete, func() (func() error, error) {
			return func() error { return tc.err }, nil
		})
		if strings.Contains(logs.String(), "unpublish failed") != tc.warn || strings.Contains(logs.String(), "private-token") {
			t.Errorf("unexpected warning for %v: %q", tc.err, logs.String())
		}
	}
}

func TestSubscribeIgnoresNonListeners(t *testing.T) {
	room := lksdk.NewRoom(lksdk.NewRoomCallback())
	room.OnParticipantUpdate([]*livekit.ParticipantInfo{
		{Identity: "recorder", Sid: "PA_R", Permission: &livekit.ParticipantPermission{Recorder: true}},
		{Identity: "egress", Sid: "PA_E", Kind: livekit.ParticipantInfo_EGRESS},
	})
	var c capture
	for _, identity := range []string{"recorder", "egress"} {
		p := room.GetParticipantByIdentity(identity)
		if p == nil {
			t.Fatalf("missing test participant %s", identity)
		}
		c.subscribe(nil, nil, p, nil)
	}
}

func TestChimeWaitsForPublisher(t *testing.T) {
	states := []webrtc.PeerConnectionState{webrtc.PeerConnectionStateConnecting, webrtc.PeerConnectionStateConnected}
	err := waitForChimePublisher(t.Context(), func() webrtc.PeerConnectionState {
		state := states[0]
		states = states[1:]
		return state
	})
	if err != nil || len(states) != 0 {
		t.Fatalf("publisher not connected: %v", err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	stopped := false
	publishChime(ctx, nil, func() (func() error, error) {
		cancel()
		return func() error { stopped = true; return nil }, waitForChimePublisher(ctx, func() webrtc.PeerConnectionState {
			return webrtc.PeerConnectionStateConnecting
		})
	})
	if !stopped {
		t.Error("cancellation during connection left the track published")
	}
}
