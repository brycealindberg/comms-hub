package recorder

import (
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
	ParticipantLabels map[string]string `json:"participantLabels"`
}

type Config struct {
	WorkDir   string
	Grace     time.Duration
	KeepFiles bool
}

var validID = regexp.MustCompile(`^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$`)

func validURL(raw string, livekit bool) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return false
	}
	return u.Scheme == "https" || u.Scheme == "http" || (livekit && (u.Scheme == "ws" || u.Scheme == "wss"))
}

func (r Request) Validate() error {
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
				Room             string
				Hidden, RoomJoin bool
				CanSubscribe     *bool
			}
		}
		if err == nil && json.Unmarshal(data, &claims) == nil {
			v := claims.Video
			if v.Hidden && v.RoomJoin && v.Room == r.RoomName && (v.CanSubscribe == nil || *v.CanSubscribe) {
				return nil
			}
		}
	}
	return errors.New("expected a hidden LiveKit subscriber token for this room")
}

type job struct {
	cancel context.CancelFunc
	state  string
}

type Service struct {
	mu      sync.Mutex
	jobs    map[string]*job
	closing bool
	wg      sync.WaitGroup
	run     func(context.Context, Request) error
}

func New(config Config) *Service {
	return &Service{jobs: make(map[string]*job), run: config.Record}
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
	ctx, cancel := context.WithCancel(context.Background())
	j := &job{cancel: cancel, state: "accepted"}
	s.jobs[req.CallID] = j
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer cancel()
		err := s.run(ctx, req)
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
	respond(w, 202, j.state)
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
	s.closing = true
	for _, j := range s.jobs {
		if j.cancel != nil {
			j.cancel()
		}
	}
	s.mu.Unlock()
	s.wg.Wait()
}
