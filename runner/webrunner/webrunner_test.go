package webrunner

import (
	"context"
	"errors"
	"testing"
	"time"
)

// testGrace keeps the hung-scraper case fast; production uses mateShutdownGrace.
const testGrace = 50 * time.Millisecond

func TestStartWithShutdownGrace_ReturnsStartResult(t *testing.T) {
	wantErr := errors.New("boom")

	err := startWithShutdownGrace(context.Background(), "job", testGrace, func() error {
		return wantErr
	})
	if !errors.Is(err, wantErr) {
		t.Fatalf("got %v, want %v", err, wantErr)
	}
}

func TestStartWithShutdownGrace_WaitsForCleanShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	err := startWithShutdownGrace(ctx, "job", time.Second, func() error {
		<-ctx.Done()

		return nil
	})
	if err != nil {
		t.Fatalf("got %v, want nil", err)
	}
}

func TestStartWithShutdownGrace_AbandonsHungScraper(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	hang := make(chan struct{})
	defer close(hang)

	start := time.Now()

	err := startWithShutdownGrace(ctx, "job", testGrace, func() error {
		<-hang // ignores ctx, like a stuck browser call

		return nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want context.Canceled", err)
	}

	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("returned after %s, want about %s", elapsed, testGrace)
	}
}
