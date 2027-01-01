package recorder

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media/oggwriter"
)

type Track struct {
	Identity    string `json:"identity"`
	Label       string `json:"label,omitempty"`
	SID         string `json:"trackSid"`
	File        string `json:"file"`
	StartedAtMS int64  `json:"startedAtMs"`
	EndedAtMS   int64  `json:"endedAtMs"`
	DurationMS  int64  `json:"durationMs"`
	PacketCount int64  `json:"packetCount"`
	Bytes       int64  `json:"bytes"`
}

type Metadata struct {
	CallID      string  `json:"callId"`
	RoomName    string  `json:"roomName"`
	StartedAtMS int64   `json:"startedAtMs"`
	ConsentBeep bool    `json:"consentBeep"`
	Tracks      []Track `json:"tracks"`
	MixBytes    int64   `json:"mixBytes"`
}

var unsafeChars = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

func safe(s string) string {
	s = unsafeChars.ReplaceAllString(s, "_")
	if s == "" {
		return "_"
	}
	return s[:min(96, len(s))]
}

type capture struct {
	request   Request
	manifest  *manifest
	confirmed sync.Once
	abort     context.CancelFunc
	dir       string
	started   time.Time
	mu        sync.Mutex
	closed    bool
	wg        sync.WaitGroup
	tracks    []Track
	err       error
}

func (c *capture) confirm() {
	c.confirmed.Do(func() {
		c.wg.Add(1)
		go func() { defer c.wg.Done(); reportStatus(c.request, "recording") }()
	})
}

func (c *capture) checkpoint(track Track) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.manifest.Tracks = append(c.manifest.Tracks, track)
	return c.manifest.save(c.dir)
}

