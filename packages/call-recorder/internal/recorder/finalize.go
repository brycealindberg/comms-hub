package recorder

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func (cfg Config) Record(ctx context.Context, r Request) error {
	started := time.Now()
	dir := filepath.Join(cfg.WorkDir, r.CallID)
	if err := os.MkdirAll(cfg.WorkDir, 0700); err != nil {
		return err
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	if err := os.Mkdir(filepath.Join(dir, "tracks"), 0700); err != nil {
		return err
	}
	c := capture{dir: dir, started: started}
	if err := c.join(ctx, r, cfg.Grace); err != nil {
		return err
	}
	m := Metadata{CallID: r.CallID, RoomName: r.RoomName, StartedAtMS: started.UnixMilli(), ConsentBeep: r.ConsentBeep, Tracks: c.tracks}
	mixCtx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(mixCtx, "ffmpeg", mixArgs(m.Tracks)...)
	cmd.Dir = dir
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("mix: %w", err)
	}
	info, err := os.Stat(filepath.Join(dir, "call.ogg"))
	if err != nil {
		return err
	}
	m.MixBytes = info.Size()
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(dir, "metadata.json"), data, 0600); err != nil {
		return err
	}
	if r.CallbackURL == "" {
		return nil
	}
	if err = deliver(r, dir, m.Tracks, data); err != nil {
		return err
	}
	if cfg.KeepFiles {
		return nil
	}
	return os.RemoveAll(dir)
}

func mixArgs(tracks []Track) []string {
	args := []string{"-nostdin", "-loglevel", "error", "-filter_complex_threads", "1"}
	var graph, inputs strings.Builder
	for i, t := range tracks {
		args = append(args, "-i", "tracks/"+t.File)
		fmt.Fprintf(&graph, "[%d:a]aresample=async=1,adelay=%d:all=1[a%d];", i, t.StartedAtMS, i)
		fmt.Fprintf(&inputs, "[a%d]", i)
	}
	fmt.Fprintf(&graph, "%samix=inputs=%d:duration=longest:dropout_transition=0[out]", inputs.String(), len(tracks))
	return append(args, "-filter_complex", graph.String(), "-map", "[out]", "-c:a", "libopus", "-b:a", "64k", "call.ogg")
}

var client = &http.Client{Timeout: 2 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func deliver(r Request, dir string, tracks []Track, data []byte) error {
	var err error
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			time.Sleep(time.Second << (attempt - 1))
		}
		if err = upload(r, dir, tracks, data); err == nil {
			return nil
		}
	}
	return err
}

func upload(r Request, dir string, tracks []Track, data []byte) error {
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	if err := writer.WriteField("metadata", string(data)); err != nil {
		return err
	}
	var parts []io.Reader
	var length int64
	add := func(field, path string) error {
		if _, err := writer.CreateFormFile(field, filepath.Base(path)); err != nil {
			return err
		}
		f, err := os.Open(filepath.Join(dir, path))
		if err != nil {
			return err
		}
		parts = append(parts, bytes.NewReader(buf.Bytes()), f)
		length += int64(buf.Len())
		buf = bytes.Buffer{}
		info, err := f.Stat()
		if err == nil {
			length += info.Size()
		}
		return err
	}
	defer func() {
		for _, p := range parts {
			if f, ok := p.(*os.File); ok {
				_ = f.Close()
			}
		}
	}()
	for _, t := range tracks {
		if err := add("tracks", "tracks/"+t.File); err != nil {
			return err
		}
	}
	if err := add("mix", "call.ogg"); err != nil {
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	body := io.MultiReader(append(parts, &buf)...)
	req, err := http.NewRequest(http.MethodPost, r.CallbackURL, body)
	if err != nil {
		return errors.New("invalid callback request")
	}
	req.ContentLength = length + int64(buf.Len())
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+r.CallbackToken)
	req.Header.Set("Idempotency-Key", r.CallID)
	res, err := client.Do(req)
	if err != nil {
		return errors.New("callback request failed")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("callback returned %d", res.StatusCode)
	}
	return nil
}
