package recorder

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

type Request struct {
	CallID            string            `json:"callId"`
	RoomName          string            `json:"roomName"`
	LiveKitURL        string            `json:"livekitUrl"`
	Token             string            `json:"token"`
	CallbackURL       string            `json:"callbackUrl"`
	CallbackToken     string            `json:"callbackToken"`
	ConsentBeep       bool              `json:"consentBeep"`
	ConsentNotice     string            `json:"consentNotice,omitempty"`
	ParticipantLabels map[string]string `json:"participantLabels"`
}

type Config struct {
	WorkDir   string
	Grace     time.Duration
	KeepFiles bool
	draining  <-chan struct{}
}

var validID = regexp.MustCompile(`^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$`)

func validURL(raw string, livekit bool) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return false
	}
	return u.Scheme == "https" || u.Scheme == "http" || (livekit && (u.Scheme == "ws" || u.Scheme == "wss"))
}

func (r Request) noticeEnabled() bool {
	return r.ConsentBeep || (r.ConsentNotice != "" && r.ConsentNotice != "off")
}

func (r Request) Validate() error {
	switch r.ConsentNotice {
	case "", "off", "beep", "announcement":
	default:
		return errors.New("invalid consentNotice")
	}
	if !validID.MatchString(r.CallID) || strings.TrimSpace(r.RoomName) == "" || !validURL(r.LiveKitURL, true) {
		return errors.New("invalid callId, roomName or livekitUrl")
	}
	if r.CallbackURL != "" && (!validURL(r.CallbackURL, false) || strings.TrimSpace(r.CallbackToken) == "" || strings.ContainsAny(r.CallbackToken, "\r\n")) {
		return errors.New("invalid callbackUrl or missing callbackToken")
	}
	// WARNING: Only LiveKit checks the signature. These checks cover room selection and visibility.
	parts := strings.Split(r.Token, ".")
	if len(parts) == 3 {
		data, err := base64.RawURLEncoding.DecodeString(parts[1])
		var claims struct {
			Video struct {
				Room                       string
				Hidden, Recorder, RoomJoin bool
				CanSubscribe               *bool
			}
		}
		if err == nil && json.Unmarshal(data, &claims) == nil {
			v := claims.Video
			canSubscribe := v.CanSubscribe == nil || *v.CanSubscribe
			allowedRole := v.Hidden || (r.noticeEnabled() && v.Recorder)
			if v.RoomJoin && v.Room == r.RoomName && canSubscribe && allowedRole {
				return nil
			}
		}
	}
	if r.noticeEnabled() {
		return errors.New("expected a hidden subscriber or recorder token for this LiveKit room")
	}
	return errors.New("expected a hidden LiveKit subscriber token for this room")
}

type job struct {
	cancel context.CancelFunc
	state  string
}

type Service struct {
	config  Config
	drain   chan struct{}
	mu      sync.Mutex
	jobs    map[string]*job
	closing bool
	wg      sync.WaitGroup
	run     func(context.Context, Request) error
}

func New(config Config) *Service {
	drain := make(chan struct{})
	config.draining = drain
	return &Service{jobs: make(map[string]*job), run: config.Record, config: config, drain: drain}
}

func (s *Service) Handler(key string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) { respond(w, 200, "ok") })
	mux.HandleFunc("POST /recordings/start", s.start)
	mux.HandleFunc("POST /recordings/{id}/stop", s.stop)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.TrimSpace(key) == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+key)) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "unauthorized", 401)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func respond(w http.ResponseWriter, status int, state string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"status": state})
}

func (s *Service) start(w http.ResponseWriter, r *http.Request) {
	var req Request
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF {
		http.Error(w, "invalid request", 400)
		return
	}
	if err := req.Validate(); err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		respond(w, 503, "stopping")
		return
	}
	if j := s.jobs[req.CallID]; j != nil {
		respond(w, 200, j.state)
		return
	}
	s.launch(context.Background(), req, s.run)
	respond(w, 202, "accepted")
}

func (s *Service) launch(parent context.Context, req Request, run func(context.Context, Request) error) {
	ctx, cancel := context.WithCancel(parent)
	j := &job{cancel: cancel, state: "accepted"}
	s.jobs[req.CallID] = j
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer cancel()
		err := run(ctx, req)
		if err != nil {
			reportStatus(req, "failed")
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		j.state = "completed"
		if err != nil {
			j.state = "failed"
			log.Printf("recording failed: %v", err)
		}
		j.cancel = nil
		id := req.CallID
		time.AfterFunc(24*time.Hour, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			delete(s.jobs, id)
		})
	}()
}

func reportStatus(r Request, status string) {
	endpoint, err := url.Parse(r.CallbackURL)
	if err != nil || !strings.HasSuffix(endpoint.Path, "/recording-complete") {
		return
	}
	endpoint.Path = strings.TrimSuffix(endpoint.Path, "/recording-complete") + "/recording-status"
	body, _ := json.Marshal(map[string]string{"status": status})
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			time.Sleep(250 * time.Millisecond << (attempt - 1))
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.String(), bytes.NewReader(body))
		if err != nil {
			cancel()
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+r.CallbackToken)
		resp, err := client.Do(req)
		if err == nil {
			resp.Body.Close()
			cancel()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return
			}
		} else {
			cancel()
		}
	}
	log.Printf("recording status callback failed: %s", status)
}

func (s *Service) stop(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	j := s.jobs[r.PathValue("id")]
	if j == nil {
		respond(w, 404, "unknown")
		return
	}
	if j.cancel != nil {
		j.cancel()
		j.state = "stopping"
		respond(w, 202, j.state)
		return
	}
	respond(w, 200, j.state)
}

func (s *Service) Shutdown() {
	s.mu.Lock()
	if !s.closing {
		close(s.drain)
	}
	s.closing = true
	for _, j := range s.jobs {
		if j.cancel != nil {
			j.cancel()
		}
	}
	s.mu.Unlock()
	s.wg.Wait()
}
