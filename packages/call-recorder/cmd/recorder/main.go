package main

import (
	"context"
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"example.com/call-recorder/internal/recorder"
	"github.com/livekit/protocol/logger"
	lksdk "github.com/livekit/server-sdk-go/v2"
)

func env(name, fallback string) string {
	if s := os.Getenv(name); s != "" {
		return s
	}
	return fallback
}

func main() {
	lksdk.SetLogger(logger.GetLogger())
	var req recorder.Request
	var cfg recorder.Config
	flag.StringVar(&req.RoomName, "room", "", "LiveKit room (one-shot mode)")
	flag.StringVar(&req.Token, "token", os.Getenv("LIVEKIT_TOKEN"), "hidden subscriber JWT")
	flag.StringVar(&req.LiveKitURL, "url", env("LIVEKIT_URL", "ws://localhost:7880"), "LiveKit URL")
	flag.StringVar(&req.CallID, "call-id", "", "output subdirectory (defaults to room)")
	flag.StringVar(&cfg.WorkDir, "out", env("RECORDER_WORK_DIR", "."), "output root")
	flag.BoolVar(&cfg.KeepFiles, "keep-files", false, "retain files after successful callback")
	flag.Parse()
	ms, err := strconv.ParseUint(env("EMPTY_ROOM_GRACE_MS", "3000"), 10, 32)
	if err != nil {
		log.Fatal("invalid EMPTY_ROOM_GRACE_MS")
	}
	cfg.Grace = time.Duration(ms) * time.Millisecond
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	if req.RoomName != "" {
		if req.CallID == "" {
			req.CallID = req.RoomName
		}
		if err := req.Validate(); err != nil {
			log.Fatal(err)
		}
		if err := cfg.Record(ctx, req); err != nil {
			log.Fatal(err)
		}
		return
	}
	key := os.Getenv("RECORDER_API_KEY")
	if strings.TrimSpace(key) == "" {
		log.Fatal("RECORDER_API_KEY is required")
	}
	service := recorder.New(cfg)
	if err := service.RecoverPending(context.Background()); err != nil {
		log.Printf("recorder recovery: %v", err)
	}
	server := &http.Server{Addr: env("RECORDER_LISTEN_ADDR", ":8091"), Handler: service.Handler(key),
		ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}
	go func() {
		<-ctx.Done()
		timeout, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(timeout)
	}()
	err = server.ListenAndServe()
	drained := make(chan struct{})
	go func() { service.Shutdown(); close(drained) }()
	select {
	case <-drained:
	case <-time.After(9*time.Minute + 45*time.Second):
		log.Print("shutdown deadline reached, pending recordings will resume at startup")
	}
	if !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
