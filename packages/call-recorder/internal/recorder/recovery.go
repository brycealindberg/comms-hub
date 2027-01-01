package recorder

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type manifest struct {
	Metadata
	CallbackURL   string `json:"callbackUrl"`
	CallbackToken string `json:"callbackToken,omitempty"`
	Stage         string `json:"stage"`
}

func (m manifest) save(dir string) error {
	if m.CallbackToken == os.Getenv("RECORDER_API_KEY") {
		m.CallbackToken = ""
	}
	f, err := os.CreateTemp(dir, ".job-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(m)
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, "job.json"))
}

func (s *Service) RecoverPending(ctx context.Context) error {
	root := s.config.WorkDir
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var problems error
	for _, entry := range entries {
		if !entry.IsDir() || !validID.MatchString(entry.Name()) {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		data, err := os.ReadFile(filepath.Join(dir, "job.json"))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		var m manifest
		if err != nil || json.Unmarshal(data, &m) != nil || m.CallID != entry.Name() {
			problems = errors.Join(problems, fmt.Errorf("invalid job manifest in %s", entry.Name()))
			continue
		}
		if m.Stage == "done" {
			continue
		}
		token := m.CallbackToken
		if token == "" {
			token = os.Getenv("RECORDER_API_KEY")
		}
		if (m.Stage != "capturing" && m.Stage != "finalizing" && m.Stage != "delivering") ||
			(m.CallbackURL != "" && (!validURL(m.CallbackURL, false) || strings.TrimSpace(token) == "")) {
			problems = errors.Join(problems, errors.New("invalid job stage or callback settings"))
			continue
		}
		req := Request{CallID: m.CallID, RoomName: m.RoomName, CallbackURL: m.CallbackURL, CallbackToken: token}
		s.mu.Lock()
		if !s.closing && s.jobs[m.CallID] == nil {
			s.launch(ctx, req, func(_ context.Context, r Request) error {
				return s.config.finalize(ctx, r, dir, &m)
			})
		}
		s.mu.Unlock()
	}
	return problems
}
