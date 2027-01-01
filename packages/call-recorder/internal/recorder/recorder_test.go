package recorder

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4/pkg/media/oggreader"
)

func request() Request {
	grants := `{"video":{"room":"demo","roomJoin":true,"hidden":true}}`
	return Request{CallID: "demo", RoomName: "demo", LiveKitURL: "ws://example.com", Token: "header." + base64.RawURLEncoding.EncodeToString([]byte(grants)) + ".signature"}
}

func TestValidation(t *testing.T) {
	for _, change := range []func(*Request){
		func(r *Request) { r.CallID = "../outside" },
		func(r *Request) { r.CallID = "." },
		func(r *Request) { r.RoomName = "different" },
		func(r *Request) { r.LiveKitURL = "file:///tmp" },
		func(r *Request) { r.Token = "header.e30.signature" },
		func(r *Request) { r.CallbackURL = "https://example.com" },
		func(r *Request) { r.CallbackURL = "ftp://example.com"; r.CallbackToken = "test" },
	} {
		r := request()
		change(&r)
		if r.Validate() == nil {
			t.Error("accepted invalid job")
		}
	}
}

func TestStartRecordingTokenGrants(t *testing.T) {
	const visible = `{"room":"demo","roomJoin":true,"hidden":false,"recorder":true,"canPublish":true,"canSubscribe":true}`
	const participant = `{"room":"demo","roomJoin":true,"hidden":false,"recorder":false,"canPublish":true,"canSubscribe":true}`
	const hidden = `{"room":"demo","roomJoin":true,"hidden":true,"canPublish":false,"canSubscribe":true}`
	for _, tc := range []struct {
		name, notice, video string
		want                int
	}{
		{"beep recorder", "beep", visible, 202},
		{"announcement recorder", "announcement", visible, 202},
		{"beep participant", "beep", participant, 400},
		{"announcement participant", "announcement", participant, 400},
		{"off visible", "off", visible, 400},
		{"default visible", "", visible, 400},
		{"off hidden", "off", hidden, 202},
		{"default hidden", "", hidden, 202},
		{"implicit subscription", "beep", `{"room":"demo","roomJoin":true,"recorder":true}`, 202},
		{"wrong room", "beep", `{"room":"other","roomJoin":true,"recorder":true}`, 400},
		{"cannot join", "beep", `{"room":"demo","roomJoin":false,"recorder":true}`, 400},
		{"cannot subscribe", "beep", `{"room":"demo","roomJoin":true,"recorder":true,"canSubscribe":false}`, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := request()
			r.ConsentNotice = tc.notice
			grants := `{"video":` + tc.video + `}`
			r.Token = "header." + base64.RawURLEncoding.EncodeToString([]byte(grants)) + ".signature"
			body, err := json.Marshal(r)
			if err != nil {
				t.Fatal(err)
			}
			s := New(Config{})
			s.run = func(context.Context, Request) error { return nil }
			defer s.Shutdown()
			post := httptest.NewRequest(http.MethodPost, "/recordings/start", bytes.NewReader(body))
			post.Header.Set("Authorization", "Bearer test")
			w := httptest.NewRecorder()
			s.Handler("test").ServeHTTP(w, post)
			if w.Code != tc.want {
				t.Fatalf("got %d %s, want %d", w.Code, w.Body, tc.want)
			}
		})
	}
}

func TestService(t *testing.T) {
	var count atomic.Int32
	s := New(Config{})
	s.run = func(ctx context.Context, r Request) error {
		count.Add(1)
		<-ctx.Done()
		return nil
	}
	defer s.Shutdown()
	h := s.Handler("test")
	post := func(path string, body string, want int) string {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer test")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s: got %d %s, want %d", path, w.Code, w.Body, want)
		}
		return w.Body.String()
	}
	for _, path := range []string{"/health", "/recordings/start", "/recordings/demo/stop"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != 401 {
			t.Errorf("%s: missing auth returned %d", path, w.Code)
		}
	}
	b, _ := json.Marshal(request())
	const start = "/recordings/start"
	post(start, string(b)+"{}", 400)
	post(start, string(b), 202)
	post(start, string(b), 200)
	post("/recordings/other/stop", "", 404)
	post("/recordings/demo/stop", "", 202)
	s.wg.Wait()
	if !strings.Contains(post(start, string(b), 200), "completed") {
		t.Fatal("lost terminal state")
	}
	next := request()
	next.CallID = "next"
	b, _ = json.Marshal(next)
	post(start, string(b), 202)
	s.Shutdown()
	post(start, string(b), 503)
	if count.Load() != 2 {
		t.Fatalf("ran %d jobs", count.Load())
	}
}

