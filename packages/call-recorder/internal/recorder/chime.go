package recorder

import (
	"context"
	"errors"
	"log"
	"os"
	"os/exec"
	"sync"
	"time"

	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/webrtc/v4"
)

func synthesizeChime(ctx context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	f, err := os.CreateTemp("", "recording-notice-*.ogg")
	if err != nil {
		return "", err
	}
	const tones = "aevalsrc=0.22*sin(2*PI*880*t):s=48000:d=0.16," +
		"afade=t=in:d=0.015,afade=t=out:st=0.10:d=0.06,adelay=350[a];" +
		"aevalsrc=0.22*sin(2*PI*1175*t):s=48000:d=0.22," +
		"afade=t=in:d=0.015,afade=t=out:st=0.12:d=0.10,adelay=30[b];" +
		"[a][b]concat=n=2:v=0:a=1"
	cmd := exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", tones,
		"-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "48k", "-f", "ogg", "pipe:1")
	cmd.Stdout = f
	err = cmd.Run()
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

func playRoomChime(ctx context.Context, room *lksdk.Room, ready <-chan struct{}) {
	local := room.LocalParticipant
	playConsentChime(ctx, local.Permissions().GetCanPublish(), ready, func(track *lksdk.LocalTrack) (func() error, error) {
		pub, err := local.PublishTrack(track, &lksdk.TrackPublicationOptions{Name: "recording-notice"})
		if err != nil {
			return nil, err
		}
		unpublish := func() error { return local.UnpublishTrack(pub.SID()) }
		pc := local.GetPublisherPeerConnection()
		if pc == nil {
			return unpublish, lksdk.ErrNoPeerConnection
		}
		return unpublish, waitForChimePublisher(ctx, pc.ConnectionState)
	})
}

func waitForChimePublisher(ctx context.Context, state func() webrtc.PeerConnectionState) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		switch state() {
		case webrtc.PeerConnectionStateConnected:
			return nil
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			return lksdk.ErrNoPeerConnection
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
		}
	}
}

func playConsentChime(ctx context.Context, canPublish bool, ready <-chan struct{}, publish func(*lksdk.LocalTrack) (func() error, error)) {
	if !canPublish {
		log.Print("warning: recording chime skipped, no publish permission")
		return
	}
	select {
	case <-ctx.Done():
		return
	case <-ready:
	case <-time.After(1500 * time.Millisecond):
	}
	name, err := synthesizeChime(ctx)
	if err != nil {
		if ctx.Err() == nil {
			log.Print("warning: recording chime synthesis failed")
		}
		return
	}
	defer os.Remove(name)
	complete := make(chan struct{})
	var reader *lksdk.ReaderSampleProvider
	track, err := lksdk.NewLocalFileTrack(name,
		func(p *lksdk.ReaderSampleProvider) { reader = p })
	if err != nil {
		log.Print("warning: recording chime track creation failed")
		return
	}
	// WARNING: LiveKit starts the file on bind, which can precede ICE/DTLS
	// connection by the entire duration of the chime.
	track.OnBind(nil)
	defer reader.Close()
	defer track.Close()
	publishChime(ctx, complete, func() (func() error, error) {
		unpublish, err := publish(track)
		if err == nil && ctx.Err() == nil {
			err = track.StartWrite(reader, sync.OnceFunc(func() { close(complete) }))
		}
		return unpublish, err
	})
}

func publishChime(ctx context.Context, complete <-chan struct{}, publish func() (func() error, error)) {
	if ctx.Err() != nil {
		return
	}
	// WARNING: PublishTrack has its own 10s timeout and no context. Keep it on
	// capture's tracked chime goroutine so cleanup cannot overtake publication.
	unpublish, err := publish()
	if unpublish != nil {
		defer func() {
			// WARNING: LiveKit Go v2.13.3 compares the cleared sender to a nil backup
			// track and calls Pion RemoveTrack a second time after successful removal.
			if err := unpublish(); err != nil && !errors.Is(err, webrtc.ErrSenderNotCreatedByConnection) && ctx.Err() == nil {
				log.Print("warning: recording chime unpublish failed")
			}
		}()
	}
	if err != nil || unpublish == nil {
		if ctx.Err() == nil {
			log.Print("warning: recording chime publish failed")
		}
		return
	}
	select {
	case <-ctx.Done():
	case <-complete:
		select {
		case <-ctx.Done():
		case <-time.After(150 * time.Millisecond):
		}
	case <-time.After(2 * time.Second):
		log.Print("warning: recording chime playback timed out")
	}
}
