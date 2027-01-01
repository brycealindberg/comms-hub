package recorder

import (
	"context"
	"log"
	"os"
	"os/exec"
	"sync"
	"time"

	lksdk "github.com/livekit/server-sdk-go/v2"
)

func synthesizeChime(ctx context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	f, err := os.CreateTemp("", "recording-notice-*.ogg")
	if err != nil {
		return "", err
	}
	const tones = "aevalsrc=0.22*sin(2*PI*880*t):s=48000:d=0.16," +
		"afade=t=in:d=0.015,afade=t=out:st=0.10:d=0.06,adelay=40[a];" +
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
		return func() error { return local.UnpublishTrack(pub.SID()) }, nil
	})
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
		lksdk.ReaderTrackWithOnWriteComplete(sync.OnceFunc(func() { close(complete) })),
		func(p *lksdk.ReaderSampleProvider) { reader = p })
	if err != nil {
		log.Print("warning: recording chime track creation failed")
		return
	}
	// WARNING: LiveKit attaches the file reader to the track only on bind. Failed publishes can leave it unbound.
	defer reader.Close()
	defer track.Close()
	publishChime(ctx, complete, func() (func() error, error) { return publish(track) })
}

func publishChime(ctx context.Context, complete <-chan struct{}, publish func() (func() error, error)) {
	if ctx.Err() != nil {
		return
	}
	publishing, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	result := make(chan func() error)
	cleanup := func(unpublish func() error) {
		if unpublish != nil && unpublish() != nil && ctx.Err() == nil {
			log.Print("warning: recording chime unpublish failed")
		}
	}
	// WARNING: LiveKit PublishTrack has a 10s timeout and no context. A late success still needs cleanup.
	go func() {
		unpublish, err := publish()
		if err != nil {
			unpublish = nil
		}
		select {
		case result <- unpublish:
		case <-publishing.Done():
			cleanup(unpublish)
		}
	}()
	select {
	case <-publishing.Done():
		if ctx.Err() == nil {
			log.Print("warning: recording chime publish timed out")
		}
		return
	case unpublish := <-result:
		if unpublish == nil {
			log.Print("warning: recording chime publish failed")
			return
		}
		defer cleanup(unpublish)
	}
	select {
	case <-ctx.Done():
	case <-complete:
	case <-time.After(2 * time.Second):
		log.Print("warning: recording chime playback timed out")
	}
}