func TestOpusPagesAndReconnection(t *testing.T) {
	c := capture{dir: t.TempDir()}
	if err := os.Mkdir(filepath.Join(c.dir, "tracks"), 0700); err != nil {
		t.Fatal(err)
	}
	track := Track{Identity: "../caller", SID: "TR_1"}
	payload := append([]byte{0xf8}, bytes.Repeat([]byte{0xff}, 300)...)
	for i, want := range []string{"_caller-TR_1.ogg", "_caller-TR_1-2.ogg"} {
		writer, err := c.open(&track, uint16(i+1))
		if err != nil {
			t.Fatal(err)
		}
		if track.File != want {
			t.Fatalf("got %q, want %q", track.File, want)
		}
		for _, ts := range []uint32{0xffffff00, 704} {
			if err = writer.WriteRTP(&rtp.Packet{Header: rtp.Header{Timestamp: ts}, Payload: payload}); err != nil {
				t.Fatal(err)
			}
		}
		if err = writer.Close(); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(filepath.Join(c.dir, "tracks", want))
		if err != nil {
			t.Fatal(err)
		}
		input := bytes.NewReader(data)
		reader, header, err := oggreader.NewWith(input)
		if err != nil {
			t.Fatal(err)
		}
		if header.PreSkip != 0 || header.Channels != uint8(i+1) || header.SampleRate != 48000 {
			t.Fatalf("header %+v", header)
		}
		if _, _, err = reader.ParseNextPage(); err != nil {
			t.Fatal(err)
		}
		for frame := 1; frame <= 2; frame++ {
			offset := len(data) - input.Len()
			got, page, err := reader.ParseNextPage()
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, payload) || page.GranulePosition != uint64(frame*960) || (data[offset+5]&4 != 0) != (frame == 2) {
				t.Fatalf("incorrect packet, granule or EOS for frame %d", frame)
			}
		}
	}
}

func TestTimestampOrderAndOpusDuration(t *testing.T) {
	pkt := &rtp.Packet{Header: rtp.Header{Timestamp: 100}, Payload: []byte{0xf8}}
	if usable(pkt, 100, 1) || usable(pkt, 101, 1) || !usable(pkt, 0xffffffff, 1) {
		t.Fatal("duplicate, late or wrapped timestamp mishandled")
	}
	for _, tc := range []struct {
		b    []byte
		want uint64
	}{
		{[]byte{0x18}, 2880}, {[]byte{0x69}, 1920}, {[]byte{0x82}, 240}, {[]byte{0xfb, 3}, 2880}, {[]byte{0xfb}, 0}, {[]byte{0xfb, 7}, 0},
	} {
		if got := packetSamples(tc.b); got != tc.want {
			t.Errorf("%x: %d samples, want %d", tc.b, got, tc.want)
		}
	}
}

func TestMixOffsets(t *testing.T) {
	args := mixArgs([]Track{{File: "caller.ogg", StartedAtMS: 127}, {File: "agent.ogg", StartedAtMS: 950}})
	graph := strings.Join(args, " ")
	for _, part := range []string{"[0:a]aresample=async=1,adelay=127:all=1[a0]", "[1:a]aresample=async=1,adelay=950:all=1[a1]", "[a0][a1]amix=inputs=2", "-c:a libopus -b:a 64k call.ogg"} {
		if !strings.Contains(graph, part) {
			t.Errorf("missing %q in %s", part, graph)
		}
	}
}