func (c *capture) subscribe(t *webrtc.TrackRemote, pub *lksdk.RemoteTrackPublication, p *lksdk.RemoteParticipant, labels map[string]string) {
	if !isListener(p) || t.Kind() != webrtc.RTPCodecTypeAudio {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	track := Track{Identity: p.Identity(), Label: labels[p.Identity()], SID: pub.SID()}
	c.wg.Add(1)
	go func() {
		defer c.wg.Done()
		err := c.read(t, &track)
		c.mu.Lock()
		defer c.mu.Unlock()
		if err != nil {
			c.err = errors.Join(c.err, err)
			c.abort()
		}
		if track.PacketCount > 0 {
			c.tracks = append(c.tracks, track)
		}
	}()
}

func (c *capture) open(track *Track, channels uint16) (*oggwriter.OggWriter, error) {
	stem := safe(track.Identity) + "-" + safe(track.SID)
	name := stem
	for i := 2; ; i++ {
		track.File = name + ".ogg"
		f, err := os.OpenFile(filepath.Join(c.dir, "tracks", track.File), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if errors.Is(err, os.ErrExist) {
			name = fmt.Sprintf("%s-%d", stem, i)
			continue
		}
		if err != nil {
			return nil, err
		}
		// WARNING: Pion v4.2.3's seek-back on Close assumes a single Ogg lacing byte.
		w, err := oggwriter.NewWith(&opusStream{file: f}, 48000, channels)
		if err != nil {
			_ = f.Close()
		}
		return w, err
	}
}

func trackEnded(err error) bool {
	var networkError net.Error
	return errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) ||
		(errors.As(err, &networkError) && networkError.Timeout())
}

func (c *capture) read(t *webrtc.TrackRemote, track *Track) (err error) {
	codec := t.Codec()
	if !strings.EqualFold(codec.MimeType, webrtc.MimeTypeOpus) || codec.ClockRate != 48000 {
		return errors.New("expected 48 kHz Opus audio")
	}
	var writer *oggwriter.OggWriter
	var last uint32
	defer func() {
		if writer == nil {
			return
		}
		err = errors.Join(err, writer.Close())
		info, e := os.Stat(filepath.Join(c.dir, "tracks", track.File))
		if e != nil {
			err = errors.Join(err, e)
			return
		}
		track.Bytes = info.Size()
	}()
	for {
		pkt, _, e := t.ReadRTP()
		if e != nil {
			if trackEnded(e) {
				return nil
			}
			return e
		}
		if !usable(pkt, last, track.PacketCount) {
			continue
		}
		offset := time.Since(c.started).Milliseconds()
		if writer == nil {
			track.StartedAtMS = offset
			writer, e = c.open(track, max(1, codec.Channels))
			if e != nil {
				return e
			}
		}
		if e = writer.WriteRTP(pkt); e != nil {
			return e
		}
		last = pkt.Timestamp
		track.PacketCount++
		track.EndedAtMS = offset
		track.DurationMS = offset - track.StartedAtMS
		if track.PacketCount == 1 {
			if err := c.checkpoint(*track); err != nil {
				return err
			}
			c.confirm()
		}
	}
}

// WARNING: A late or duplicate timestamp would become an unsigned multi-hour gap in oggwriter.
func usable(p *rtp.Packet, last uint32, count int64) bool {
	return len(p.Payload) > 0 && (count == 0 || int32(p.Timestamp-last) > 0)
}

func isListener(p *lksdk.RemoteParticipant) bool {
	return p.Kind() != lksdk.ParticipantEgress && !p.Permissions().GetRecorder()
}

func (c *capture) join(ctx context.Context, r Request, grace time.Duration) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	c.abort = cancel
	changed := make(chan struct{}, 1)
	notify := func() {
		select {
		case changed <- struct{}{}:
		default:
		}
	}
	disconnected := make(chan struct{})
	cb := lksdk.NewRoomCallback()
	cb.OnDisconnected = sync.OnceFunc(func() { close(disconnected) })
	ready := make(chan struct{})
	listenerReady := sync.OnceFunc(func() { close(ready) })
	cb.OnParticipantConnected = func(p *lksdk.RemoteParticipant) {
		if isListener(p) {
			listenerReady()
		}
		notify()
	}
	cb.OnParticipantDisconnected = func(*lksdk.RemoteParticipant) { notify() }
	cb.OnReconnecting = notify
	cb.OnReconnected = notify
	cb.OnTrackSubscribed = func(t *webrtc.TrackRemote, pub *lksdk.RemoteTrackPublication, p *lksdk.RemoteParticipant) {
		c.subscribe(t, pub, p, r.ParticipantLabels)
	}
	cb.OnTrackUnsubscribed = func(t *webrtc.TrackRemote, _ *lksdk.RemoteTrackPublication, _ *lksdk.RemoteParticipant) {
		if t.Kind() == webrtc.RTPCodecTypeAudio {
			_ = t.SetReadDeadline(time.Now())
		}
	}
	room := lksdk.NewRoom(cb)
	err := room.JoinWithToken(r.LiveKitURL, r.Token, lksdk.WithAutoSubscribe(true))
	if err == nil {
		if r.noticeEnabled() {
			for _, p := range room.GetRemoteParticipants() {
				if isListener(p) {
					listenerReady()
					break
				}
			}
			c.wg.Add(1)
			go func() {
				defer c.wg.Done()
				playRoomChime(ctx, room, ready)
			}()
		}
		waitForEnd(ctx, room, changed, disconnected, grace)
		cancel()
	}
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	room.Disconnect()
	c.wg.Wait()
	if err != nil {
		return errors.New("LiveKit join failed")
	}
	if c.err != nil {
		return c.err
	}
	if len(c.tracks) == 0 {
		return errors.New("no audio received")
	}
	sort.Slice(c.tracks, func(i, j int) bool { return c.tracks[i].StartedAtMS < c.tracks[j].StartedAtMS })
	return nil
}

func waitForEnd(ctx context.Context, room *lksdk.Room, changed, disconnected <-chan struct{}, grace time.Duration) {
	empty := func() bool {
		if room.ConnectionState() != lksdk.ConnectionStateConnected {
			return false
		}
		for _, p := range room.GetRemoteParticipants() {
			if isListener(p) {
				return false
			}
		}
		return true
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	for {
		timer.Stop()
		if empty() {
			timer.Reset(grace)
		}
		select {
		case <-ctx.Done():
			return
		case <-disconnected:
			return
		case <-changed:
		case <-timer.C:
			if empty() {
				return
			}
		}
	}
}
